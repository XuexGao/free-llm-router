/**
 * 网关与账号池的接线：**选号 → 转发 → 记账 → 失败换号**。
 *
 * ## 为什么必须接线（这是架构的核心价值，不是可选优化）
 *
 * 没有接线的网关是「裸代理」：一个账号 429 或余额耗尽，**整个服务立刻不可用**，
 * 而且不会恢复 —— 因为没有任何地方记录「这个号暂时别用」。
 *
 * 接线后形成闭环（对应 Go 侧的 `handler.chatCompletions` 轮转 + `applyErrorPolicy`）：
 *
 * ```
 * pick(排除已试) → 转发 → 成功则 noteSuccess（清熔断）
 *                       ↘ 失败则 applyFailure（按类别落到正确维度）+ 换下一个号
 * ```
 *
 * ## 两个必须守住的纪律
 *
 * 1. **`tried` 集合跨重试保留**：否则会在两个账号之间无限来回
 *    （Go 侧 `account-pool.ts:905-914` 记录过这个缺陷）。
 * 2. **按错误类别罚正确的维度**（AGENTS.md §6.7）：
 *    - `6004` 是**模型级**限流 → 罚 `model`，不罚账号（切模型即可用）；
 *    - `11140` 是强信号 → 直接禁用账号；
 *    - `12153` 要**连续 3 次**才禁用；
 *    - `11115`/`11135` 是**请求的问题**，不罚号、也不换号。
 */

import { resolveMaxRequestBytes, resolveUpstream, type Env } from '../env.js'
import { classify, decideError, readTextCapped, redactErrorText, type ErrorDecision, type ErrorKind } from '../upstream/client.js'
import { deriveDeviceId, referenceChatHeaders } from '../upstream/headers.js'
import { normalizeChatBody, prepareChatBody, requestHasImage, sanitizeChatBody } from './payload.js'
import { SseParser, aggregateSse, findUpstreamError, createFrameTranslator, detectErrorFrame, doneFrame, errorFrame, heartbeatFrame, mayBeErrorFrame, mayHaveUsage, parseSseText, sseHeaders } from './stream.js'
import { jsonError, parseRetryAfterMs, readJsonCapped } from './http.js'
import {
  DEFAULT_PROVIDER,
  LEGACY_PROVIDER,
  findProvider,
  providerForCall,
  providerIds,
} from '../providers/index.js'
// ⚠️ 裸名别名（官方拼写 → 聚合规范名）—— 与 canonical-models 共用同一张表，
// 免得「面板显示的规范名」与「路由认识的别名」两处各写一份、慢慢分叉。
import { aggregateAliasForBareModel } from '../providers/canonical-models.js'
// ⚠️ 续期单飞闸门（跨供应商）：同一账号并发续期会互相作废一次性 RT。
import { refreshAndPersist } from '../providers/refresh-service.js'
import { bindBuddy } from '../providers/buddy.js'
import {
  AGGREGATE_AUTO,
  AGGREGATE_PROVIDER_ID,
  EXPIRY_UNUSABLE,
  buildVirtualModels,
  rankCandidates,
  type AggregateCandidate,
  type ProviderCatalog,
} from './aggregate.js'
import { splitModelName, type ProviderCredential } from '../providers/types.js'
// ⚠️ 模型白名单的**权威校验**在 handleChatCompletions 里（peek 只读前 64 KiB，可被绕过）。
import { modelAllowed } from '../store/apikeys.js'
import { estimateRequestTokens, releaseQuota, reserveQuota, settleUsage, type SubkeyContext } from './authz.js'
import type { LoginCredential } from '../upstream/auth.js'
import type { AccountPoolDO } from '../pool/AccountPoolDO.js'
import type { UsageRecord } from '../store/usage.js'
import { credentialFetch } from '../providers/outbound.js'

/**
 * **流空闲超时**：上游多久没有送出任何字节就判定为挂住。
 *
 * ## 🔴 为什么必须有（稳定性缺口，2026-11-28）
 *
 * 两处读取循环都是裸的 `await reader.read()` —— **没有任何超时**。
 * 若上游接受了连接却再也不送数据（网关侧排队、节点卡死、连接半开），
 * 这个 await 会**永远挂着**：
 *
 * - Workers 的整体墙钟没有硬上限（客户端连着就行），所以不会自动断；
 * - 客户端会一直「转圈」，而**我们的日志里什么都没发生**；
 * - 该账号也不会被换掉（`reader.read()` 不抛错 ⇒ 不进 catch ⇒ 不记账）。
 *
 * ⚠️ 这与「上游很慢但确实在输出」是**两回事**，不能共用一个总超时：
 * 长回答可以合法地跑几分钟，但**连续 120 秒一个字节都没有**只可能是挂住。
 * 故这里用「空闲」而不是「总时长」。
 *
 * 取值 120s：比任何一家的单请求超时（15–30s）都宽松得多，不会误伤
 * 「思考很久才出第一个字」的模型（推理型首字可达 60s+）。
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000

/**
 * **等上游发回响应头**的超时。
 *
 * ## 🔴 为什么必须有（真实缺陷，2026-12-13，后端审计 P1）
 *
 * `STREAM_IDLE_TIMEOUT_MS` 只包住**读体**循环（`readWithIdleTimeout`），
 * 而 `await credentialFetch(...)` / `await provider.chat(...)` 这一行**完全没有上限**。
 *
 * 上游若「接受了 TCP/QUIC 连接但永不发响应头」（网关排队、节点半死、连接半开），
 * 那个 await 就一直挂着：Workers 对 HTTP 请求**没有硬墙钟**
 * （AGENTS.md §2.3 自己写了「客户端连着就行」），客户端那边也没有超时
 * ⇒ 用户永久转圈，我们一行日志都没有，账号也不换、不冷却。
 *
 * ⚠️ 同一件事此前只做了一部分家：`qoder` / `gemini` / `codearts` / `minimax`
 * 各自在 provider 内用了 `boundedSignal(request.signal, TIMEOUT)`，
 * 而 buddy/workbuddy 主路径与其余家没有 —— 又是「同一个 bug 只修一半」。
 * ⇒ 统一在网关这一层兜住，15 家同时受益。
 *
 * 取值 60s：比各家内部超时（15–30s）宽，不会抢先打断它们；
 * 又远小于「用户能忍的转圈时间」。注意它只覆盖**到响应头为止**，
 * 之后的「思考很久才出第一个字」（可达 60s+）由 `STREAM_IDLE_TIMEOUT_MS` 管。
 */
export const UPSTREAM_HEADER_TIMEOUT_MS = 60_000

/**
 * 「等响应头」的信号 + **清除钩子**。
 *
 * ⚠️ 必须显式 `clear()`：`AbortSignal.timeout()` 是一次性定时器，
 * 它**不会**因为 fetch 拿到了响应头就失效 —— 到点仍然会 abort，
 * 而那个 abort 会**连响应体一起掐断**。
 */
export interface HeaderTimeoutSignal {
  /** 传给 fetch 的信号（客户端断开 或 等头超时）。 */
  signal: AbortSignal
  /**
   * 收到响应头后**立刻**调用：清除等待计时器。
   *
   * ⚠️ 不调用会造成一个极隐蔽的缺陷：>60 秒的正常 SSE 长回答
   * 会在第 60 秒被自己的超时信号切断（见下方说明）。
   */
  clear(): void
}

/**
 * 给上游请求用的信号：**客户端断开** 或 **等响应头超时**。
 *
 * ## 🔴 为什么不能用 `AbortSignal.timeout(ms)`
 *
 * 2026-12-14 复审发现（上一轮引入的真实缺陷）：
 *
 * `fetch(url, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]) })`
 * 里的超时定时器**从发起请求开始计时，且永远不会被取消**。它对
 * **整个 fetch 生命周期**生效 —— 包括**读完响应头之后的响应体**。
 *
 * 后果：一个正常输出、但总时长超过 60 秒的 SSE 回答，会在第 60 秒
 * 被我们自己的信号 abort 掉。用户看到的是「回答说到一半突然停了」，
 * 而且我们会把这次中断当成上游故障去记账/换号。
 *
 * ⚠️ 这不是理论风险：推理型模型 + 长回答很容易超过 60 秒
 *（`STREAM_IDLE_TIMEOUT_MS` 之所以设成 120s 正是因为这个）。
 *
 * ⇒ 正确做法：自己建 `AbortController`，**收到响应头就 `clearTimeout`**。
 *   之后只剩「客户端主动断开」还能中止流 —— 那正是我们想要的语义。
 *   响应体传输期间的空闲超时由 `readWithIdleTimeout` 单独负责。
 *
 * ⚠️ 与 `request.signal` 组合而不是替换：客户端点「停止」必须能立刻
 *   中断上游，否则那个连接会一直占着并发槽。
 */
export function upstreamSignal(request: Request, ms: number = UPSTREAM_HEADER_TIMEOUT_MS): HeaderTimeoutSignal {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new DOMException('upstream header timeout', 'TimeoutError'))
  }, ms)
  return {
    signal: AbortSignal.any([request.signal, controller.signal]),
    clear() {
      clearTimeout(timer)
    },
  }
}

/**
 * 判断一个异常是否是「等响应头超时」。
 *
 * ⚠️ 必须与「客户端断开」区分开：前者该换号重试，后者不该记账、也不该换号
 *（客户端都走了，再打下一个号纯属浪费）。
 */
export function isHeaderTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return error.name === 'TimeoutError'
    || /timeout|timed out|超时/i.test(error.message)
}

/**
 * 读一次流，但**带空闲超时**。
 *
 * @throws 超时时抛 `Error`（消息含「空闲超时」），由调用方的 catch 按
 *         「上游失败」处置 —— 与真正的网络中断走同一条路，从而能记账、能换号。
 */
export async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number = STREAM_IDLE_TIMEOUT_MS,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  // ⚠️ 用 Promise.race 而不是 `AbortSignal`：`reader.read()` **不接受** signal，
  // 取消 reader 会连带毁掉整个流（而这里只想**判定超时**、由上层决定怎么收尾）。
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`上游流空闲超时：${Math.round(idleMs / 1000)} 秒内没有任何数据（连接疑似卡死）`))
    }, idleMs)
  })
  try {
    return await Promise.race([reader.read(), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 单次请求最多换号次数（Go 侧 `MaxRotate` 默认 3）。 */
export const MAX_ROTATE = 3

/** 上游错误类别 → 惩罚/换号（单一决策表的兼容包装，PR4）。 */
export function mapErrorToPunishment(kind: ErrorKind): {
  punish: boolean
  dimension: 'soft' | 'hard' | 'breaker' | 'degrade' | 'session_dead' | 'model'
  rotate: boolean
} {
  const d = decideError({ kind })
  return { punish: d.punish, dimension: d.dimension, rotate: d.rotate }
}

/**
 * 上游错误 → **返回给客户端的** HTTP 状态码。
 *
 * ## ⚠️ 为什么不能原样透传上游状态码（实测缺陷）
 *
 * 用户报的错是 `Request failed: 400: {"message":"所有账号均失败，最后一次：
 * request_illegal: Illegal API invocation from an unapproved channel"}`
 * —— **400 让客户端以为「是我自己请求写错了」**，而真实原因是
 * **上游的渠道/风控判定**，与客户端的请求内容毫无关系。
 *
 * 轮转完**所有**账号仍失败时，故障点在**我们与上游之间**，
 * 正确的语义是 **502 Bad Gateway**。
 *
 * ## 例外：确实是客户端请求问题的，保留 400
 *
 * `context_exceeded`（上下文超限）与 `image_invalid`（图片无效）是
 * **请求内容**的问题 —— 换账号也不会好，客户端改请求才有用。
 * 这两类如实回 400，否则客户端会一直重试同一个必然失败的请求。
 */
/**
 * **流内错误**的完整决策：先分类文案，再走单一决策表。
 *
 * 流内错误只有文案（可能带业务码），用 `classify(0, message)` 还原类别：
 * 渠道拦截/内容审查/参数类不罚号，额度/限流按维度罚，真正的流中断
 * （分类为 unknown/network）按 breaker 罚 —— 与旧「一律 breaker」的区别
 * 是不再误伤渠道/审查这类与账号无关的错误。
 */
export function decisionForStreamError(message: string): ErrorDecision {
  const { kind } = classify(0, message)
  if (kind === 'unknown' || kind === 'network') {
    return { rotate: false, punish: true, dimension: 'breaker', clientStatus: 502, acceptedUnknown: true }
  }
  const d = decideError({ kind, phase: 'stream' })
  // 流已开始，换号无从谈起（半截回答不能拼另一个账号的）
  return { ...d, rotate: false }
}

/** 流内错误罚哪个维度（兼容包装；不罚号返回 'none'）。 */
export function punishmentForStreamError(message: string): 'soft' | 'breaker' | 'hard' | 'model' | 'session_dead' | 'none' {
  const d = decisionForStreamError(message)
  if (!d.punish) return 'none'
  return d.dimension === 'degrade' ? 'soft' : d.dimension
}

/**
 * 上游错误 → **返回给客户端的** HTTP 状态码（单一决策表）。
 *
 * 不是客户端的错就不回 400（渠道/鉴权/账号侧非法都是网关与上游之间
 * 的事，回 400 会让客户端以为自己请求写错）；确实是请求内容的
 * （参数/上下文/图片/审查）如实回 400；限流/额度回 429 并带
 * Retry-After，让 SDK 正确退避而不是立刻重试。
 */
export function clientStatusFor(upstreamStatus: number, kind: ErrorKind | string): number {
  return decideError({ kind: kind as ErrorKind, httpStatus: upstreamStatus }).clientStatus
}

/**
 * 该供应商是否已被**用户在面板里关闭**（读失败按「没关」处理，避免小故障放大）。
 */
async function isProviderClosedByUser(env: Env, providerId: string): Promise<boolean> {
  try {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const settings = await pool.getProviderSettings()
    return settings.disabled.includes(providerId)
  } catch {
    return false
  }
}

/**
 * 从业务码里再细分限流维度：6004 是**模型级**，14017 是**账号级**。
 *
 * ## ⚠️ 为什么必须细分（实测缺陷）
 *
 * 上游 6004 的原话是：
 * > usage exceeds frequency limit, but don't worry, your usage will reset at
 * > 2026-10-05 14:47:23 UTC+8, **alternatively, you can switch to the other** …
 *
 * 「你可以换用**其它模型**」—— 这明确是**模型级**限流。若把它当成账号级
 * 冷却，后果是：**单个账号的供应商**（如只有 1 个 global 账号的 workbuddy）
 * 会在冷却期内**完全不可用**，而真实情况是「换个模型立刻就能用」。
 * 用户看到的现象正是「一会能用一会不能用」。
 */
export function refineModelScoped(
  kind: ErrorKind,
  bodyText: string,
): { dimension: 'soft' | 'model'; code: number | undefined; resetAt: number | undefined } {
  const code = parseBusinessCode(bodyText)
  const resetAt = parseResetAt(bodyText)
  if (kind !== 'rate_limited') return { dimension: 'soft', code, resetAt }
  // 6004 = 模型级限流（切模型即可用，不该罚整个账号）
  if (code === 6004) return { dimension: 'model', code, resetAt }
  return { dimension: 'soft', code, resetAt }
}

/** 从响应体里读业务码（`{"code":6004,...}`）。 */
export function parseBusinessCode(bodyText: string): number | undefined {
  const m = /"code"\s*:\s*(\d+)/.exec(bodyText)
  return m === null ? undefined : Number.parseInt(m[1] ?? '', 10)
}

/**
 * 解析上游在限流文案里给出的**重置时刻**。
 *
 * 上游会明说何时恢复：`your usage will reset at 2026-10-05 14:47:23 UTC+8`。
 * ⚠️ 用它而不是我们自己的退避估算 —— 上游知道真实的重置墙钟，
 * 我们猜的（6h 起指数退避）要么过早（继续撞限流）要么过晚（白白少用几小时）。
 *
 * ⚠️ 时区必须按文案里的 `UTC+8` 偏移换算（**不能**用运行时本地时区：
 * Worker 跑在 UTC，直接 `new Date(str)` 会差 8 小时）。
 * 只认这一种实测到的格式；认不出就返回 undefined（回落到本地退避）。
 */
export function parseResetAt(bodyText: string): number | undefined {
  const m = /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*UTC([+-])(\d{1,2})/.exec(bodyText)
  if (m === null) return undefined
  const [, y, mo, d, h, mi, sec, sign, offRaw] = m
  const offsetHours = Number.parseInt(offRaw ?? '0', 10) * (sign === '-' ? -1 : 1)
  const utcMs = Date.UTC(
    Number.parseInt(y ?? '0', 10),
    Number.parseInt(mo ?? '1', 10) - 1,
    Number.parseInt(d ?? '1', 10),
    Number.parseInt(h ?? '0', 10),
    Number.parseInt(mi ?? '0', 10),
    Number.parseInt(sec ?? '0', 10),
  ) - offsetHours * 60 * 60 * 1000
  return Number.isFinite(utcMs) ? utcMs : undefined
}

/** 选号 + 取凭据。 */
interface Candidate {
  uid: string
  credential: LoginCredential
}

/** 走账号池选号（**排除已试过的**，跨重试保留）。 */
/**
 * 派生**会话粘性 key**（把同一会话固定到同一账号，命中上游 prompt cache）。
 *
 * ## 🔴 只用客户端**显式**给的会话标识，绝不从内容推断（实测踩过严重缺陷）
 *
 * ### 我第一版写错了：用「首条消息指纹」当会话 key
 *
 * 当时的想法是「同一会话的后续轮次，首条消息不变，故指纹稳定」。
 * **这个推断是错的**，实测后果（用户报「思考 78 秒又断了」）：
 *
 * - 「首条消息相同」**不等于**「同一会话」—— 任何两个用户发出相同 prompt
 *   （或同一用户重发一次）都会得到**同一个 key**；
 * - 于是这些**互相独立的请求**被当成一个会话，**全部粘到同一个账号**；
 * - 并发时该账号被压垮，**上游把先前的流踢掉** ⇒ 表现为「长回答中途突然停止」；
 * - 实测对照：3 个**相同 prompt** 并发 ⇒ 1 个被切断；
 *   3 个**不同 user 字段**并发 ⇒ **3/3 全部完整**。这是决定性证据。
 *
 * ### 正确做法
 *
 * 只认客户端**显式**声明的会话标识：
 * 1. `user` 字段（OpenAI 规范里它就是「最终用户的稳定标识符」）；
 * 2. `conversation_id` / `conversationId`（部分客户端会带）。
 *
 * ⚠️ **都没有就返回空串 = 不做粘性**，回落到常规加权随机（自然摊到多个账号）。
 * 「不粘」只是少了 prompt cache 命中率；而「错误地粘」会**弄断用户的流**。
 * 两害相权，必须选前者。
 *
 * ⚠️ 顺带纠正一个性能认知：原先那段「只取前 512 字符」的注释是为了省 CPU，
 * 但真正的 CPU 杀手是**每帧**的净化（见 `stream.ts`），不是这个
 * 每请求只跑一次的函数。
 */
export async function deriveSessionKey(rawBody: unknown, tenantId = 'master'): Promise<string> {
  if (rawBody === null || typeof rawBody !== 'object') return ''
  const body = rawBody as Record<string, unknown>

  // ① `user` 字段（最可靠，规范里就是干这个的）
  const user = body.user
  if (typeof user === 'string' && user.trim() !== '') {
    // PR5：粘性键必须绑租户（子密钥 id / 主密钥），否则不同子密钥用同一个
    // `user` 值会互相碰撞、共用同一账号绑定（跨租户串话与惊群）。
    return `u:${(await sha256Hex(`${tenantId}\u0000user\u0000${user.trim()}`)).slice(0, 32)}`
  }

  // ② 部分客户端显式带的会话 id（snake_case 与 camelCase 都认）
  for (const key of ['conversation_id', 'conversationId']) {
    const v = body[key]
    if (typeof v === 'string' && v.trim() !== '') {
      return `c:${(await sha256Hex(`${tenantId}\u0000conversation\u0000${v.trim()}`)).slice(0, 32)}`
    }
  }

  // ⚠️ **没有显式会话标识 ⇒ 不做粘性**。
  // 绝不回落到「内容指纹」—— 那会把独立请求误判成同一会话（见上方说明）。
  return ''
}

/**
 * 会话粘性键的 provider 维度（PR5）。
 *
 * 同一会话在不同供应商上绑定的账号互不相关；不分维度时后一家 bindSession
 * 会覆盖前一家的绑定，回到前一家又粘到不存在/不相关的 uid 上。
 */
export function sessionKeyForProvider(sessionKey: string, providerId: string): string {
  return sessionKey === '' ? '' : `${sessionKey}|p:${providerId}`
}

/** SHA-256 → 小写 hex（WebCrypto）。 */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function pickCandidate(
  pool: DurableObjectStub<AccountPoolDO>,
  realm: string,
  model: string,
  exclude: string[],
  now: number,
  provider: string,
  /** 会话粘性的优先账号（仅首轮传；见 `deriveSessionKey` 的说明）。 */
  preferred?: string,
): Promise<Candidate | undefined> {
  const result = await pool.pick({
    realm, provider, model, exclude, now,
    ...(preferred !== undefined && preferred !== '' ? { preferred } : {}),
  })
  if (result === undefined) return undefined
  const credential = (await pool.getCredential(result.uid)) as LoginCredential | undefined
  if (credential === undefined || credential.accessToken === '') return undefined
  return { uid: result.uid, credential }
}

/** 网关处理结果。 */
export interface GatewayResult {
  response: Response
  /** 最终失败的决策（聚合路径据此决定是否换渠道；成功时缺省）。 */
  decision?: ErrorDecision
  /** 最终失败的错误类别（聚合/日志用）。 */
  errorKind?: string
}

/**
 * 记录一次**失败**的请求用量。
 *
 * ## 🔴 为什么必须有（黑盒排查实测，2026-11-27）
 *
 * 之前**全部 4 处** `recordUsage` 调用都硬编码 `ok: true`，而最终失败出口
 * 什么都不记。而 `store/usage.ts` 的 `addDim` **早已备好**
 * `if (!r.ok) d.failed += 1` 这个分支 —— 代码写全了，却**没有任何调用方传
 * `ok: false`**。
 *
 * ⇒ 面板的「失败数 / 失败率 / 红色趋势柱」**永远是 0**，是死数据：
 *   用户看到的是「零失败」，而请求一直在失败。这与本项目一直警告的
 *   「静默失败」是同一个形态。
 *
 * ⚠️ 只在**真的打过上游并失败**时记（`tried.length > 0`）：
 *   「没有可用账号」不是一次失败请求，记进去会让失败率虚高。
 */
function recordFailedRequest(
  // ⚠️ 用**结构化**类型：调用方给的是 `DurableObjectStub<AccountPoolDO>`
  //（通过 `env.ACCOUNT_POOL.get()` 拿到），不是 DO 实例本身。
  // 写 `AccountPoolDO` 会类型报错 —— 而 stub 上确实实现了 `recordUsage`。
  pool: Pick<AccountPoolDO, 'recordUsage' | 'appendLog'>,
  ctx: ExecutionContext | undefined,
  model: string,
  tried: readonly string[],
  at: number,
  errorKind?: string,
): void {
  if (tried.length === 0) return
  const record: UsageRecord = {
    at,
    // 记**首个**尝试的账号：这次失败确实由它触发，且明细里能看到是哪类错误。
    uid: tried[0] ?? '',
    model,
    input: 0,
    output: 0,
    ok: false,
    ...(errorKind === undefined ? {} : { errorKind }),
    ms: 0,
  }
  const task = pool.recordUsage(record).catch((error: unknown) => {
    console.error('[usage] 记录失败用量失败：', error instanceof Error ? error.message : String(error))
  })

  // ## ⚠️ 同时写一条日志（修复「/admin/logs 恒为空」）
  //
  // `appendLog` / `readLogs` / `clearLogs` 与面板的日志视图**早就做好**了，
  // 但**全仓库没有任何调用方** ⇒ 面板的日志页永远空白，用户看到一个
  // 「看起来坏了」的界面。
  //
  // ⇒ 把失败请求接在这里：日志里能看到「哪个模型、哪个账号、为什么失败」，
  //   正是排查时最需要的信息。上限 200 条由 `appendLog` 自己控制。
  //
  // ⚠️ 日志与用量**分开写**：日志是尽力而为的辅助信息，
  //   它的失败不该让用量记账一起失败。
  const logTask = pool
    .appendLog({
      at,
      type: 'request_failed',
      uid: tried[0] ?? '',
      tried: tried.slice(),
      model,
      ...(errorKind === undefined ? {} : { kind: errorKind }),
    })
    .catch((error: unknown) => {
      console.error('[log] 写入失败日志失败：', error instanceof Error ? error.message : String(error))
    })

  if (ctx !== undefined) {
    ctx.waitUntil(task)
    ctx.waitUntil(logTask)
  } else {
    void task
    void logTask
  }
}

/**
 * 处理 `/v1/chat/completions`：**选号 → 转发 → 记账 → 失败换号**。
 */
export async function handleChatCompletions(
  request: Request,
  env: Env,
  realm = 'cn',
  /**
   * ExecutionContext（可选，便于单测）。
   *
   * ⚠️ 用途是 `waitUntil`：把「流结束后才发生的记账」托住，
   * 否则响应一结束 Worker 就会取消它。
   */
  ctx?: ExecutionContext,
  /**
   * 命中的**子密钥上下文**（`undefined` = 主密钥，不受配额限制）。
   *
   * ⚠️ 只传「要不要额外记一笔 token、记给谁」，不把整个 `AuthResult` 递进来：
   * 网关不该知道主密钥/子密钥的区别细节，它只负责「多记一笔账」。
   * ⚠️ IP 由上下文带进来（不在这里从 request 读）——见 `SubkeyContext` 的说明。
   */
  subkey?: SubkeyContext,
): Promise<GatewayResult> {
  // ① 解析并准备请求体（一次性，不随换号重复）
  //
  // ⚠️ 走 `readJsonCapped` 而不是裸 `request.json()`：超大体必须变成
  // **可读的 413**，而不是被平台掐断成含义不明的 500（见该函数的注释）。
  // 上限来自 `MAX_REQUEST_BYTES`（缺省 8 MiB）。
  const parsedBody = await readJsonCapped(request, resolveMaxRequestBytes(env))
  if (!parsedBody.ok) return { response: parsedBody.response }
  const rawBody: unknown = parsedBody.value

  // ## 🔴 请求体形状必须在本地校验，不能带着错误打上游
  //
  // 这两个缺陷都是实测出来的（2026-11-27 黑盒排查）：
  //
  // ① **`rawBody` 为 `null` 时直接 500**：下面 `(rawBody as Record).model`
  //    对 `null` 解引用抛 `Cannot read properties of null`，异常穿透到边界
  //    ⇒ 500 并泄漏 JS 异常文案。而同一项目的 `/v1/responses`、`/v1/messages`
  //    收到 `null` 都正确返回 400 —— 只有 chat 路径炸，是漏了校验。
  //
  // ② **`model` 缺失时被静默放行**：`rawModel` 为空串 ⇒ `splitModelName('')`
  //    回落到默认供应商，把**空模型名**发给上游，返回 `200 + "model":""`
  //    —— 请求实际打到了默认供应商、用量也记到它身上，而客户端以为只是
  //    「没传 model」而已。OpenAI/Anthropic 规范里 `model` **必填**。
  //
  // ⇒ 统一在这里拒掉：客户端自己的参数错，**不该**消耗上游配额、
  //    也不该给账号记账（否则又回到「客户端拼错模型名 ⇒ 熔断健康账号」）。
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return {
      response: jsonError(400, '请求体必须是 JSON 对象（如 {"model":"...","messages":[...]}）', 'invalid_request_error'),
    }
  }
  const rawBodyRecord = rawBody as Record<string, unknown>
  const rawModelValue = rawBodyRecord.model
  if (typeof rawModelValue !== 'string' || rawModelValue.trim() === '') {
    return {
      response: jsonError(400, '缺少必填字段 `model`（例如 {"model":"provider/name","messages":[...]}）', 'invalid_request_error'),
    }
  }

  /*
   * 🔴 **模型白名单必须在「完整解析之后」再校验一次**（安全缺陷，2026-12-13）。
   *
   * 上游鉴权层（`guardV1` / `authz.ts`）是用 `peekModel()` 取模型名的 ——
   * 那个函数只读**前 64 KiB** 并做正则扫描。两条独立的绕过路径：
   *
   * 1. **截断**：把 `model` 放到 64 KiB 之后（前面塞长 `messages`），
   *    peek 返回空串 ⇒ `model !== ''` 短路 ⇒ 白名单完全跳过；
   * 2. **重复键**：`{"model":"allowed",…,"model":"forbidden"}` ——
   *    正则 `exec` 取**第一个**（allowed），而 `JSON.parse` 取**最后一个**
   *    （forbidden，实际被路由）。
   *
   * ⇒ 唯一权威判据是**这里**（真正要发出去的模型名）。peek 只保留
   *   「提前拒绝」的优化价值，不再作为唯一防线。
   *
   * ⚠️ 主密钥（`subkey === undefined`）不受限；白名单为空表示「允许全部」。
   */
  const parsedModel = rawModelValue.trim()
  if (subkey !== undefined) {
    const allowed = subkey.record.limits.models
    if (allowed.length > 0 && !modelAllowed(parsedModel, allowed)) {
      return {
        response: jsonError(
          403,
          `模型 ${parsedModel} 不在该密钥的允许列表内`,
          'model_not_allowed',
        ),
      }
    }
  }

  // ## ⚠️ `messages` 与 `max_tokens` 同样要在本地校验（黑盒排查实测）
  //
  // 原实现把这两类客户端参数错**原样打上游**，于是：
  //   · `messages` 空数组 / 缺失 / 传字符串 / 传 `null` ⇒ 上游 400，网关回 502；
  //   · `max_tokens: -5` 或 `"abc"` ⇒ 同样 502。
  //
  // ⚠️ 后果不只是「状态码不对」：这类错误会**被记到账号头上**（见上方注释），
  //   客户端反复拼错 ⇒ 健康账号被连续惩罚。客户端自己的参数错，
  //   **不该消耗上游配额、也不该记账**。
  //
  // ⚠️ 判据要**足够保守**：只拒「必然非法」的形态。`messages` 缺失时
  //   上游各家行为不同，有些家可能默认补一条；因此只拒
  //   「明确传了但不是合法数组」与「是数组但为空」这两种必然非法的情况。
  const messagesValue = rawBodyRecord.messages
  if (messagesValue !== undefined) {
    if (!Array.isArray(messagesValue)) {
      return {
        response: jsonError(400, '`messages` 必须是数组（如 [{"role":"user","content":"你好"}]）', 'invalid_request_error'),
      }
    }
    if (messagesValue.length === 0) {
      return {
        response: jsonError(400, '`messages` 不能为空数组', 'invalid_request_error'),
      }
    }
  }
  // `max_tokens`：OpenAI 规范要求正整数；传了但非法 ⇒ 本地拒。
  // ⚠️ **不因为没传就拒绝** —— 各家行为不同，交给上游决定更稳。
  const maxTokensValue = rawBodyRecord.max_tokens
  if (maxTokensValue !== undefined && maxTokensValue !== null) {
    if (typeof maxTokensValue === 'number' ? maxTokensValue <= 0 : typeof maxTokensValue !== 'number') {
      return {
        response: jsonError(400, '`max_tokens` 必须是正整数', 'invalid_request_error'),
      }
    }
  }

  /*
   * 🔴 **统一参数归一化**（PR5）：所有路径（buddy / provider / 聚合）在派发前
   * 共用同一套语义归一化 —— max_completion_tokens、tool_choice 形态、
   * developer 角色、工具配对、include_usage。此前只有 Buddy 走 prepareChatBody，
   * provider 路径直展开原始 body，同一请求换一家行为就变、usage 还会缺失少记配额。
   * 不支持且改变语义的参数在这里明确 400（不占配额、不打上游、不罚账号）。
   */
  let normalizedBody: Record<string, unknown>
  try {
    normalizedBody = normalizeChatBody(rawBodyRecord)
  } catch (error) {
    return {
      response: jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_request_error'),
    }
  }

  /*
   * 🔴 **配额原子预留**（PR3）：请求体已完整解析、模型白名单已权威校验，
   * 这时才能按真实 body 估算 token 并占额。判定与占用在 DO 内同段完成，
   * 并发请求打不穿 maxRequests/maxTokens；失败/取消路径 releaseQuota，
   * 成功路径 onFinish settleUsage（退预留、加实际）。
   * Responses/Messages 经本函数复用，同一上下文只预留一次。
   */
  if (subkey !== undefined) {
    const reserved = await reserveQuota(env, subkey, parsedModel, estimateRequestTokens(normalizedBody))
    if (!reserved.ok) {
      return { response: jsonError(reserved.status, reserved.message, 'rate_limit_exceeded') }
    }
  }

  // 会话粘性 key（空串 = 无法判定会话，此时不做粘性）。
  // ⚠️ 在这里算一次、两条路径共用 —— 不各算一份（会分叉）。
  const sessionKey = await deriveSessionKey(normalizedBody, subkey?.record.id ?? 'master')

  // ⚠️ 上面已校验过：`model` 必为非空字符串，这里不再做判空兜底。
  // 若这里再写 `?? ''`，就等于把校验悄悄绕开，回到缺陷形态。
  const rawModel = rawModelValue

  // ── 聚合 provider 分支 ──
  //
  // ## 🔴 **必须在这里手写剥前缀**（不能靠 `splitModelName`）
  //
  // `aggregate` **不在 `providerIds()`** 里（见 `aggregate.ts` 文件头：
  // 它是网关层的一层，不是注册表里的 Provider）。而 `splitModelName` 对
  // **未知前缀**的处理是：回落到默认供应商，并把**整串**当模型名 ——
  // 实测 `aggregate/deepseek-v4-1-flash` ⇒ `{provider:'buddy',
  // model:'aggregate/deepseek-v4-1-flash'}`。
  //
  // 后果比「报错」严重得多：那个名字上游当然不认识，回 11102
  // `model [...] service info not found`，被归类为 `model_unavailable`
  // ⇒ **给这个模型写 6 小时模型级冷却** —— 一个纯粹由我方前缀引起的失败，
  // 被记成了「上游没有这个模型」。之后所有同名请求都选不到号。
  //
  // ⚠️ 判据是**前缀完全匹配**（`=== id` 或 `startsWith(id + '/')`），
  // 不是「包含 `aggregate/`」—— 否则 `buddy/aggregate/x` 会被误吞。
  const AGG_PREFIX = `${AGGREGATE_PROVIDER_ID}/`
  // ## 🔴 裸名别名也走这里（用户要求）
  //
  // 实测缺陷：客户端写官方拼写 `DeepSeek-V4.1-Flash`（大写 + 点）时，
  // 裸名被**原样**送给默认供应商 buddy，而 buddy 的真实 id 是小写
  // `deepseek-v4.1-flash` ⇒ 上游回 `service info not found`
  // ⇒ 用户看到像「模型不存在」，实际只是拼写没归一。
  //
  // ⚠️⚠️ **必须在 `splitModelName` 之前判定**（所以我把它并进这个 guard）：
  // 否则 `providerId` 被设成 `aggregate` 后，代码会走到下面按**注册表**
  // 查供应商的地方，而 `aggregate` **不在注册表里**（它是虚拟 provider）
  // ⇒ 报「未知供应商 aggregate」。我第一版就是这么写的，线上立刻复现。
  const bareAlias = rawModel.includes('/')
    ? undefined
    : aggregateAliasForBareModel(rawModel)
  if (bareAlias !== undefined || rawModel === AGGREGATE_PROVIDER_ID || rawModel.startsWith(AGG_PREFIX)) {
    const aggregateResult = await handleAggregateChat({
      model: bareAlias ?? rawModel.slice(AGG_PREFIX.length),
      // ⚠️ 就地算 `wantsStream`（不用外层那个 `const`）——
      // 本分支在它**之前**执行（必须早于 `splitModelName`），
      // 引用未初始化的 `const` 会抛 TDZ 错误。判据与外层**逐字一致**：
      // OpenAI 规范里 `stream` 缺省是 `false`（非流式）。
      wantsStream: normalizedBody.stream === true,
      rawBody: normalizedBody, request, env, realm, ctx, sessionKey, subkey,
    })
    // 聚合全部候选失败：退 token 预留（请求数保留，与旧口径一致）
    if (aggregateResult.response.status >= 400 && subkey !== undefined) releaseQuota(env, subkey, ctx)
    return aggregateResult
  }

  // ⚠️ 多供应商路由：`provider/model` 前缀决定去哪家。
  // 无前缀时回落到默认供应商（保持既有用户兼容 —— 他们已经在用裸模型名）。
  const routed = splitModelName(rawModel, providerIds(), DEFAULT_PROVIDER)

  // ⚠️ 裸名别名已并入上面的 aggregate guard（必须早于 `splitModelName`）。
  const providerId = routed.provider
  const model = routed.model


  // ⚠️ **读客户端要的是流式还是非流式**（实测踩到的严重缺陷）。
  //
  // 上游只支持流式，故我们一律以流式请求它；但客户端可能要非流式。
  // 原实现**从不检查**这个字段，一律把 SSE 转发回去 ——
  // 非流式客户端拿到 `data: {...}` 文本，JSON.parse 直接报
  // `Unexpected JSON token at offset 5`（offset 5 就是 `data:` 的冒号）。
  /**
   * 客户端是否要流式。
   *
   * ⚠️ **OpenAI 规范里 `stream` 缺省是 `false`（非流式）**。
   * 我第一版写成「缺省按流式」，结果非流式工具调用（客户端没传 stream）
   * 仍返回 SSE 原文 —— 客户端 `JSON.parse` 报
   * `Unexpected JSON token at offset 5`。已用真实请求复现。
   *
   * 故判据是**严格等 true**：只有显式 `stream: true` 才走流式。
   */
  const wantsStream = normalizedBody.stream === true

  // ⚠️ **用户关闭的供应商必须拒绝路由**（关闭 = 彻底关掉，不只是从目录里消失）。
  //
  // ## 为什么必须在这里拦
  //
  // 只在 `/v1/models` 里过滤是**不够的** —— 客户端可能缓存了旧目录，
  // 或者直接按名字硬编码调用。那会让「我明明关了它」变成一句空话：
  // 关了之后仍能用，只是「不好找」而已。
  //
  // ⚠️ 判据读的是**服务端**设置（DO storage），不是浏览器 localStorage ——
  // 后者只在面板生效，API 照样能调。
  const closedByUser = await isProviderClosedByUser(env, providerId)
  if (closedByUser) {
    if (subkey !== undefined) releaseQuota(env, subkey, ctx)
    return {
      response: jsonError(
        403,
        `供应商「${providerId}」已被你在面板中关闭。如需使用，请在「供应商与账号」页重新启用。`,
        'provider_disabled',
      ),
    }
  }

  // ⚠️ **用户停用的模型在直连路径同样必须拒绝**（停用 = 彻底关掉）。
  // 此前只有聚合路径与 `/v1/models` 目录过滤停用列表，直连写
  // `provider/model` 仍能调通 —— 「我关了它」变成一句空话。
  // 判据直接复用聚合路径的 `filterDisabledCandidates`（同源停用列表、
  // 双 realm 合并），避免两条路径口径分叉。
  const enabled = await filterDisabledCandidates(env, realm, [
    { provider: providerId, realId: model, realName: model, price: Number.POSITIVE_INFINITY, supportsImage: false },
  ])
  if (enabled.length === 0) {
    if (subkey !== undefined) releaseQuota(env, subkey, ctx)
    return {
      response: jsonError(
        403,
        `模型「${providerId}/${model}」已被你在面板中停用。`
          + '如需使用，请在「供应商与账号」页重新启用对应模型。',
        'model_disabled',
      ),
    }
  }

  // 非 WorkBuddy 的供应商走独立的 Provider 接口（协议差异极大，
  // 不能把分支塞进下面这段 WorkBuddy 专用逻辑里）。
  //
  // ## ⚠️ 判据是「**是不是 WorkBuddy 系**」，不是「是不是默认供应商」
  //
  // 改前写的是 `providerId !== DEFAULT_PROVIDER` —— 在默认值恰好是 buddy 时
  // 两者等价，但它把「这段代码是腾讯私有协议」这一事实藏在了
  // 「默认供应商」这个无关概念后面。把默认值改成 Trae 之后，这个分支会让
  // **Trae 走进腾讯私有协议路径**：用 SOLO 请求体去 POST `/v2/chat/completions`，
  // 拿到的是腾讯的错误信封，且会被记成 Trae 账号失败。
  //
  // ⇒ 判据改为「buddy / workbuddy 两个变体」，与默认供应商彻底解耦。
  if (providerId !== 'buddy' && providerId !== 'workbuddy') {
    const providerResult = await handleProviderChat({ providerId, model, wantsStream, rawBody: normalizedBody, request, env, realm, ctx, tried: [], sessionKey, subkey })
    if (providerResult.response.status >= 400 && subkey !== undefined) releaseQuota(env, subkey, ctx)
    return providerResult
  }

  // ⚠️ **必须把请求体里的 model 改写成去前缀的裸名**（实测踩到的真实缺陷，
  // 且必须在 `prepareChatBody` **之前**做 —— 它会连 `model` 一起复制）。
  //
  // 客户端发 `workbuddy/deepseek-v4-flash` 时，若不改写，上游收到带前缀的名字，
  // 回应：`model [workbuddy/deepseek-v4-flash] service info not found`。
  //
  // 后果比「报错」严重得多：该错误被归类为 `model_unavailable`（11102），
  // 于是**给这个模型写了 6 小时的模型级冷却** —— 一个纯粹由我方前缀引起的
  // 失败，被记成了「上游没有这个模型」。此后所有**裸名**请求都会因为这个
  // 冷却而选不到号，对外表现为「没有可用账号」，与真实原因毫无关系。
  //
  // 故这是「一个前缀写错 → 整个模型被拉黑 6 小时」的放大器，必须在这里切断。
  const upstreamBody = model !== rawModel ? { ...normalizedBody, model } : normalizedBody

  let prepared: string
  try {
    prepared = sanitizeChatBody(prepareChatBody(upstreamBody).body)
  } catch (error) {
    if (subkey !== undefined) releaseQuota(env, subkey, ctx)
    return {
      response: jsonError(400, error instanceof Error ? error.message : String(error), 'invalid_request_error'),
    }
  }

  const bases = resolveUpstream(env)
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  // PR5：粘性键加 provider 维度 + 在途租约（同会话并发只有持有者用粘性，
  // 其余摊开选号，避免全压同一账号把先前的流踢掉）。
  const scopedSessionKey = sessionKeyForProvider(sessionKey, providerId)
  const sessionLeaseOwner = scopedSessionKey === '' ? undefined : crypto.randomUUID()
  const stickyOwned = scopedSessionKey === '' || sessionLeaseOwner === undefined
    ? false
    : await pool.acquireSessionLease(scopedSessionKey, sessionLeaseOwner, Date.now()).catch(() => false)
  const releaseStickyLease = async (): Promise<void> => {
    if (scopedSessionKey !== '' && sessionLeaseOwner !== undefined) {
      await pool.releaseSessionLease(scopedSessionKey, sessionLeaseOwner).catch(() => {})
    }
  }

  // ⚠️ `tried` 必须**跨重试保留**，否则会在两个账号之间无限来回
  // （Go 侧 account-pool.ts:905-914 记录过这个缺陷）。
  const tried: string[] = []
  let lastError: { status: number; message: string; kind: string; decision?: ErrorDecision } | undefined

  // ⚠️ IP 级 WAF 拦截的**前置检查**：激活期内直接失败，**连一个号都不试**。
  // 理由：轮转会把一次客户端请求放大成 N 次撞同一堵墙，反而加重风控
  // （Go 侧实测：3 个账号 1 秒内全部 403）。判据与窗口见 AccountPoolDO 的常量注释。
  if (await pool.wafGateActive(Date.now(), providerId)) {
    return {
      response: jsonError(
        503,
        '出口 IP 疑似被上游 WAF 拦截（短时间内多个账号接连 403），已暂停轮转以避免加重风控。稍后自动恢复。',
        'waf_ip_blocked',
        { retryAfterMs: 60_000 },
      ),
      decision: decideError({ kind: 'waf_blocked' }),
      errorKind: 'waf_ip_blocked',
    }
  }

  for (let attempt = 0; attempt <= MAX_ROTATE; attempt += 1) {
    const now = Date.now()
    // ⚠️ 限定默认供应商：池里可能同时有 cline 等家的账号，
    // 拿它们的凭据去打 WorkBuddy 端点必然 401（看起来像「凭据坏了」）。
    // 会话粘性：只首轮用（换号后还粘回去会死循环）
    const buddyPreferred =
      tried.length === 0 && stickyOwned ? await pool.getSession(scopedSessionKey, now) : ''
    // ⚠️ 这一段是 **WorkBuddy 专用**路径（见上面「非 WorkBuddy 走独立接口」
    // 那个分支），故这里的供应商恒为 `buddy`，不能写 `DEFAULT_PROVIDER` ——
    // 否则默认值一换成 Trae，这里就会去挑 **Trae 账号**然后用 WorkBuddy 的
    // 私有协议发请求，拿到的是无意义的错误信封。
    const candidate = await pickCandidate(
      pool, realm, model, tried, now, LEGACY_PROVIDER,
      buddyPreferred === undefined ? '' : buddyPreferred,
    )
    if (candidate === undefined) {
      await releaseStickyLease()
      // 没有可用账号了：若之前有过失败，报最后一次的真实原因（更有信息量）
      if (lastError !== undefined) {
        return {
          response: jsonError(lastError.status, `所有可用账号均失败，最后一次：${lastError.message}`, lastError.kind),
        }
      }
      return {
        response: jsonError(
          503,
          '没有可用账号（请先登录/导入凭据；若已导入，检查是否全部处于冷却或禁用状态）',
          'no_available_account',
        ),
      }
    }
    tried.push(candidate.uid)

    // ② 构造出站请求
    const machineId = await deriveDeviceId(candidate.uid, 'machine')
    const sessionId = await deriveDeviceId(candidate.uid, 'session')
    const conversationRequestId = crypto.randomUUID().replaceAll('-', '')

    let upstream: Response
    /*
     * ⚠️ 必须在 fetch **之前**建：它同时提供 signal 与「收到头后清除计时器」。
     * 不在这里声明（例如内联 `upstreamSignal(request)`）就**没机会 clear**，
     * 于是定时器会在 60 秒后掐断一个正在正常输出的流。
     */
    const headerWait = upstreamSignal(request)
    try {
      upstream = await credentialFetch(`${bases.chat}/v2/chat/completions`, {
        method: 'POST',
        // ⚠️ 与 provider 路径用**同一套**参考实现口径的头（见 referenceChatHeaders）。
        // 两条 chat 路径的口径必须一致，否则国内版与国际版会表现不同。
        headers: referenceChatHeaders({
          uid: candidate.uid,
          accessToken: candidate.credential.accessToken,
          // ⚠️ 这一段只服务 WorkBuddy 系（见上面那个分支的说明），
          // 故variant 直接按 providerId 判，不依赖 DEFAULT_PROVIDER。
          variant: providerId === 'workbuddy' ? 'workbuddy' : 'buddy',
        }),
        body: prepared,
        // ⚠️ 等响应头也要有上限（见 UPSTREAM_HEADER_TIMEOUT_MS）：
        // 只绑 request.signal 时，上游「接了连接却不回头」会让这个 await 永久挂着。
        signal: headerWait.signal,
      })
      /*
       * 🔴 **拿到响应头就必须立刻清掉等待计时器**（真实缺陷，2026-12-14）。
       *
       * `upstreamSignal` 里的定时器对**整个 fetch 生命周期**生效 ——
       * 不在收到响应头后清掉，它会在第 60 秒把**正在正常输出**的
       * SSE 响应体一起掐断（长回答 >60s 时必现）。
       */
      headerWait.clear()
    } catch (error) {
      // 失败路径也要清：否则定时器会在这个请求结束后仍然持有 controller
      headerWait.clear()
      const message = error instanceof Error ? error.message : String(error)
      /*
       * ⚠️ 客户端主动断开 ≠ 上游失败：前者不该记账、也不该换号
       * （客户端都走了，再打下一个号纯属浪费配额）。
       */
      if (request.signal.aborted) {
        /*
         * 🔴 **客户端取消必须立刻结束，不能 `continue`**（真实缺陷，2026-12-14）。
         *
         * `continue` 会回到循环顶部**再选下一个候选账号**并再发一次上游请求 ——
         * 而客户端早就断开了，那个请求的响应没人接收，纯属浪费配额与并发槽。
         *
         * ⚠️ 症状：用户点一次「停止」，后台却继续按候选数量打 N 个上游请求；
         * 池子里还会逐个 `applyFailure`，把健康账号一个个弄成冷却。
         */
        await releaseStickyLease()
        return {
          response: jsonError(499, '请求已被客户端取消（连接已断开）', 'client_closed_request'),
        }
      }
      /*
       * 等响应头超时 ⇒ 请求可能已被上游受理并在生成，**不换号重放**
       * （PR4 决策表）：重放会重复生成/计费。软冷却退避，回 504+Retry-After。
       */
      if (isHeaderTimeout(error)) {
        const decision = decideError({ kind: 'network', phase: 'header_timeout', message })
        const t = pool
          .applyFailure({
            uid: candidate.uid,
            kind: decision.dimension,
            now: Date.now(),
            reason: `buddy: 上游 ${UPSTREAM_HEADER_TIMEOUT_MS}ms 内未返回响应头`.slice(0, 200),
          })
          .catch(() => {})
        if (ctx !== undefined) ctx.waitUntil(t)
        lastError = {
          status: decision.clientStatus,
          message: `上游 ${Math.round(UPSTREAM_HEADER_TIMEOUT_MS / 1000)} 秒内未返回响应（请求可能已被受理，未自动重放）`,
          kind: 'network',
          decision,
        }
        break
      }
      const decision = decideError({ kind: 'network', phase: 'network', message })
      lastError = { status: decision.clientStatus, message: redactErrorText(message), kind: 'network', decision }
      if (!decision.rotate) break
      continue
    }

    // ③ 上游错误：分类 → 记账 → 决定是否换号
    if (!upstream.ok) {
      const text = await readTextCapped(upstream.body, UPSTREAM_ERROR_MAX_BYTES)
      const { kind, msg } = classify(upstream.status, text)
      const { dimension, resetAt } = refineModelScoped(kind, text)
      const retryAfterMs = resetAt === undefined
        ? parseRetryAfterMs(upstream.headers)
        : Math.max(0, resetAt - Date.now())
      const decision = decideError({
        kind, httpStatus: upstream.status, phase: 'response',
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      })
      const mapped = { ...decision, dimension: kind === 'rate_limited' ? dimension : decision.dimension }

      // ⚠️ WAF 403 需要**双记账**：
      // ① 账号级软冷却（下方 applyFailure）—— 让这个号暂时别用；
      // ② **IP 级判定**（noteWaf）—— 若短窗内多个不同号都命中，说明是出口 IP 被拦，
      //    此时继续轮转毫无意义（撞的是同一堵墙），必须 fail-fast。
      if (kind === 'waf_blocked') {
        const ipBlocked = await pool.noteWaf(candidate.uid, Date.now(), providerId).catch(() => false)
        if (ipBlocked) {
          lastError = {
            status: 503,
            message: '出口 IP 疑似被 WAF 拦截（短窗内多个账号接连 403）',
            kind: 'waf_ip_blocked',
            decision: decideError({ kind: 'waf_blocked' }),
          }
          break // 不再轮转下一个号
        }
      }

      // 记账（按类别落到正确维度）
      if (mapped.punish) {
        await pool
          .applyFailure({
            uid: candidate.uid,
            kind: mapped.dimension,
            now: Date.now(),
            ...(model !== '' ? { model } : {}),
            // ⚠️ 带上上游给的重置时刻（文案里的 `reset at … UTC+8`）。
            // 模型级冷却据此对齐上游墙钟，而不是我们自己猜 6 小时指数退避 ——
            // 猜早了会继续撞限流，猜晚了白白少用几小时。
            ...(resetAt !== undefined ? { resetAt } : {}),
            ...(msg !== '' ? { reason: redactErrorText(`${kind}: ${msg}`).slice(0, 200) } : {}),
          })
          .catch(() => {
            // 记账失败不该让回复失败：这是可观测性问题，不是正确性问题
          })
      }

      lastError = {
        status: decision.clientStatus,
        message: redactErrorText(`${kind}: ${msg || text.slice(0, 160)}`),
        kind,
        decision,
      }

      if (!decision.rotate) break
      continue // 换号重试
    }

    // ④ 成功：按上游流**逐帧透传**，同时判断是否需要记账
    if (upstream.body === null) {
      lastError = {
        status: 502, message: '上游返回空 body', kind: 'server',
        decision: decideError({ kind: 'server' }),
      }
      continue
    }

    const startedAt = Date.now()
    return {
      response: await streamResponse(upstream.body, {
        ...makeStreamHooks({
          pool, ctx, env, subkey, uid: candidate.uid, modelLabel: model,
          sessionKey: scopedSessionKey, startedAt: startedAt, tried,
          ...(sessionLeaseOwner === undefined ? {} : { sessionLeaseOwner }),
          stickyOwned,
        }),
        clientGone: () => request.signal.aborted,
      }, wantsStream ? undefined : { model }),
    }
  }

  // 所有轮转都失败：解绑粘性（绑定的号已证明不可用）+ 释放租约 + 退 token 预留
  if (stickyOwned && scopedSessionKey !== '') {
    for (const uid of tried) await pool.unbindSessionIf(scopedSessionKey, uid).catch(() => {})
  }
  await releaseStickyLease()
  if (subkey !== undefined) releaseQuota(env, subkey, ctx)
  //
  // ⚠️ **失败也要记用量**（见 `recordFailedRequest` 的说明）：
  // 否则面板的「失败数 / 失败率」恒为 0，用户看到的是「零失败」而请求一直在失败。
  recordFailedRequest(pool, ctx, model, tried, Date.now(), lastError?.kind)
  return {
    response: jsonError(
      lastError?.status ?? 502,
      lastError === undefined
        ? '所有账号均失败'
        : lastError.decision !== undefined && !lastError.decision.rotate
          ? lastError.message
          : `所有账号均失败，最后一次：${lastError.message}`,
      lastError?.kind ?? 'upstream_error',
      {
        ...(lastError?.decision?.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: lastError.decision.retryAfterMs }),
      },
    ),
    ...(lastError?.decision === undefined ? {} : { decision: lastError.decision }),
    ...(lastError?.kind === undefined ? {} : { errorKind: lastError.kind }),
  }
}

/** 流终态（成功/失败/取消三选一，exactly-once 结算的依据）。 */
export interface StreamTerminal {
  status: 'success' | 'error' | 'cancelled'
  usage?: { input: number; output: number }
  error?: string
  decision?: ErrorDecision
}

export interface StreamHooks {
  /** 首个**有效内容**帧到达（清熔断/绑会话的时机）。 */
  onFirstContent: () => void
  /** 终态回调：用量、账号健康、配额结算都在这里 exactly-once 完成。 */
  onTerminal: (terminal: StreamTerminal) => void
  clientGone?: () => boolean
}

/** 流式心跳间隔：上游沉默时给中间层/客户端一个保活信号。 */
export const STREAM_HEARTBEAT_MS = 15_000
/** 流总时长上限：防慢滴漏无限延长（长生成 30 分钟足够宽裕）。 */
export const STREAM_MAX_TOTAL_MS = 30 * 60_000
/** 流总字节上限：防异常上游无限灌数据。 */
export const STREAM_MAX_BYTES = 32 * 1024 * 1024
/** 非流式聚合上限：整包缓冲必须有界。 */
export const NON_STREAMING_MAX_BYTES = 16 * 1024 * 1024
/** 上游错误体读取上限：诊断只需头部。 */
export const UPSTREAM_ERROR_MAX_BYTES = 64 * 1024

export interface StreamLimits {
  heartbeatMs?: number
  idleMs?: number
  maxTotalMs?: number
  maxBytes?: number
  maxFrameBytes?: number
}

/**
 * 统一的流记账钩子（buddy / provider / 续期重试三条路径共用）。
 *
 * 此前四处调用点各写一份 onFirstChunk/onError/onFinish，口径漂移：
 * 续期分支漏 settleUsage（配额不结算）、流内错误后 onFinish 仍记
 * ok:true（成功失败双记）。收敛到这里后终态只结算一次：
 * - success：记用量 ok + 配额按实际结算；
 * - error：按决策罚号 + 记失败用量 + 有 usage 按实际结算、无则释放预留；
 * - cancelled：不罚号 + 记失败用量 + 同上结算/释放。
 */
function makeStreamHooks(input: {
  pool: DurableObjectStub<AccountPoolDO>
  ctx?: ExecutionContext
  env: Env
  subkey?: SubkeyContext
  uid: string
  modelLabel: string
  sessionKey: string
  startedAt: number
  tried: readonly string[]
  /** 会话在途租约 owner（PR5）；终态时释放。 */
  sessionLeaseOwner?: string
  /** 是否持有粘性租约：没拿到时不 bind/unbind，避免覆盖并发持有者的绑定。 */
  stickyOwned?: boolean
}): StreamHooks {
  const { pool, ctx, env, subkey, uid, modelLabel, sessionKey, startedAt, tried } = input
  let terminalDone = false
  const track = (task: Promise<unknown>): void => {
    if (ctx !== undefined) ctx.waitUntil(task)
    else void task
  }
  return {
    onFirstContent: () => {
      track(pool.noteSuccess(uid, Date.now()).catch(() => {}))
      if (sessionKey !== '' && input.stickyOwned !== false) {
        track(pool.bindSession(sessionKey, uid, Date.now()).catch(() => {}))
      }
    },
    onTerminal: (terminal) => {
      if (terminalDone) return
      terminalDone = true
      const usage = terminal.usage
      if (terminal.status === 'success') {
        track(pool.recordUsage({
          at: Date.now(), uid, model: modelLabel,
          input: usage?.input ?? 0, output: usage?.output ?? 0,
          ok: true, ms: Date.now() - startedAt,
        }).catch((error: unknown) => {
          console.error('[usage] 记录用量失败：', error instanceof Error ? error.message : String(error))
        }))
      } else {
        // PR5：绑定的账号失败就解绑（条件解绑，不误删并发新绑定），
        // 否则下一轮还粘回死账号。取消不解绑（账号本身没问题）。
        if (terminal.status === 'error' && sessionKey !== '' && input.stickyOwned !== false) {
          track(pool.unbindSessionIf(sessionKey, uid).catch(() => {}))
        }
        if (terminal.status === 'error' && terminal.decision?.punish === true) {
          track(pool.applyFailure({
            uid,
            kind: terminal.decision.dimension,
            now: Date.now(),
            reason: (terminal.error ?? 'stream error').slice(0, 200),
          }).catch(() => {}))
        }
        recordFailedRequest(
          pool, ctx, modelLabel, tried, Date.now(),
          terminal.status === 'cancelled' ? 'client_closed_request' : 'stream_error',
        )
      }
      if (subkey !== undefined) {
        if (usage !== undefined) {
          track(settleUsage(env, subkey, usage.input, usage.output, modelLabel))
        } else if (terminal.status === 'success') {
          track(settleUsage(env, subkey, 0, 0, modelLabel))
        } else {
          releaseQuota(env, subkey, ctx)
        }
      }
      if (sessionKey !== '' && input.sessionLeaseOwner !== undefined) {
        track(pool.releaseSessionLease(sessionKey, input.sessionLeaseOwner).catch(() => {}))
      }
    },
  }
}

/**
 * 把上游 body 逐帧转换成给客户端的 SSE 流。
 *
 * ⚠️ **绝不缓冲**：不 `await response.text()`，否则 Free 计划的 10ms CPU
 * 会在长回答上超限，且客户端失去逐字输出。
 *
 * PR4 改造：pull 驱动背压（慢消费者不再让上游无限积压）、cancel 传播
 * 到上游 reader、全帧错误预筛、首个有效内容帧才算成功、终态状态机
 * exactly-once、心跳与总时长/总字节上限。
 */
export function streamResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  hooks: StreamHooks,
  nonStreaming?: { model: string },
  limits: StreamLimits = {},
): Response | Promise<Response> {
  if (nonStreaming !== undefined) {
    return nonStreamingResponse(upstreamBody, nonStreaming.model, hooks, limits)
  }

  const heartbeatMs = limits.heartbeatMs ?? STREAM_HEARTBEAT_MS
  const idleMs = limits.idleMs ?? STREAM_IDLE_TIMEOUT_MS
  const maxTotalMs = limits.maxTotalMs ?? STREAM_MAX_TOTAL_MS
  const maxBytes = limits.maxBytes ?? STREAM_MAX_BYTES

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const reader = upstreamBody.getReader()
  const parser = new SseParser(limits.maxFrameBytes)
  const translator = createFrameTranslator()
  const startedAt = Date.now()
  let lastDataAt = startedAt
  let totalBytes = 0
  let frameSeq = 0
  let sawContent = false
  let sawDone = false
  let usage: { input: number; output: number } | undefined
  let upstreamDone = false
  let cancelled = false
  let terminal: StreamTerminal | undefined
  // 输出先攒字符串、drain 时批量 encode 一次（逐帧 encode 是纯浪费）
  const queue: string[] = []
  let queueHead = 0

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined
  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }

  const sendTerminal = (t: StreamTerminal): void => {
    if (terminal !== undefined) return
    terminal = t
    stopHeartbeat()
    hooks.onTerminal(t)
  }

  const failWith = (message: string): void => {
    const clean = redactErrorText(message)
    queue.push(errorFrame(clean))
    sendTerminal({
      status: 'error',
      ...(usage === undefined ? {} : { usage }),
      error: clean,
      decision: decisionForStreamError(clean),
    })
    upstreamDone = true
    void reader.cancel().catch(() => {})
  }

  const handleEvent = (data: string): void => {
    if (terminal !== undefined) return
    if (data === '[DONE]') {
      sawDone = true
      queue.push(doneFrame())
      upstreamDone = true
      void reader.cancel().catch(() => {})
      return
    }
    frameSeq += 1
    if (!data.trimStart().startsWith('{')) {
      failWith(`非预期的 SSE 数据帧（不是 JSON 对象）：${data.slice(0, 160)}`)
      return
    }
    // 全帧错误预筛 + 首内容判定共用一次解析（正常帧只付帧头有界扫描）
    let parsed: Record<string, unknown> | undefined
    if (mayBeErrorFrame(data) || !sawContent) {
      try {
        const obj = JSON.parse(data) as unknown
        if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>
        }
      } catch {
        failWith(`无法解析的上游帧：${data.slice(0, 160)}`)
        return
      }
      if (parsed !== undefined) {
        const errMsg = detectErrorFrame(parsed)
        if (errMsg !== undefined) {
          failWith(errMsg)
          return
        }
      }
    }
    if (mayHaveUsage(data)) {
      try {
        const obj = parsed ?? (JSON.parse(data) as { usage?: { prompt_tokens?: number; completion_tokens?: number } })
        const u = (obj as { usage?: { prompt_tokens?: number; completion_tokens?: number } }).usage
        if (u !== undefined && typeof u.prompt_tokens === 'number') {
          usage = { input: u.prompt_tokens, output: u.completion_tokens ?? 0 }
        }
      } catch { /* usage 解析失败不影响转发 */ }
    }
    if (!sawContent && parsed !== undefined && frameHasContent(parsed)) {
      sawContent = true
      hooks.onFirstContent()
    }
    queue.push(translator.translate(data))
  }

  const finishUpstream = (): void => {
    if (terminal !== undefined) return
    try {
      const tail = decoder.decode()
      const events = [...(tail === '' ? [] : parser.push(tail)), ...parser.finish()]
      for (const ev of events) handleEvent(ev.data)
    } catch (error) {
      failWith(error instanceof Error ? error.message : String(error))
      return
    }
    if (terminal !== undefined) return
    if (!sawContent && !sawDone) {
      failWith('上游流在产生任何内容前结束（疑似被截断）')
      return
    }
    if (!sawDone) queue.push(doneFrame())
    sendTerminal({ status: 'success', ...(usage === undefined ? {} : { usage }) })
    upstreamDone = true
  }

  /** 等一次上游读，带空闲与总时长截止（心跳由独立定时器发）。 */
  const waitRead = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    const now = Date.now()
    const deadlineMs = Math.max(1, Math.min(
      idleMs - (now - lastDataAt),
      maxTotalMs - (now - startedAt),
    ))
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(Date.now() - startedAt > maxTotalMs
          ? `上游流总时长超过上限（${Math.round(maxTotalMs / 1000)} 秒），已终止`
          : `上游流空闲超时：${Math.round(idleMs / 1000)} 秒内没有任何数据（连接疑似卡死）`))
      }, deadlineMs)
    })
    try {
      return await Promise.race([reader.read(), timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // 心跳独立定时器：上游沉默且下游想要数据时发注释帧保活；
      // 队列里有待发内容时不插队（避免心跳跑到正文前面）。
      heartbeatTimer = setInterval(() => {
        if (terminal !== undefined || cancelled) {
          stopHeartbeat()
          return
        }
        if (queueHead < queue.length) return
        if (Date.now() - lastDataAt < heartbeatMs) return
        if ((controller.desiredSize ?? 0) > 0) {
          try { controller.enqueue(encoder.encode(heartbeatFrame())) } catch { stopHeartbeat() }
        }
      }, Math.max(10, Math.min(heartbeatMs, 1000)))
      // Node 测试环境下不阻止进程退出（Workers 的 setInterval 返回数字，无 unref）
      ;(heartbeatTimer as unknown as { unref?: () => void }).unref?.()
    },
    async pull(controller) {
      // 先把已排队输出按背压吐出（整批一次 encode）
      if (queueHead < queue.length && (controller.desiredSize ?? 0) > 0) {
        controller.enqueue(encoder.encode(queue.slice(queueHead).join('')))
        queueHead = queue.length
      }
      if (queueHead >= queue.length) {
        queue.length = 0
        queueHead = 0
        if (terminal !== undefined || upstreamDone) {
          if (terminal === undefined) finishUpstream()
          if (queue.length === 0) {
            try { controller.close() } catch { /* 已关闭 */ }
            try { reader.releaseLock() } catch { /* 忽略 */ }
          }
          return
        }
      } else {
        return
      }

      try {
        const { done, value } = await waitRead()
        if (cancelled) return
        if (done) {
          upstreamDone = true
          finishUpstream()
        } else if (value !== undefined) {
          lastDataAt = Date.now()
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            failWith(`上游流总字节超过上限（${maxBytes} 字节），已终止`)
          } else {
            const text = decoder.decode(value, { stream: true })
            for (const ev of parser.push(text)) handleEvent(ev.data)
          }
        }
      } catch (error) {
        if (cancelled || hooks.clientGone?.() === true) {
          sendTerminal({ status: 'cancelled', ...(usage === undefined ? {} : { usage }) })
          upstreamDone = true
          return
        }
        failWith(`流传输中断：${error instanceof Error ? error.message : String(error)}`)
      }
      if (queueHead < queue.length && (controller.desiredSize ?? 0) > 0) {
        controller.enqueue(encoder.encode(queue.slice(queueHead).join('')))
        queueHead = queue.length
      }
      if (terminal !== undefined && queueHead >= queue.length) {
        try { controller.close() } catch { /* 已关闭 */ }
        try { reader.releaseLock() } catch { /* 忽略 */ }
      }
    },
    cancel() {
      // 客户端取消：传播到上游 reader，不罚号，配额按已产生 usage 结算
      cancelled = true
      void reader.cancel().catch(() => {})
      sendTerminal({ status: 'cancelled', ...(usage === undefined ? {} : { usage }) })
    },
  })

  return new Response(stream, { status: 200, headers: sseHeaders() })
}

/** 帧里是否有有效内容（正文/推理/工具调用/finish）。 */
function frameHasContent(frame: Record<string, unknown>): boolean {
  const choices = frame.choices
  if (!Array.isArray(choices)) return false
  for (const c of choices) {
    if (c === null || typeof c !== 'object') continue
    const ch = c as Record<string, unknown>
    if (typeof ch.finish_reason === 'string' && ch.finish_reason !== '') return true
    const delta = ch.delta
    if (delta === null || typeof delta !== 'object') continue
    const d = delta as Record<string, unknown>
    if (typeof d.content === 'string' && d.content !== '') return true
    if (typeof d.reasoning_content === 'string' && d.reasoning_content !== '') return true
    if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) return true
  }
  return false
}

/**
 * 非 WorkBuddy 供应商的对话处理。
 *
 * ## 为什么要单独一条路径，而不是复用上面那段
 *
 * 上面那段是 **WorkBuddy 专用**的：它依赖 `/v2/chat/completions` 这个固定路径、
 * 四套客户端指纹、`prepareChatBody` 的 4 处必改、以及 WorkBuddy 特有的错误码表。
 * 把这些塞进一个「通用」循环里，只会让 WorkBuddy 的逻辑被稀释、
 * 而其它供应商仍要写一堆 `if (provider === ...)`。
 *
 * ⇒ 供应商差异**全部**收敛到 `Provider` 接口（见 `src/providers/types.ts`），
 * 这里只做「选号 → 调接口 → 记账 → 换号」这件与供应商无关的事。
 */
async function handleProviderChat(input: {
  providerId: string
  model: string
  /** 客户端是否要流式（false ⇒ 聚合成非流式 JSON）。 */
  wantsStream: boolean
  rawBody: unknown
  request: Request
  env: Env
  realm: string
  ctx?: ExecutionContext
  tried: string[]
  /** 会话粘性 key（由 `handleChatCompletions` 统一派生，空串 = 不做粘性）。 */
  sessionKey: string
  /** 子密钥上下文（透传下来记账用；主密钥时为 `undefined`）。 */
  subkey?: SubkeyContext
  /** 聚合探测选定的账号（PR5：探测与实际选号一致，首轮优先用它）。 */
  preferredUid?: string
}): Promise<GatewayResult> {
  const { providerId, model, wantsStream, rawBody, request, env, realm, ctx, sessionKey, subkey } = input

  const provider = findProvider(providerId)
  if (provider === undefined) {
    return { response: jsonError(404, `未知供应商「${providerId}」`, 'unknown_provider') }
  }
  if (!provider.capabilities.chat) {
    // ⚠️ 显式说明**为什么**不可用，而不是笼统报错
    return {
      response: jsonError(
        501,
        `供应商「${provider.name}」当前不支持对话。` +
          (provider.capabilities.loginBlockedReason ?? ''),
        'provider_chat_unsupported',
      ),
    }
  }

  // ⚠️ **realm 自动回退**（实测踩到：国际版登录成功却报「没有可用账号」）。
  //
  // 账号按凭据的 `extras.realm` 分片存放（WorkBuddy 国际版在 `global`），
  // 而客户端选分片靠查询参数 `?realm=`，缺省 `cn`。
  // 于是「国际版登录成功 → 用的时候报没有账号」，用户完全看不出
  // 是分片选错了（账号明明在，只是在另一个分片）。
  //
  // 只在「该分片里这个供应商**一个账号都没有**」时回退 ——
  // 否则会把「有账号但都在冷却」误判成「该换分片」，掩盖真实原因。
  let activeRealm = realm
  {
    const probe = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const hasHere = (await probe.listAccounts(realm, Date.now())).some(
      (a) => (a.provider ?? LEGACY_PROVIDER) === providerId,
    )
    if (!hasHere) {
      const other = realm === 'cn' ? 'global' : 'cn'
      const probeOther = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(other))
      const hasOther = (await probeOther.listAccounts(other, Date.now())).some(
        (a) => (a.provider ?? LEGACY_PROVIDER) === providerId,
      )
      if (hasOther) activeRealm = other
    }
  }

  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(activeRealm))
  // ⚠️ 与 WorkBuddy 路径同理：请求体里的 `model` 必须换成**去前缀**的裸名。
  // 各 provider 的 `chat()` 会把它直接放进上游请求，带前缀会被上游判为
  // 「没有这个模型」—— 而这个错误又会被记成模型级冷却（见上面的长注释）。
  const body =
    rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...(rawBody as Record<string, unknown>), model }
      : (rawBody as Record<string, unknown>)
  const tried = input.tried
  let lastError: { status: number; message: string; kind?: string; decision?: ErrorDecision } | undefined
  // PR5：provider 维度粘性键 + 在途租约（同 buddy 路径口径）
  const scopedSessionKey = sessionKeyForProvider(sessionKey, providerId)
  const sessionLeaseOwner = scopedSessionKey === '' ? undefined : crypto.randomUUID()
  const stickyOwned = scopedSessionKey === '' || sessionLeaseOwner === undefined
    ? false
    : await pool.acquireSessionLease(scopedSessionKey, sessionLeaseOwner, Date.now()).catch(() => false)
  const releaseStickyLease = async (): Promise<void> => {
    if (scopedSessionKey !== '' && sessionLeaseOwner !== undefined) {
      await pool.releaseSessionLease(scopedSessionKey, sessionLeaseOwner).catch(() => {})
    }
  }

  for (let attempt = 0; attempt <= MAX_ROTATE; attempt += 1) {
    const now = Date.now()
    // ⚠️ 供应商过滤交给 `pick()` 做（`provider` 字段），
    // **不要**在这里「先选中再筛掉」—— 那会让「池里有账号但当前供应商没账号」
    // 表现为「pick 返回了号、却被我丢掉」，最终误报「没有可用账号」（实测踩到）。
    // ⚠️ **会话粘性**：优先用该会话已绑定的账号（命中上游 prompt cache）。
    // `preferred` 只是「排到最前」，不可用时自然回落 —— 不会因为它挂了就报「无可用账号」。
    // ⚠️ 只在**首轮**（`tried` 为空）用粘性：已经在换号了还粘回去会死循环。
    const preferred = tried.length === 0
      ? (input.preferredUid !== undefined && input.preferredUid !== ''
          ? input.preferredUid
          : stickyOwned ? await pool.getSession(scopedSessionKey, now) : '')
      : ''
    const picked = await pool.pick({ realm: activeRealm, provider: providerId, model, exclude: tried, now, ...(preferred !== undefined && preferred !== '' ? { preferred } : {}) })
    if (picked === undefined) break
    tried.push(picked.uid)

    const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
    if (credential === undefined) {
      lastError = { status: 500, message: '账号缺少凭据', decision: { rotate: true, punish: false, dimension: 'soft', clientStatus: 500, acceptedUnknown: false } }
      continue
    }

    const startedAt = Date.now()
    // ⚠️ 续期只试一次（见下方 401 分支的说明）。
    let refreshed = false
    /**
     * 续期已经**成功返回**（拿到新凭据）—— 用于区分「续期失败」与
     * 「续期成功但重放失败」（见 catch 分支的说明）。
     */
    let refreshedDuringRetry = false
    /**
     * 续期失败的原因（若有）。
     *
     * ⚠️ 必须**回给用户**，不能只进日志 —— 否则用户看到的是上游那句
     * 误导性的 `IAM authentication Unauthorized`，而真实原因可能是
     * 「凭据缺少续期材料，请重新登录」（见下方 catch 的说明）。
     */
    let refreshFailure = ''
    let upstream: Response
    /*
     * ⚠️ 见 buddy 主路径的同名说明：**必须先声明**，才能在拿到响应头后 clear。
     * 内联 `upstreamSignal(request)` 会让 60s 定时器无法取消 ⇒ 长回答被腰斩。
     */
    let headerWait = upstreamSignal(request)
    try {
      upstream = await provider.chat(credential, { model, body, signal: headerWait.signal })
      headerWait.clear()
    } catch (error) {
      headerWait.clear()
      const message = error instanceof Error ? error.message : String(error)

      // ⚠️ **续期也要在 catch 分支里做**（实测踩到的架构不一致）。
      //
      // 8 家 provider 的 `chat()` 在非 200 时**抛 `ProviderError`**，
      // 而不是返回 `Response`（只有 opencode 返回）。于是网关的
      // `!upstream.ok` 分支**永远走不到** —— 401 续期逻辑形同虚设，
      // 表现为「cline 的 token 明明可以续期，却一直报 401」。
      //
      // 这里按同样的判据（鉴权类错误）尝试续期并重放一次。
      if (isAuthLikeFailure(0, message) && provider.refresh !== undefined && !refreshed) {
        try {
          refreshed = true
          // ⚠️ 走续期统一入口：一次性 RT 被并发消费会让健康账号「失效」
          const fresh = await refreshAndPersist({
            pool, realm: activeRealm, providerId, credential,
            refresh: (c) => provider.refresh!(c, AbortSignal.timeout(30_000)),
          })
          refreshedDuringRetry = true
          console.warn(`[refresh] ${providerId} 续期成功（catch 分支），已回写凭据`)
          headerWait = upstreamSignal(request)
          const retry = await provider.chat(fresh, { model, body, signal: headerWait.signal })
          headerWait.clear()
          if (retry.ok && retry.body !== null) {
            const startedAt2 = Date.now()
            return {
              response: await streamResponse(retry.body, {
                ...makeStreamHooks({
                  pool, ctx, env, subkey, uid: picked.uid, modelLabel: `${providerId}/${model}`,
                  sessionKey: scopedSessionKey, startedAt: startedAt2, tried,
                  ...(sessionLeaseOwner === undefined ? {} : { sessionLeaseOwner }),
                  stickyOwned,
                }),
                clientGone: () => request.signal.aborted,
              }, wantsStream ? undefined : { model }),
            }
          }
        } catch (refreshError) {
          /*
           * 🔴 **区分「续期本身失败」与「续期成功但重放仍失败」**
           * （真实缺陷，2026-12-13）。
           *
           * 这个 catch 同时接住两种异常：
           * ① `provider.refresh()` 抛错 —— 真·续期失败；
           * ② **续期成功后的重放**（上面那个 `provider.chat(fresh, …)`）抛错 ——
           *    续期是好的，失败的是**新令牌也调不通**。
           *
           * 我上一版把两者都写成「自动续期也失败了」，于是出现自相矛盾的文案：
           * `invalid access token（自动续期也失败了：…invalid access token）`
           * —— 用户看到的括号里外是同一句话，完全误导。
           *
           * ⇒ 用 `refreshed` 区分：它已在 `refresh()` 之前置 true，
           *   所以走到 catch 时若重放是问题，`refreshed` 恒为 true。
           *   ⚠️ 但那样无法区分「refresh 抛错」与「重放抛错」，故再加一个标记。
           */
          refreshFailure = refreshedDuringRetry
            ? `续期成功但新令牌仍不可用：${refreshError instanceof Error ? refreshError.message : String(refreshError)}`
            : (refreshError instanceof Error ? refreshError.message : String(refreshError))
          console.error(`[refresh] ${providerId} 续期/重放失败：`, refreshFailure)
        }
      }

      // ## 🔴 抛错型 provider 的失败**必须记账**（真实缺陷，2026-11-27）
      //
      // 除 opencode 外，cline/minimax/codearts/lobsterai/trae/qoder/qodercn/
      // raccoon/zcode/loomy/gemini/minimaxintl 的 `chat()` 在非 2xx 时**抛
      // `ProviderError`**（不走下面的 `!upstream.ok` 分支）。
      //
      // 而这个 catch 分支此前**只有** `lastError = …; continue` ——
      // 全程没有 `applyFailure`。后果是这 12 家的 429 不写冷却、402 不硬冷却、
      // 5xx 不熔断，`errTotal` **恒为 0**：面板上「错误数」永远是 0、账号永远
      // 显示「健康」，但请求一直失败。
      //
      // ⚠️ 这正是 AGENTS §9.7 说的「记账失效是静默的」：用户看不出任何异常。
      //
      // ⚠️ **客户端取消不能记成账号失败**：qoder/zcode/gemini 会把
      // 「请求已被客户端取消」原样抛进来。若不排除，用户点一次停止就换一个号
      // （客户端都走了还在打 3 个号），而且记账也会冤枉健康账号。
      const clientGone = request.signal.aborted
      if (clientGone) {
        // 🔴 同上：取消 = 整轮结束，不再试任何候选（见 buddy 路径的详细说明）。
        await releaseStickyLease()
        return {
          response: jsonError(499, '请求已被客户端取消（连接已断开）', 'client_closed_request'),
        }
      }

      // 分类：优先用 `ProviderError.httpStatus`（它已经带上了上游状态码），
      // 没有状态码时按 0 交给 `classify`（它会归为 network）。
      // `ProviderError` 带 `httpStatus`（上游状态码）；其它异常按 0 走 network。
      const status = error instanceof Error && 'httpStatus' in error
        ? (error as { httpStatus: number }).httpStatus
        : 0
      const { kind } = classify(status, message)
      const providerRetryable = error instanceof Error && 'retryable' in error
        ? (error as { retryable?: boolean }).retryable
        : undefined
      const providerRetryAfterRaw = error instanceof Error && 'retryAfterMs' in error
        ? (error as { retryAfterMs?: number }).retryAfterMs
        : undefined
      const decision = decideError({
        kind, httpStatus: status,
        phase: isHeaderTimeout(error) ? 'header_timeout' : status > 0 ? 'response' : 'network',
        message,
        ...(providerRetryable === undefined ? {} : { providerRotateHint: providerRetryable }),
        ...(providerRetryAfterRaw === undefined ? {} : { retryAfterMs: providerRetryAfterRaw }),
      })
      const mapped = decision
      /*
       * ⚠️ provider 自己解析出的「多久之后再来」要传下去（真实缺陷，2026-12-13）。
       *
       * 有些家不给 `Retry-After` 头，把时长写在正文里（Cline：`Try again in 19h 39m`）。
       * 不传的话冷却会退回首头或 1 小时快照 —— 而真实等待 19 小时，
       * 于是每次重试都再罚一次，账号永远用不了。
       */
      const providerRetryAfterMs = providerRetryAfterRaw
      if (mapped.punish) {
        const t = pool
          .applyFailure({
            uid: picked.uid,
            kind: mapped.dimension,
            now: Date.now(),
            ...(providerRetryAfterMs === undefined ? {} : { resetAt: Date.now() + providerRetryAfterMs }),
            reason: redactErrorText(`${providerId}: ${message}`).slice(0, 200),
          })
          .catch(() => {})
        if (ctx !== undefined) ctx.waitUntil(t)
      }

      /*
       * ⚠️ 有 `refreshFailure` 时必须拼进文案（catch 分支唯一能看到它的地方）。
       * 否则用户只看到上游那句 `invalid access token`，而真相是
       * 「refresh_token 已失效，请重新登录」—— 两者的下一步动作完全不同。
       */
      lastError = {
        status: decision.clientStatus,
        kind,
        decision,
        message: redactErrorText(refreshFailure === ''
          ? message
          : `${message}（自动续期也失败了：${refreshFailure.slice(0, 200)}）`),
      }
      if (!decision.rotate) break
      continue
    }

    if (!upstream.ok) {
      const text = await readTextCapped(upstream.body, UPSTREAM_ERROR_MAX_BYTES)

      // ⚠️ **401/403 先尝试续期，而不是直接判失败**（实测踩到）。
      //
      // 上游令牌都有寿命（实测本地凭据过期 5–7 小时），过期后所有请求 401。
      // 若不续期，账号用一天就废；而用户看到的是「凭据坏了」，
      // 完全想不到「只是该续期了」。
      //
      // 只试**一次**（`refreshed` 标记）：续期后仍 401 说明 refresh token 也废了，
      // 再试只是无谓地打上游。
      // ⚠️ **判据是「响应内容像鉴权失败」，不是「状态码等于 401/403」**。
      //
      // 实测踩到：CodeArts 的 security_token 过期报的是 **HTTP 400** +
      // `{"error_code":"APIG.0602","error_msg":"...security token has expired"}`。
      // 只看状态码的话，这个分支根本不进 —— 续期逻辑形同虚设，
      // 而 catch 分支（另一条路）已经改成按内容判了，两条路判据必须一致。
      if (isAuthLikeFailure(upstream.status, text) && provider.refresh !== undefined && !refreshed) {
        try {
          refreshed = true
          // ⚠️ 走续期统一入口：一次性 RT 被并发消费会让健康账号「失效」
          const fresh = await refreshAndPersist({
            pool, realm: activeRealm, providerId, credential,
            refresh: (c) => provider.refresh!(c, AbortSignal.timeout(30_000)),
          })
          refreshedDuringRetry = true
          // ⚠️ 重放请求（用新凭据）。这里直接用 continue 会重新选号，
          // 但我们要的是**同一个号**换新令牌重试 —— 故显式再发一次。
          headerWait = upstreamSignal(request)
          const retry = await provider.chat(fresh, { model, body, signal: headerWait.signal })
          headerWait.clear()
          if (retry.ok && retry.body !== null) {
            const startedAt2 = Date.now()
            return {
              response: await streamResponse(retry.body, {
                ...makeStreamHooks({
                  pool, ctx, env, subkey, uid: picked.uid, modelLabel: `${providerId}/${model}`,
                  sessionKey: scopedSessionKey, startedAt: startedAt2, tried,
                  ...(sessionLeaseOwner === undefined ? {} : { sessionLeaseOwner }),
                  stickyOwned,
                }),
                clientGone: () => request.signal.aborted,
              }, wantsStream ? undefined : { model }),
            }
          }
          // 续期后重放仍非 2xx：以重放的响应为准记账/决策，不丢弃
          const retryText = await readTextCapped(retry.body, UPSTREAM_ERROR_MAX_BYTES)
          const { kind: retryKind } = classify(retry.status, retryText)
          const retryDecision = decideError({ kind: retryKind, httpStatus: retry.status })
          if (retryDecision.punish) {
            await pool.applyFailure({
              uid: picked.uid, kind: retryDecision.dimension, now: Date.now(),
              ...(model !== '' ? { model } : {}),
              reason: redactErrorText(`${providerId} http=${retry.status}: ${retryText.slice(0, 160)}`),
            }).catch(() => {})
          }
          lastError = {
            status: retryDecision.clientStatus, kind: retryKind, decision: retryDecision,
            message: redactErrorText(retryText.slice(0, 300) || `http=${retry.status}`),
          }
          if (!retryDecision.rotate) break
          continue
        } catch (error) {
          // ## 🔴 续期失败的原因**必须带到用户可见的错误里**
          //
          // 实测缺陷（用户报「商汤和 zcode 的账号怎么了，为什么调用不了」）：
          // 续期失败的原因此前只 `console.error` 到日志，用户看到的仍是
          // **上游的原始错误** —— 例如 codearts 那条：
          // ```
          // APIG.0301 Incorrect IAM authentication information: Unauthorized
          // ```
          // ⚠️ 那句极具误导性：它说的是「IAM 鉴权不对」，让人以为**账号被封**，
          // 而真实原因是**这个凭据缺自动续期所需的材料**（见下）。
          //
          // ⇒ 把续期失败的原因**记下来**，附在最终错误里。
          refreshFailure = error instanceof Error ? error.message : String(error)
          console.error(`[refresh] ${providerId} 续期失败：`, refreshFailure)
        }
      }

      // 换号/罚号/状态码统一走决策表；provider.shouldRotate 只作 unknown 提示
      const { kind: providerKind } = classify(upstream.status, text)
      const providerHint = provider.shouldRotate?.(upstream.status, text)
      // ⚠️ **429 不能一律当账号级冷却**（实测缺陷，用户报「一会能用一会不能用」）。
      //
      // 上游 6004 说的是「usage exceeds frequency limit … alternatively, you can
      // switch to the other models」= **模型级**限流。而这条 provider 路径原先
      // 硬编码 `429 → soft`（账号级），于是**单个账号的供应商**
      //（如只有 1 个 global 账号的 workbuddy）在冷却期**完全不可用**。
      //
      // 复用与 buddy 路径相同的细分判据，避免两条路径口径分叉
      //（此前 buddy 路径已细分、这里没有 —— 同一个 bug 修了一半）。
      const refined = refineModelScoped(providerKind, text)
      // ⚠️ **文案解析不到时，退回标准的 `Retry-After` 头**。
      //
      // 上游文案格式**随时可能改**（`reset at … UTC+8` 是我们逆向出来的），
      // 而 `Retry-After` 是 HTTP 标准头 —— 两者都能给就用文案的（更精确），
      // 文案给不出时才用头。没有这一步就只剩「我们自己猜 6 小时」。
      //
      // ⚠️ `parseRetryAfterMs` 只放行**纯数字**秒数：`Date.parse('900')`
      // 会得到 1970 年，算出巨大负数被夹成 0 ⇒ 刚限流的账号马上被重选，
      // 形成无限空转（该函数自己的注释记录了这条踩坑）。
      const retryAfterMs = refined.resetAt === undefined
        ? parseRetryAfterMs(upstream.headers)
        : undefined
      const resolvedResetAt = refined.resetAt
        ?? (retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs)
      const decision = decideError({
        kind: providerKind,
        httpStatus: upstream.status,
        ...(providerHint === undefined ? {} : { providerRotateHint: providerHint }),
        ...(resolvedResetAt === undefined ? {} : { retryAfterMs: Math.max(0, resolvedResetAt - Date.now()) }),
      })
      const failureKind = providerKind === 'rate_limited' ? refined.dimension : decision.dimension
      if (!decision.punish) {
        lastError = {
          status: decision.clientStatus, kind: providerKind, decision,
          message: redactErrorText(text.slice(0, 300) || `http=${upstream.status}`),
        }
        if (!decision.rotate) break
        continue
      }
      await pool
        .applyFailure({
          uid: picked.uid,
          kind: failureKind,
          now: Date.now(),
          ...(model !== '' ? { model } : {}),
          // ⚠️ 带上上游给的重置时刻（文案里的 `reset at … UTC+8`，
          // 或标准 `Retry-After` 头）：模型级冷却据此对齐上游墙钟，
          // 而不是我们自己猜 6 小时。
          ...(resolvedResetAt !== undefined ? { resetAt: resolvedResetAt } : {}),
          reason: redactErrorText(`${providerId} http=${upstream.status}: ${text.slice(0, 160)}`),
        })
        .catch(() => {})
      // ⚠️ 同上：不原样透传上游状态码（避免把网关故障伪装成客户端的 400）
      lastError = {
        status: decision.clientStatus,
        kind: providerKind,
        decision,
        // ⚠️ **续期失败时要把原因一并说明** —— 否则用户只看到上游那句
        // 误导性的错误（如 codearts 的 `IAM authentication Unauthorized`），
        // 会以为账号被封，而真实原因是「凭据缺少续期材料，该重新登录」。
        // 两者该采取的行动完全不同：前者等，后者去重新登录。
        message: redactErrorText(refreshFailure !== ''
          ? `${text.slice(0, 200) || `http=${upstream.status}`}`
            + `（自动续期也失败了：${refreshFailure.slice(0, 200)}）`
          : text.slice(0, 300) || `http=${upstream.status}`),
      }
      if (!decision.rotate) break
      continue
    }

    if (upstream.body === null) {
      lastError = {
        status: 502, message: '上游返回空 body', kind: 'server',
        decision: decideError({ kind: 'server' }),
      }
      continue
    }

    return {
      response: await streamResponse(upstream.body, {
        ...makeStreamHooks({
          pool, ctx, env, subkey, uid: picked.uid, modelLabel: `${providerId}/${model}`,
          sessionKey: scopedSessionKey, startedAt: startedAt, tried,
          ...(sessionLeaseOwner === undefined ? {} : { sessionLeaseOwner }),
          stickyOwned,
        }),
        clientGone: () => request.signal.aborted,
      }, wantsStream ? undefined : { model }),
    }
  }

  if (stickyOwned && scopedSessionKey !== '') {
    for (const uid of tried) await pool.unbindSessionIf(scopedSessionKey, uid).catch(() => {})
  }
  await releaseStickyLease()
  // ⚠️ 同上：失败也要记用量（模型名带供应商前缀，与成功记录的口径一致）。
  recordFailedRequest(pool, ctx, `${providerId}/${model}`, tried, Date.now(), lastError?.kind)
  return {
    response: jsonError(
      lastError?.status ?? 503,
      lastError === undefined
        // ⚠️ 区分「真的没账号」与「有账号但全在冷却/熔断」。
        // 实测踩到：账号因连续失败进了熔断，报的却是「请先导入凭据」——
        // 用户会去重新导入一份好凭据，而真实原因是**等几分钟就好**。
        ? (await describeNoAccount(env, activeRealm, providerId))
        : `供应商「${provider.name}」请求失败：${lastError.message}`,
      lastError?.kind ?? 'provider_error',
      {
        ...(lastError?.decision?.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: lastError.decision.retryAfterMs }),
      },
    ),
    ...(lastError?.decision === undefined ? {} : { decision: lastError.decision }),
    ...(lastError?.kind === undefined ? {} : { errorKind: lastError.kind }),
  }
}

/**
 * 这次失败看起来是**鉴权类**问题吗（该续期）。
 *
 * ## ⚠️ 为什么必须抽成公共函数（实测踩到两次）
 *
 * 这个判据在网关里有**两个调用点**（`!upstream.ok` 分支与 `catch` 分支），
 * 因为 provider 的 `chat()` 有两种失败风格：有的返回非 2xx Response
 *（opencode），有的直接抛 `ProviderError`（其余 8 家）。
 *
 * 我第一版只放宽了 `catch` 分支，忘了 `!upstream.ok` 分支 ——
 * 于是 CodeArts（返回 Response 的那条路）仍然不续期，
 * 表现为「明明能续期却一直报 security token expired」。
 * 抽出来从根上避免两处再分叉。
 *
 * ## 判据要**宽**
 *
 * 各家的鉴权错误文案千差万别，且**状态码也各不相同**：
 * - WorkBuddy: `auth_error` / `upstream 401`
 * - Raccoon:   `code=200003` + `authorization_verify_error`
 * - Cline:     `http=401` + `Unauthorized`
 * - CodeArts:  **HTTP 400** + `APIG.0602` + `security token has expired`
 *
 * 宁可偶尔多试一次续期（续期失败会落回原错误），也不要漏掉真正的鉴权失败。
 */
/**
 * 生成「选不到号」的**准确**说明。
 *
 * ⚠️ 不能一律说「请先导入凭据」（实测踩到的误导）：
 * 账号可能只是**在冷却/熔断**里（`until` / `breakerUntil` / `degradeUntil`），
 * 等几分钟自己就好了。让用户去重新导入凭据是纯粹的浪费时间。
 */
export async function describeNoAccount(
  env: Env,
  realm: string,
  provider: string,
): Promise<string> {
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const accounts = (await pool.listAccounts(realm, Date.now())).filter(
    (a) => (a.provider ?? 'workbuddy') === provider,
  )
  if (accounts.length === 0) {
    return `供应商「${provider}」没有账号（请先在面板导入该供应商的凭据）`
  }
  const now = Date.now()
  const cooling = accounts.filter((a) => a.until > now || a.breakerUntil > now || a.degradeUntil > now)
  if (cooling.length > 0) {
    // 取最长的剩余时间（用户关心的是「还要等多久」）
    const waits = cooling.map((a) => Math.max(a.until, a.breakerUntil, a.degradeUntil) - now)
    const maxWait = Math.max(...waits)
    const mins = Math.max(1, Math.round(maxWait / 60_000))
    /*
     * 🔴 **必须说清是哪种冷却**（真实缺陷，2026-12-13）。
     *
     * 用户反馈：「中国的 MiniMax 模型一调用就限流，明明根本没用过」。
     *
     * 实情是账号被上游 402（`insufficient_balance_error`）判了**硬冷却到次日 04:00**，
     * 而原文案一律写「因连续失败触发退避」—— 用户看到的是「限流」，
     * 自然觉得「我没用过怎么就限流了」。
     *
     * 两种冷却的处置完全不同：
     * - 限流（`soft`/`model`）⇒ 等一会儿即可；
     * - 余额不足（`hard`）⇒ **等也没用**，要去充值或换号。
     *
     * ⇒ 按 `coolKind` 如实说明，并把 `reason`（含上游原文）附上，
     * 让用户一眼看出该做什么。
     */
    const kinds = new Set(cooling.map((a) => a.coolKind))
    const hardOnly = kinds.size === 1 && kinds.has('hard')
    const reason = cooling
      .map((a) => (a.reason ?? '').trim())
      .find((r) => r !== '') ?? ''
    const hint = hardOnly
      ? '上游判定「余额不足 / 额度耗尽」，冷却到次日 04:00，'
        + '**等待不会恢复**，需要充值或换账号'
      : '通常是上游限流或临时故障，等待即可恢复'
    return `供应商「${provider}」的 ${accounts.length} 个账号都在冷却中：${hint}，`
      + `最长约 ${mins} 分钟后自动恢复`
      + (reason === '' ? '' : `（最近一次原因：${reason.slice(0, 120)}）`)
  }
  const disabled = accounts.filter((a) => a.disabled)
  if (disabled.length === accounts.length) {
    return `供应商「${provider}」的账号都被手动禁用了（请在面板启用）`
  }
  return `供应商「${provider}」暂时没有可用账号（请稍后重试或查看面板状态）`
}

export function isAuthLikeFailure(status: number, detail: string): boolean {
  // 状态码：401/403 是标准鉴权失败；400 也可能（CodeArts 就是这样）
  if (status === 401 || status === 403) return true
  // ⚠️ 除了状态码，**内容**也要判（CodeArts 的 `APIG.0602` 走 HTTP 400）。
  //
  // ## 🔴 实测缺陷：`invalid.?token` 漏掉了 `invalid access token`
  //
  // 原判据是 `invalid.?token` —— `.?` 只允许**一个**字符，
  // 而 minimax 的真实报错是 `invalid access token`（中间隔了 `access`，6 个字符）
  // ⇒ **匹配失败** ⇒ 续期分支根本不进 ⇒ 表现为
  // 「这个号用几分钟就 401，然后永远是 401」。
  //
  // 修法：改用 `invalid[\W_]+(?:\w+[\W_]+){0,2}?token` —— 允许中间夹最多两个词
  //（覆盖 `invalid access token` / `invalid api key token` 这类），
  // 同时**不放宽到任意长度**（`invalid.*token` 会误伤
  // 「invalid model, but the token is fine」这类非鉴权错误）。
  //
  // ⚠️ 教训：用正则匹配**英文短语**时，`.` 与 `.?` 的跨度极易写窄，
  // 而症状是「续期静默不触发」（不是报错）。故这里同时给
  // 「状态码」与「关键字」两条独立通路，任一条命中即可。
  return /auth_error|unauthor|forbidden|invalid[\W_]+(?:\w+[\W_]+){0,2}?token|token[\W_]+(?:\w+[\W_]+){0,2}?expir|expired|200003|APIG\.0602|42400/i.test(
    detail,
  )
}

/**
 * 非流式响应：把上游 SSE 读完、聚合成一个 `chat.completion`。
 *
 * PR4：读体有界（总字节/总时长/空闲三重上限）、中途错误帧不伪装成功、
 * 终态与流式路径同一套 exactly-once 结算。
 */
async function nonStreamingResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  model: string,
  hooks: StreamHooks,
  limits: StreamLimits = {},
): Promise<Response> {
  const reader = upstreamBody.getReader()
  const decoder = new TextDecoder()
  const maxBytes = limits.maxBytes ?? NON_STREAMING_MAX_BYTES
  const maxTotalMs = limits.maxTotalMs ?? STREAM_MAX_TOTAL_MS
  const startedAt = Date.now()
  let raw = ''
  let totalBytes = 0
  let terminalSent = false
  const sendTerminal = (t: StreamTerminal): void => {
    if (terminalSent) return
    terminalSent = true
    hooks.onTerminal(t)
  }
  const fail = (message: string, status: number): Response => {
    const clean = redactErrorText(message)
    const decision = decisionForStreamError(clean)
    sendTerminal({ status: 'error', error: clean, decision })
    return jsonError(status, clean, 'upstream_error', {
      ...(decision.retryAfterMs === undefined ? {} : { retryAfterMs: decision.retryAfterMs }),
    })
  }

  try {
    for (;;) {
      if (Date.now() - startedAt > maxTotalMs) {
        throw new Error(`上游流总时长超过上限（${Math.round(maxTotalMs / 1000)} 秒），已终止`)
      }
      const { done, value } = await readWithIdleTimeout(reader, limits.idleMs)
      if (done) break
      if (value === undefined) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        try { await reader.cancel() } catch { /* 已取消 */ }
        return fail(`上游响应超过上限（${maxBytes} 字节），已终止`, 502)
      }
      raw += decoder.decode(value, { stream: true })
    }
    raw += decoder.decode()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (hooks.clientGone?.() === true) {
      sendTerminal({ status: 'cancelled' })
      return jsonError(499, '请求已被客户端取消（连接已断开）。', 'client_closed_request')
    }
    const timedOut = /timeout|timed out|abort|超时/i.test(detail)
    return fail(
      timedOut
        ? `读取上游响应超时（${model}）：上游长时间不返回数据。请稍后重试。`
        : `读取上游响应失败（${model}）：${detail}`,
      timedOut ? 504 : 502,
    )
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }

  const completion = aggregateSse(raw, { model, now: Date.now() })
  const usageRaw = completion.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
  const usage = usageRaw === undefined
    ? undefined
    : { input: usageRaw.prompt_tokens ?? 0, output: usageRaw.completion_tokens ?? 0 }

  // 中途错误帧（哪怕已有部分内容）不得伪装成成功
  const upstreamError = findUpstreamError(raw)
  if (upstreamError !== undefined) {
    const clean = redactErrorText(upstreamError)
    const decision = decisionForStreamError(clean)
    sendTerminal({
      status: 'error',
      ...(usage === undefined ? {} : { usage }),
      error: clean,
      decision,
    })
    return jsonError(decision.clientStatus, clean, 'upstream_error', {
      ...(decision.retryAfterMs === undefined ? {} : { retryAfterMs: decision.retryAfterMs }),
    })
  }

  const choice = completion.choices[0]
  const toolCalls = (choice?.message as { tool_calls?: unknown[] } | undefined)?.tool_calls
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0
  if (
    choice !== undefined
    && !hasToolCalls
    && choice.message.content === ''
    && (choice.message.reasoning_content ?? '') === ''
  ) {
    const snippet = redactErrorText(raw.trim().slice(0, 200))
    const message = '上游返回了空响应（既没有正文/思考内容，也没有可识别的错误帧）。'
      + '这通常意味着上游临时拒绝或该模型不可用，请稍后重试。'
      + (snippet === '' ? '' : `上游原文片段：${snippet}`)
    // 无法归因：记失败但不罚号
    sendTerminal({
      status: 'error',
      error: message,
      decision: { rotate: false, punish: false, dimension: 'soft', clientStatus: 502, acceptedUnknown: true },
    })
    return jsonError(502, message, 'upstream_error')
  }

  hooks.onFirstContent()
  sendTerminal({ status: 'success', ...(usage === undefined ? {} : { usage }) })
  return new Response(JSON.stringify(completion), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

// ─────────────────────── 聚合 provider（跨渠道临期优先） ───────────────────────

/**
 * 聚合总时限（PR5）：目录 + 余额探测 + 候选派发尝试的总预算。
 *
 * ⚠️ 它约束的是「开始生成之前」的全部等待与切换，不掐已开始的流：
 * 流式响应一旦返回就不再受它管（长生成由流空闲/总时长上限管）；
 * 非流式若已完整生成成功，即使超过总时限也直接返回、不重跑。
 */
export const AGGREGATE_TOTAL_DEADLINE_MS = 120_000
/** 目录阶段预算（并行限并发后 15s 足够；单家上限 8s）。 */
export const AGGREGATE_CATALOG_BUDGET_MS = 15_000
/** 余额探测阶段预算（单家上限 5s）。 */
export const AGGREGATE_BALANCE_BUDGET_MS = 10_000
/** 聚合探测并发上限（Workers 出站连接与上游风控的平衡）。 */
export const AGGREGATE_PROBE_CONCURRENCY = 3
/** 目录短 TTL 缓存（按 realm+provider+uid，不串账号）。 */
export const AGGREGATE_CATALOG_TTL_MS = 60_000
/** 余额短 TTL 缓存（临期排序不需要秒级新鲜，30s 内复用）。 */
export const AGGREGATE_BALANCE_TTL_MS = 30_000

interface AggregateCacheEntry<T> { expiresAt: number; value: T }
const aggregateCatalogCache = new Map<string, AggregateCacheEntry<import('../providers/types.js').ProviderModel[]>>()
const aggregateBalanceCache = new Map<string, AggregateCacheEntry<number>>()

/** 测试用：清聚合缓存（避免跨用例串扰）。 */
export function clearAggregateCachesForTest(): void {
  aggregateCatalogCache.clear()
  aggregateBalanceCache.clear()
}

/** 限并发 map（保持输入顺序输出）。 */
export async function runWithConcurrencyLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= items.length) return
      out[i] = await fn(items[i] as T, i)
    }
  })
  await Promise.all(workers)
  return out
}

/**
 * 聚合请求的派发。
 *
 * ## 它做什么
 *
 * 1. 拉一份**跨渠道目录**（各家 `listModels`），归成虚拟模型；
 * 2. 定位请求要的虚拟模型（`auto` = 不指定，在所有候选里挑）；
 * 3. 给每个候选渠道**探测积分到期时刻**（`provider.balance().earliestExpiry`）；
 * 4. **临期优先**排序，逐个试；
 * 5. 最终**复用 `handleProviderChat`** 真正发请求 —— 那样就白拿了既有的
 *    选号／冷却／熔断／续期／记账／会话粘性（见 `aggregate.ts` 文件头）。
 *
 * ## 🔴 回退边界（必须保守）
 *
 * 只有**还没开始输出内容就失败**（HTTP ≥ 400）时才换下一个候选。
 * 一旦开始流式输出就不再切换 —— 那会把半截回答换成另一个模型的回答。
 *
 * ## 缓存（PR5）
 *
 * 目录 60s / 余额 30s 短 TTL、按 realm+provider+uid 分键：同 isolate 内
 * 连续聚合请求不再串行重拉全部渠道；换账号/换 realm 不串缓存。
 * isolate 被回收只是缓存冷启动，不影响正确性。
 */
async function handleAggregateChat(input: {
  model: string
  wantsStream: boolean
  rawBody: unknown
  request: Request
  env: Env
  realm: string
  ctx?: ExecutionContext
  sessionKey: string
  /** 子密钥上下文（透传下来记账用；主密钥时为 `undefined`）。 */
  subkey?: SubkeyContext
}): Promise<GatewayResult> {
  const { model, rawBody, request, env, realm, ctx, sessionKey, subkey } = input
  const aggregateStartedAt = Date.now()
  const aggregateDeadlineAt = aggregateStartedAt + AGGREGATE_TOTAL_DEADLINE_MS
  const deadlineExceeded = (): boolean => Date.now() > aggregateDeadlineAt
  const deadlineResponse = (): GatewayResult => ({
    response: jsonError(
      504,
      `聚合路由超过总时限（${Math.round(AGGREGATE_TOTAL_DEADLINE_MS / 1000)} 秒），已停止切换渠道。请稍后重试。`,
      'aggregate_deadline_exceeded',
      { retryAfterMs: 5_000 },
    ),
    decision: { rotate: false, punish: false, dimension: 'soft', clientStatus: 504, acceptedUnknown: true },
    errorKind: 'aggregate_deadline_exceeded',
  })

  let virtuals: ReturnType<typeof buildVirtualModels>
  try {
    virtuals = await loadAggregateCatalog(
      env, realm, request.signal,
      Math.min(aggregateStartedAt + AGGREGATE_CATALOG_BUDGET_MS, aggregateDeadlineAt),
    )
  } catch (error) {
    if (request.signal.aborted) {
      return { response: jsonError(499, '请求已被客户端取消（连接已断开）', 'client_closed_request') }
    }
    throw error
  }
  if (virtuals.length === 0) {
    return {
      response: jsonError(
        503,
        '聚合目录为空：没有任何渠道提供了可聚合的模型。'
          + '请先在面板确认有账号（且它们的 `listModels` 可用）。',
        'no_available_account',
      ),
    }
  }

  // 定位候选：
  // - `auto` ⇒ 全部虚拟模型的候选并集（「在所有渠道的所有可用模型里挑」）；
  // - 具体规范键 ⇒ 该模型的候选；
  // - 找不到 ⇒ 明确报错并**列出可用的键**（否则用户只能猜拼写）。
  let candidates: AggregateCandidate[]
  if (model === AGGREGATE_AUTO || model === '') {
    const seen = new Set<string>()
    candidates = []
    for (const v of virtuals) {
      for (const c of v.candidates) {
        const id = `${c.provider}\u0000${c.realId}`
        if (seen.has(id)) continue
        seen.add(id)
        candidates.push(c)
      }
    }
  } else {
    const hit = virtuals.find((v) => v.key === model)
    if (hit === undefined) {
      // ⚠️ 列出可用键：聚合的键是**推导**出来的（用户看不到映射表），
      // 不给提示就等于让用户猜。截断到 20 条以免响应过大。
      const keys = virtuals.slice(0, 20).map((v) => v.key)
      return {
        response: jsonError(
          400,
          `聚合模型「${model}」未知。可用的规范名（前 20 个）：${keys.join('、')}`
            + `${virtuals.length > 20 ? ` …… 共 ${virtuals.length} 个` : ''}`
            + '。也可以用 `aggregate/auto` 让它自动挑。',
          'invalid_request_error',
        ),
      }
    }
    candidates = hit.candidates
  }

  if (candidates.length === 0) {
    return {
      response: jsonError(503, `聚合模型「${model}」没有任何候选渠道。`, 'no_available_account'),
    }
  }

  // ⚠️ **剔除用户停用的模型**（与 `/v1/models` 同一条纪律：停用 = 彻底关掉）。
  //
  // 实测缺陷：聚合目录曾列出 **526** 条而主目录只有 32 条 —— 差额全是用户
  // 自己在面板里停用的模型。若不在这里也过滤，聚合路径会**绕过停用设置**：
  // 用户在目录里看不到它，写个规范名却能调通 —— 「我关了它」变成一句空话。
  //
  // ⚠️ 若剔除后一个不剩，**如实报错**并说明原因，而不是回退到「不过滤」
  //（回退等于静默无视用户的设置）。
  const filtered = await filterDisabledCandidates(env, realm, candidates)
  if (filtered.length === 0) {
    return {
      response: jsonError(
        403,
        `聚合模型「${model}」的候选渠道都已被你在面板中停用。`
          + '如需使用，请在「供应商与账号」页重新启用对应模型。',
        'model_disabled',
      ),
    }
  }

  // ## 🔴 带图请求只发给**支持图片**的渠道
  //
  // 用户报「为什么自动 DeepSeek 模型不支持图像识别」。根因两层：
  //   ① 聚合目录此前不发 `supportsImage` ⇒ 客户端默认不支持（已修）；
  //   ② 即使发了，`codearts` 的 DeepSeek **确实不支持图片** ——
  //      若按「全部候选都支持」的保守口径，整个规范名仍是不支持。
  //
  // ⚠️ 把口径放松成「任一支持」是**错的**：聚合随机挑渠道，带图请求有概率
  // 落到不支持的那家并被上游拒绝 ⇒ **随机失败**比明确不支持更糟。
  //
  // ⇒ 正确做法在这里**按请求实际内容**过滤候选：
  //   带图 ⇒ 只留 `supportsImage` 的；纯文本 ⇒ 不过滤（全部都能处理）。
  //   这样目录能如实报「支持」（确实有渠道能处理），且不会随机失败。
  const hasImage = requestHasImage(rawBody)
  const routed = hasImage ? filtered.filter((c) => c.supportsImage === true) : filtered
  if (hasImage && routed.length === 0) {
    // ⚠️ 如实说清「为什么不给用」，而不是笼统报「没有候选」——
    // 用户的下一步动作不同（换模型 vs 重新登录）。
    return {
      response: jsonError(
        400,
        `聚合模型「${model}」的所有候选渠道都不支持图片输入。`
          + '请改用明确支持图片的渠道（如 `trae/` 或 `loomy/` 前缀的模型）。',
        'image_not_supported',
      ),
    }
  }

  // 探测到期时刻并做临期优先排序（带余额阶段预算与客户端取消）。
  let probes: Map<string, AggregateProbe>
  try {
    probes = await probeExpiries(
      env, realm, routed, request.signal,
      Math.min(Date.now() + AGGREGATE_BALANCE_BUDGET_MS, aggregateDeadlineAt),
      sessionKey,
    )
  } catch (error) {
    if (request.signal.aborted) {
      return { response: jsonError(499, '请求已被客户端取消（连接已断开）', 'client_closed_request') }
    }
    throw error
  }
  const ranked = rankCandidates(
    routed,
    (c) => probes.get(`${c.provider}\u0000${c.realId}`)?.expiry ?? EXPIRY_UNUSABLE,
  )

  if (ranked.length === 0) {
    // ⚠️ 如实区分「查不到额度」与「没有候选」—— 用户的下一步动作不同。
    return {
      response: jsonError(
        503,
        `聚合模型「${model}」的 ${candidates.length} 个候选渠道都查不到可用额度`
          + '（可能是凭据过期、或该家不支持查余额）。请到面板检查账号状态。',
        'no_available_account',
      ),
    }
  }

  // 逐个候选试。**只在「还没输出内容就失败」时换下一个**。
  let lastError: { status: number; message: string; decision?: ErrorDecision } | undefined
  const tried: string[] = []
  for (const c of ranked) {
    if (request.signal.aborted) {
      return { response: jsonError(499, '请求已被客户端取消（连接已断开）', 'client_closed_request') }
    }
    if (deadlineExceeded()) return deadlineResponse()
    // ⚠️ 把请求体里的 `model` 换成**该渠道的真实 id**再派发。
    // 不换会让上游收到规范键（它不认识）⇒ 404 / 落到默认模型。
    const body = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? { ...(rawBody as Record<string, unknown>), model: c.realId }
      : rawBody

    let result: GatewayResult
    try {
      result = await handleProviderChat({
        providerId: c.provider,
        model: c.realId,
        wantsStream: input.wantsStream,
        rawBody: body,
        request,
        env,
        realm,
        ...(ctx !== undefined ? { ctx } : {}),
        ...(subkey !== undefined ? { subkey } : {}),
        tried: [],
        sessionKey,
        // PR5：探测时选定的账号就是实际首选账号（探测/选号一致）
        ...((probes.get(`${c.provider}\u0000${c.realId}`)?.uid ?? '') === ''
          ? {}
          : { preferredUid: probes.get(`${c.provider}\u0000${c.realId}`)?.uid }),
      })
    } catch (error) {
      lastError = {
        status: 502,
        message: redactErrorText(`聚合候选「${c.provider}」异常：${error instanceof Error ? error.message : String(error)}`),
        decision: decideError({ kind: 'server' }),
      }
      tried.push(c.provider)
      continue
    }

    // ⚠️ **只在「还没吐内容」时才允许切换**。
    //
    // `handleProviderChat` 在「上游拒绝」时返回的是**错误响应**（非 2xx），
    // 此时流还没开始，可以安全换下一个；一旦是 2xx，流已经开始（或即将开始），
    // 再换就会把半截回答拼成乱码 —— 故**直接返回**。
    if (result.response.status < 400) return result

    // 错误响应：读出正文用于「所有候选都失败」时的说明（可安全读，非流式体）。
    let message = `http=${result.response.status}`
    try {
      message = (await readTextCapped(result.response.clone().body, UPSTREAM_ERROR_MAX_BYTES)).slice(0, 200)
    } catch {
      // 读不到就用状态码兜底（不静默）
    }
    lastError = {
      status: result.response.status,
      message: redactErrorText(message),
      ...(result.decision === undefined ? {} : { decision: result.decision }),
    }
    tried.push(c.provider)
    // 确定性错误（参数/上下文/审查/可能已受理超时）不换渠道，直接返回原响应。
    // acceptedUnknown=true 表示上游可能已受理并生成，换渠道重跑会重复计费。
    const rotate = result.decision === undefined
      ? (result.response.status !== 499 && result.response.status !== 400)
      : result.decision.rotate && !result.decision.acceptedUnknown
    if (!rotate) return result
    if (deadlineExceeded()) return deadlineResponse()
  }

  const detail = lastError === undefined ? '没有候选' : lastError.message
  return {
    response: jsonError(
      lastError?.status ?? 503,
      `聚合模型「${model}」的全部候选都失败了（已试：${tried.join('、')}）。最后一次：${detail}`,
      'provider_error',
      {
        ...(lastError?.decision?.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: lastError.decision.retryAfterMs }),
      },
    ),
    ...(lastError?.decision === undefined ? {} : { decision: lastError.decision }),
  }
}

/**
 * 拉一份跨渠道目录并归成虚拟模型（PR5：限并发并行 + 阶段预算 + 短 TTL 缓存）。
 *
 * ⚠️ 单家失败**只跳过它**（记日志），不让整个聚合不可用；
 * 客户端取消则原样抛出（不吞成「目录为空」）。
 */
async function loadAggregateCatalog(
  env: Env,
  realm: string,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<ReturnType<typeof buildVirtualModels>> {
  const providerList = providerIds().filter((providerId) => {
    if (providerId === AGGREGATE_PROVIDER_ID) return false
    const provider = findProvider(providerId)
    return provider !== undefined && provider.capabilities.listModels
  })
  const catalogs = await runWithConcurrencyLimit(
    providerList,
    AGGREGATE_PROBE_CONCURRENCY,
    async (providerId): Promise<ProviderCatalog | undefined> => {
      if (signal.aborted) throw new Error('请求已被客户端取消')
      if (Date.now() > deadlineAt) return undefined
      try {
        const models = await listModelsForProvider(env, realm, providerId, signal, deadlineAt)
        return models.length > 0 ? { provider: providerId, models } : undefined
      } catch (error) {
        if (signal.aborted) throw error
        console.warn(
          `[aggregate] 跳过 ${providerId} 的目录：`,
          error instanceof Error ? error.message : String(error),
        )
        return undefined
      }
    },
  )
  return buildVirtualModels(catalogs.filter((c): c is ProviderCatalog => c !== undefined))
}

/**
 * 取某家在**某 realm** 下一个可用账号的模型目录（带短 TTL 缓存）。
 *
 * 缓存键含 uid：换账号不串目录。用户关闭的家不读缓存、直接跳过。
 */
async function listModelsForProvider(
  env: Env,
  realm: string,
  providerId: string,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<import('../providers/types.js').ProviderModel[]> {
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const accounts = await pool.listAccounts(realm, Date.now())
  const usable = accounts.filter((a) => (a.provider ?? LEGACY_PROVIDER) === providerId && !a.disabled)
  if (usable.length === 0) return []

  const provider = findProvider(providerId)
  if (provider === undefined) return []
  if (await isProviderClosedByUser(env, providerId)) return []

  const account = usable[0] as (typeof usable)[number]
  const cacheKey = `${realm}\u0000${providerId}\u0000${account.uid}`
  const cached = aggregateCatalogCache.get(cacheKey)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value

  const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
  if (credential === undefined) return []

  const remaining = deadlineAt - Date.now()
  if (remaining <= 0) return []
  const bound = providerForCall(providerId, provider, () => bindBuddy(env))
  const models = await bound.listModels(
    credential,
    AbortSignal.any([signal, AbortSignal.timeout(Math.min(8_000, remaining))]),
  )
  aggregateCatalogCache.set(cacheKey, {
    expiresAt: Date.now() + AGGREGATE_CATALOG_TTL_MS,
    value: models,
  })
  return models
}

/**
 * 剔除被用户停用的候选（**停用 = 彻底关掉**）。
 *
 * 判据与 `/v1/models` 同源：`AccountPoolDO.getDisabledModels(provider)`。
 * 两个 realm 都查 —— 停用列表按 provider 存，但存在各自 realm 的分片里。
 *
 * ⚠️ 逐家查一次并缓存：`getDisabledModels` 是 DO RPC，按候选逐个查会
 * 产生大量无谓往返。
 */
async function filterDisabledCandidates(
  env: Env,
  realm: string,
  candidates: readonly AggregateCandidate[],
): Promise<AggregateCandidate[]> {
  const providers = [...new Set(candidates.map((c) => c.provider))]
  const off = new Map<string, Set<string>>()
  for (const providerId of providers) {
    const set = new Set<string>()
    for (const r of ['cn', 'global']) {
      try {
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r))
        for (const id of await pool.getDisabledModels(providerId)) set.add(id)
      } catch {
        // ⚠️ 读不到停用列表时**不静默放行** —— 那会让停用失效。
        // 保守做法：把该家整体视为「停用不可用」。这里选择**记日志并跳过
        // 该家的过滤**是危险的，故改为：读失败则保留候选但记警告。
        // 取舍理由：读失败更可能是瞬时 DO 故障，而「整体不可用」会让
        // 用户明明是好的账号突然全用不了 —— 那是更大的伤害。
        console.warn(`[aggregate] 读取 ${providerId} 的停用模型失败（按未停用处理）`)
      }
    }
    off.set(providerId, set)
  }
  return candidates.filter((c) => !(off.get(c.provider)?.has(c.realId) ?? false))
}

/** 聚合探测结果：到期时刻 + 探测时选定的账号（实际派发首选它）。 */
export interface AggregateProbe {
  expiry: number
  uid: string
}

/**
 * 为每个候选探测「积分最早作废时刻」（PR5：限并发 + 阶段预算 + 短 TTL 缓存）。
 *
 * - 每家只探一次，限并发并行；探测账号用 pool.pick 选（带粘性优先），
 *   实际派发把同一 uid 作为 preferredUid 传下去，探测/选号一致；
 * - 余额缓存按 realm+provider+uid 分键 30s；
 * - 探测失败/不支持查余额 ⇒ EXPIRY_UNUSABLE（保守剔除，口径不变）；
 * - 客户端取消原样抛出。
 */
async function probeExpiries(
  env: Env,
  realm: string,
  candidates: readonly AggregateCandidate[],
  signal: AbortSignal,
  deadlineAt: number,
  sessionKey: string,
): Promise<Map<string, AggregateProbe>> {
  const out = new Map<string, AggregateProbe>()
  const byProvider = new Map<string, AggregateCandidate[]>()
  for (const c of candidates) {
    const list = byProvider.get(c.provider) ?? []
    list.push(c)
    byProvider.set(c.provider, list)
  }

  await runWithConcurrencyLimit(
    [...byProvider.entries()],
    AGGREGATE_PROBE_CONCURRENCY,
    async ([providerId, group]): Promise<void> => {
      const setAll = (probe: AggregateProbe): void => {
        for (const c of group) out.set(`${c.provider}\u0000${c.realId}`, probe)
      }
      if (signal.aborted) throw new Error('请求已被客户端取消')
      const provider = findProvider(providerId)
      if (provider === undefined || provider.balance === undefined || Date.now() > deadlineAt) {
        setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
        return
      }
      try {
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
        const now = Date.now()
        const scoped = sessionKeyForProvider(sessionKey, providerId)
        const stickyUid = scoped === '' ? '' : (await pool.getSession(scoped, now)) ?? ''
        const first = group[0] as AggregateCandidate
        const picked = await pool.pick({
          realm,
          provider: providerId,
          model: first.realId,
          exclude: [],
          now,
          ...(stickyUid === '' ? {} : { preferred: stickyUid }),
        })
        if (picked === undefined) {
          setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
          return
        }
        const cacheKey = `${realm}\u0000${providerId}\u0000${picked.uid}`
        const cached = aggregateBalanceCache.get(cacheKey)
        if (cached !== undefined && cached.expiresAt > Date.now()) {
          setAll({ expiry: cached.value, uid: picked.uid })
          return
        }
        const credential = (await pool.getCredential(picked.uid)) as ProviderCredential | undefined
        if (credential === undefined) {
          setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
          return
        }
        const remaining = deadlineAt - Date.now()
        if (remaining <= 0) {
          setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
          return
        }
        const bound = providerForCall(providerId, provider, () => bindBuddy(env))
        const balanceFn = bound.balance
        if (balanceFn === undefined) {
          setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
          return
        }
        const balance = await balanceFn.call(
          bound,
          credential,
          AbortSignal.any([signal, AbortSignal.timeout(Math.min(5_000, remaining))]),
        )
        // PR6 credits 接线：真实余额写回积分快照，选号加权不再恒等权。
        await pool.noteCredits(picked.uid, balance.total, balance.expiring, balance.earliestExpiry, Date.now()).catch(() => {})
        const expiry = balance.earliestExpiry > 0 ? balance.earliestExpiry : EXPIRY_UNUSABLE
        if (expiry !== EXPIRY_UNUSABLE) {
          aggregateBalanceCache.set(cacheKey, {
            expiresAt: Date.now() + AGGREGATE_BALANCE_TTL_MS,
            value: expiry,
          })
        }
        setAll({ expiry, uid: picked.uid })
      } catch (error) {
        if (signal.aborted) throw error
        console.warn(
          `[aggregate] 探测 ${providerId} 的到期时刻失败：`,
          error instanceof Error ? error.message : String(error),
        )
        setAll({ expiry: EXPIRY_UNUSABLE, uid: '' })
      }
    },
  )
  return out
}
