/**
 * 华为云 CodeArts（码道 Agent）供应商适配器。
 *
 * ## 本供应商的特殊之处（与其它家不同，不要照抄到别家）
 *
 * 1. **认证是华为 `SDK-HMAC-SHA256` 请求签名**，不是 Bearer —— 凭据是
 *    AK / SK / security_token 三元组，其中 security_token 存在
 *    `ProviderCredential.accessToken`，AK/SK 落在 `extras`。
 * 2. **签名参与 canonical request 的头顺序必须字节精确** —— 差一个字符就
 *    401 `APIG.0301`（见 {@link signRequestHuawei} 的逐行说明）。
 * 3. **benefit（免费额度）模型必须带 `maas_type: benefit` 且该头参与签名**
 *    （`llm-adapter.ts:1147-1160`）。
 * 4. 有**每日签到**（`/v1/ops/delivery` → `/v1/ops/claim` → `/v1/ops/confirm`）。
 *
 * ## 登录：新版 IAM OAuth（授权码 + PKCE + DPoP，粘贴回调 URL）
 *
 * 参考实现里有**两套**登录流程，本文件两套都保留了：
 *
 * 1. ✅ **新版 portal OAuth**（`login.go:11-45,247-271`）——**当前入口**。
 *    授权页参数 `client_id=codearts-agent` / `port=<≥10000>` / PKCE S256；
 *    华为把浏览器 307 到 `http://127.0.0.1:<port>/oauth/callback`。
 *    Worker 收不到这个本机请求，但**地址栏里的 URL 是完整的**：
 *    面板让用户把带 `code=` 的最终 URL 粘回来，Worker 用
 *    `exchangeCodeArtsAuthorizationCode` 换 STS 凭据。
 *    详见 {@link startCodeArtsBrowserLogin} 与
 *    {@link exchangeCodeArtsAuthorizationCode}。
 * 2. ⚠️ **旧 ticket + `auth_callback_url`**（`login.ts:11-30`）——**历史协议**，
 *    已不再作为登录入口。它依赖华为接受非 localhost 的回调，实测会死循环；
 *    相关原语（`buildCodeArtsLoginUrl` / `pollCodeArtsTicket`）保留只为
 *    兼容与测试，**不要**把它接回面板。
 *
 * 新版流程换到的凭据仍带 `refresh_token` / `code_verifier` / DPoP 私钥，
 * 因此**可以自动续期**；`refresh()` 直接复用同一套 STS OAuth2 协议。
 *
 * 另：非 localhost 不可用的结论仍适用于**另外几家**（lobsterai / trae），
 * 它们的回调参数由上游**自己**拼成本机地址，没有通用的 callback 参数可用。
 *
 * ## 模型目录为什么是「实时拉取 + 静态兜底」而不是纯静态表
 *
 * 源实现的 `models.ts` **第 1 行就是 `import ... from 'node:fs'`** —— 它把模型
 * 列表与 benefit 集合缓存到 `~/.cache/deveco/*.json`。Workers 既没有
 * `node:fs`（本文件零 `node:` 导入），也没有跨请求的持久磁盘。
 *
 * 故这里的诚实做法是：
 * - **实时拉取**两个签名 GET 端点（`opengw gateway/config` 与
 *   `snap-access/v1/model/builtin`，移植自 `models.ts:159-227`）；
 * - 失败时回落**静态兜底表**（`llm-adapter.ts:47-53` 的 `DEFAULT_MODELS`）；
 * - 缓存只放 **isolate 内存**（同一 isolate 内复用，冷启动重新拉取），
 *   **不做磁盘缓存** —— 那在 Workers 上不存在。
 */

import {
  ProviderError,
  type ChatRequest,
  type CheckinResult,
  type Provider,
  type ProviderBalance,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'
import { credentialFetch, guardedFetcher } from './outbound.js'

// ── 端点常量 ──

/**
 * 推理端点基址。
 *
 * 出处：`llm-adapter.ts:22` 的 `CHAT_API_BASE`，实际请求见
 * `llm-adapter.ts:1114`（`` `${CHAT_API_BASE}/chat/completions` ``）。
 */
export const CODEARTS_CHAT_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2'

/** snap-access 网关基址（积分 / 模型目录同一 host）。 */
export const CODEARTS_SNAP_ENGINE_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com'

/** 账户/套餐端点（`codearts-credits.ts:82`）。 */
export const CODEARTS_PACKAGE_INFO_PATH = '/snap-manager/v1/statistics/plugin'
/** 活动列表端点（`codearts-credits.ts:84`）。 */
export const CODEARTS_OPS_DELIVERY_PATH = '/v1/ops/delivery'
/** 领取端点（`codearts-credits.ts:86`）。 */
export const CODEARTS_OPS_CLAIM_PATH = '/v1/ops/claim'
/** 领取确认端点（`codearts-credits.ts:88`）。 */
export const CODEARTS_OPS_CONFIRM_PATH = '/v1/ops/confirm'
/** 渠道标识（`codearts-credits.ts:91`）。 */
export const CODEARTS_OPS_CHANNEL = 'IDE'

/**
 * benefit（免费额度）模型目录端点（`models.ts:9`）。
 * 响应路径 `result.models[]`。
 */
export const CODEARTS_GATEWAY_CONFIG_URL = 'https://opengw.developer.huaweicloud.com/api/v1/gateway/config'

/**
 * 常规模型目录端点（`models.ts:17`）。
 * 响应路径 `builtinModels[]`。
 */
export const CODEARTS_BUILTIN_MODELS_URL = `${CODEARTS_SNAP_ENGINE_BASE}/v1/model/builtin`

/**
 * 活动列表中「每日签到」的 `type` 取值（`codearts-credits.ts:100`）。
 * 其余三类（邀请 / 新人 / 学生认证）**不属于**每日签到，不能混领。
 */
export const CODEARTS_DAILY_LOGIN_TYPE = 'USER_LOGIN'

/**
 * 已领取状态的取值集合（`codearts-credits.ts:108` 的 `CLAIMED_STATUSES`）。
 *
 * 用于把「今天已领」与「活动未开始 / 无资格」区分开 —— 两者对用户的
 * 含义完全不同，笼统报「不可领取」会让用户以为出了问题。
 */
const CLAIMED_STATUSES: readonly string[] = ['CLAIMED', 'CONFIRMED', 'CONSUMED']

/** 控制面请求超时（毫秒）。与源实现 `codearts-credits.ts:111` 的 30s 同口径。 */
const REQUEST_TIMEOUT_MS = 30_000

// ── 续期（华为 STS OAuth2 + DPoP） ──

/**
 * 华为 STS token 端点（`src/oauth.ts:10` 的 `STS_TOKEN_ENDPOINT`）。
 *
 * ⚠️ 这是**唯一**的续期入口，与推理/积分那套签名端点完全不同源：
 * 它认 OAuth2 表单 + DPoP proof，而不是 `SDK-HMAC-SHA256`。
 */
export const CODEARTS_STS_TOKEN_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'

/** OAuth client_id（即其 URI scheme，`src/oauth.ts:8` 的 `CLIENT_ID`）。 */
const CODEARTS_OAUTH_CLIENT_ID = 'codearts-agent'

/** 续期请求超时（`src/oauth.ts:12` 的 `TOKEN_TIMEOUT_MS = 60_000`）。 */
const TOKEN_TIMEOUT_MS = 60_000

/** 凭据 extras 里承载 PKCE / DPoP 材料的键名（续期必需，见下方 parseCredential）。 */
const EXTRA_CODE_VERIFIER = 'codeVerifier'
const EXTRA_DPOP_JWK = 'dpopPrivateKeyJwk'

/** ES256 私钥 JWK（P-256；`d` 是私钥材料）。 */
interface DpopPrivateJwk extends Record<string, unknown> {
  kty: string
  crv: string
  x: string
  y: string
  d: string
}

/**
 * snap-access 端点的**签名后追加**头（不参与 canonical request）。
 *
 * ⚠️ 实测结论（`codearts-credits.ts:113-128`）：一旦 `Agent-Type` 进入
 * SignedHeaders，服务端回
 * `401 {"error_code":"APIG.0301","error_msg":"...verify ak sk signature fail"}`；
 * 同一个头在**签名之后**追加则请求成功。
 *
 * 故这两个头**不能**作为 `signRequestHuawei` 的 `extraHeaders` 传入。
 */
const SNAP_UNSIGNED_HEADERS: Readonly<Record<string, string>> = {
  'Agent-Type': 'PromptCenter',
  'X-Language': 'zh-cn',
}

// ── 静态兜底表（来自源实现，不臆造） ──

/**
 * 远端目录不可用时的兜底模型表。
 *
 * 出处：`llm-adapter.ts:47-53` 的 `DEFAULT_MODELS`，**顺序照抄**。
 */
const FALLBACK_MODELS: readonly string[] = [
  'GLM-5.2', 'GLM-5.1', 'GLM-5',
  'glm-5.3-flash',
  'openpangu-2.0-flash', 'openpangu-2.0-pro',
  'deepseek-v4-flash', 'deepseek-v4-pro',
  /*
   * 🔴 上游把「旧版」与「带日期的新版」作为**两个独立条目**下发，
   * 且**可用性不一致**（2026-12-13 真机逐 id 实测，3 个账号完全一致）：
   *
   * | id | 结果 |
   * |---|---|
   * | `deepseek-v4.1-flash` | `TM.000010051` 无权调用 |
   * | `deepseek-v4.1-flash-1017` | **成功（真实 delta 流）** |
   * | `glm-5.3-flash` | **成功** |
   * | `glm-5.3-flash-1017` | `TM.000010051` |
   *
   * ⇒ **不能统一裁后缀、也不能统一补后缀** —— 两者必须都列出来，
   * 由上游裁决哪一条对当前账号可用。
   *
   * 兜底表里补上实测可用的那条，保证远端目录取不到时（网关常回
   * `4000 invalid channel`）用户仍能看到并使用它。
   */
  'deepseek-v4.1-flash-1017',
]

/**
 * 已知上下文窗口（`llm-adapter.ts:64-70` 的 `CONTEXT_WINDOWS`）。
 *
 * ⚠️ 表里没有的模型给 0（未知），**不编造数值** —— 编造会让客户端算出错误的
 * 上下文预算并提前/过晚触发压缩。
 */
const CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
  ['GLM-5.2', 202_752],
  ['glm-5.3-flash', 1_048_576],
  ['deepseek-v4-flash', 1_048_576],
  ['deepseek-v4-pro', 1_048_576],
  ['deepseek-v4.1-flash', 1_000_000],
])

/**
 * 运行期「补上 `maas_type: benefit` 后**真的成功过**」的模型集合。
 *
 * ## 🔴 为什么原来的兜底表被删了（真实缺陷，2026-12-13）
 *
 * 原先这里有一张 `['glm-5.3-flash','deepseek-v4.1-flash']` 的猜测表。
 * 真机实测（同账号、只换这一个头）证明它**猜错了第一个**：
 *
 * | 模型 | 不带该头 | 带该头 |
 * |---|---|---|
 * | `glm-5.3-flash` | **200 + 真实 SSE** | `InferHub.APIG.0101.404` |
 *
 * ⇒ 带头反而把它打坏了。
 *
 * 参考实现的原则是「只把**补头后真的成功了**的模型记入」（`llm-adapter.ts:361-363`），
 * 绝不在失败时记 —— 否则会把「上游根本没有这个模型」学成 benefit，永久错判。
 *
 * ⚠️ 这是模块级 `Set`：Workers 跨 isolate 不共享，故每个 isolate 会重新学习一次。
 * 代价是多一次请求，但不会错。
 */
const codeArtsBenefitLearned = new Set<string>()

// ── 签名（华为 SDK-HMAC-SHA256） ──

/** 字节数组 → 小写 hex。 */
function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** `SHA-256` 摘要的 hex（Workers 原生支持 `crypto.subtle.digest`）。 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  // `.slice()` 复制一份：避免把调用方的视图（可能是大 Buffer 的子视图）整体
  // 传给 digest，那会把 buffer 尾部无关字节一起算进去。
  const hash = await crypto.subtle.digest('SHA-256', data.slice().buffer as ArrayBuffer)
  return toHex(new Uint8Array(hash))
}

/** `HMAC-SHA256` 的 hex（Workers 原生支持 `crypto.subtle.sign`）。 */
export async function hmacSha256Hex(key: Uint8Array, data: Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key.slice().buffer as ArrayBuffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, data.slice().buffer as ArrayBuffer)
  return toHex(new Uint8Array(sig))
}

/**
 * 拼装 canonical request。
 *
 * 格式（`sign.ts:13-25`，逐字节照抄）：六段以 `\n` 连接 ——
 *
 * ```
 * ${method}
 * ${uri}
 * ${query}
 * ${header1:value1}\n${header2:value2}      ← 已按头名**字典序**排列
 *                                          ← 空行（header 段与 SignedHeaders 之间）
 * ${signedHeaders 以 ';' 连接}
 * ${payloadHash}
 * ```
 *
 * ⚠️ 头段与 SignedHeaders 之间是**一个空行**（`['a','b','c','d','','e','f']`），
 * 少写或多写都会导致服务端验签失败。
 */
export function buildCanonicalRequest(
  method: string,
  uri: string,
  query: string,
  headers: Map<string, string>,
  payloadHash: string,
): string {
  const signedHeaders: string[] = []
  headers.forEach((_, k) => signedHeaders.push(k))
  signedHeaders.sort()
  const headerLines = signedHeaders.map((k) => `${k}:${headers.get(k) ?? ''}`)
  return [method, uri, query, headerLines.join('\n'), '', signedHeaders.join(';'), payloadHash].join('\n')
}

/**
 * 用华为 `SDK-HMAC-SHA256` 签名一个请求，返回**需要合并到请求里的全部头**。
 *
 * 移植自 `sign.ts:28-68`，**逐行对齐**（包括两个反直觉但实测必须的点）：
 *
 * 1. `uri` 若不以 `/` 结尾会**补一个 `/`**（`sign.ts:38-39`）。于是
 *    `/api/v2/chat/completions` 在签名里是 `/api/v2/chat/completions/`。
 *    这看起来像 bug，但它是服务端验签时用的同一规则 —— 改成「正确」的写法
 *    会让**每一个**请求 401。不要「顺手修好它」。
 * 2. `dateStamp` 是 ISO 串去掉 `-` 与 `:`（`20261003T120000Z`），不是 Unix 时间戳。
 *
 * @param extraHeaders 需要**参与签名**的额外头（如 benefit 模型的
 *   `maas_type: benefit`）。它们会进 canonical request 与 SignedHeaders，
 *   因此**必须原样随请求发送**，否则服务端验签失败（`llm-adapter.ts:1158-1160`）。
 * @returns 头映射（含 `host`）。调用方**必须跳过 `host`** —— 那是 fetch 自己
 *   按连接目标生成的，手工设置会被运行时忽略/拒绝。
 */
export async function signRequestHuawei(
  ak: string,
  sk: string,
  securityToken: string,
  method: string,
  urlStr: string,
  body: Uint8Array,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<Map<string, string>> {
  const url = new URL(urlStr)
  let uri = url.pathname
  if (!uri.endsWith('/')) uri += '/'
  const query = url.search.slice(1)
  const dateStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const payloadHash = await sha256Hex(body)

  const headers = new Map<string, string>()
  headers.set('host', url.host)
  headers.set('x-sdk-date', dateStamp)
  headers.set('x-sdk-content-sha256', payloadHash)
  headers.set('x-security-token', securityToken)
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value)
  }
  // GET 不带请求体，因此无 content-type（与源实现一致）。
  if (method.toUpperCase() !== 'GET') headers.set('content-type', 'application/json')

  const signedHeaders: string[] = []
  headers.forEach((_, k) => signedHeaders.push(k))
  signedHeaders.sort()

  const canonicalRequest = buildCanonicalRequest(method, uri, query, headers, payloadHash)
  const canonicalHash = await sha256Hex(new TextEncoder().encode(canonicalRequest))
  const stringToSign = `SDK-HMAC-SHA256\n${dateStamp}\n${canonicalHash}`
  const signature = await hmacSha256Hex(new TextEncoder().encode(sk), new TextEncoder().encode(stringToSign))
  headers.set(
    'Authorization',
    `SDK-HMAC-SHA256 Access=${ak},SignedHeaders=${signedHeaders.join(';')},Signature=${signature}`,
  )
  return headers
}

/** 把签名结果装进 `Headers`（跳过 `host`）。 */
function signedHeadersToHeaders(signed: Map<string, string>): Headers {
  const headers = new Headers()
  signed.forEach((value, key) => {
    // `host` 由运行时按实际连接目标生成，手工设置会被 fetch 拒绝/忽略。
    if (key !== 'host') headers.set(key, value)
  })
  return headers
}

// ── JSON 安全读取 ──

/** 从 JSON 安全读取字符串（兼容服务端把标识符下发成数字）。 */
function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** 从 JSON 安全读取数字（兼容字符串形态的数字；取不到返回 0）。 */
function readNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/** 从 JSON 安全读取布尔（兼容 `true` / `'true'`）。 */
function readBool(source: Record<string, unknown>, key: string): boolean {
  const value = source[key]
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true'
  return false
}

/** 取出一个非数组的对象值；不是对象时返回空对象。 */
function readRecord(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = source[key]
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

// ── benefit 判定与模型目录缓存 ──

/**
 * 远端下发的 benefit 模型 id 集合（isolate 内存缓存）。
 *
 * ⚠️ 与源实现（写 `~/.cache/deveco/codearts_benefit_models.json`）的差异：
 * Workers 无持久磁盘，故只缓存到 isolate 内存。冷启动后第一次 `listModels`
 * 会重新拉取；在拉取完成前，benefit 判定回落到静态兜底集合 —— 兜底集合里的
 * 两个模型（`glm-5.3-flash` / `deepseek-v4.1-flash`）正是最常用的免费模型，
 * 故这个窗口期不会影响主要用法。
 */
const remoteBenefitIdsByUid = new Map<string, string[]>()

/** 模型目录的 isolate 内存缓存。 */
const cachedModelsByUid = new Map<string, { models: ProviderModel[]; at: number }>()
/** 目录缓存有效期（2 小时；仅远端成功结果入缓存，兜底不缓存，PR6）。 */
const MODEL_CACHE_TTL_MS = 2 * 3_600_000

/**
 * 判断某模型是否为 benefit（免费额度）模型 —— 决定 chat 请求是否带
 * `maas_type: benefit`。
 *
 * ## 🔴 默认**不带**（真实缺陷，2026-12-13 真机实测）
 *
 * 用户反馈「codearts 不可能是账号问题，我在参考项目上都能用」—— 他是对的。
 *
 * 我对上游逐项实测（同账号、只换这一个头）：
 *
 * | 模型 | **不带** `maas_type` | **带** `maas_type: benefit` |
 * |---|---|---|
 * | `glm-5.3-flash` | **HTTP 200 + 真实 SSE 流**（首帧就有 `reasoning_content`） | `InferHub.APIG.0101.404`（API 未发布） |
 * | `deepseek-v4.1-flash` | `TM.000010051` 无权限 | `TM.000010051` 无权限 |
 *
 * ⇒ `glm-5.3-flash` **本人可用**，是我们**主动加头把它打坏**的。
 *
 * 更糟的是这个错误是 **HTTP 200 + 流内错误帧**，而我们的「去头重试」只处理
 * 非 2xx ⇒ **永远不会触发**，用户只能看到那句误导性的「API 未发布」。
 *
 * ## 为什么删掉兜底表
 *
 * 原实现把 `['glm-5.3-flash','deepseek-v4.1-flash']` 当受益模型兜底 ——
 * 那是对上游属性的**猜测**，而实测证明第一个猜错了。
 *
 * 参考实现的原则是「唯一权威来源是 gateway/config 的模型清单 ∪ 已学习集合」，
 * 且**只把『补头后真的成功过』的模型记入学习集合**
 *（`llm-adapter.ts:361-363`：不会把「上游根本不存在这个模型」记成 benefit）。
 *
 * ⇒ 现在的判据只有两个**正面证据**：
 * 1. 远端目录明确标记（`remoteBenefitIds`）；
 * 2. 运行期「补头后成功」学习到的（见 `markCodeArtsBenefitLearned`）。
 *
 * 没有证据就**不带头** —— 宁可少一个头，也不要打坏一个本来能用的模型。
 */
export function isCodeArtsBenefitModel(model: string, uid = ''): boolean {
  const remote = remoteBenefitIdsByUid.get(uid)
  if (remote !== undefined && remote.includes(model)) return true
  return codeArtsBenefitLearned.has(model)
}

/**
 * 运行期学习：某模型**补上 benefit 头后成功过**。
 *
 * ⚠️ 只在收到成功响应后调用（见 `chat()`），绝不在失败时调用 ——
 * 否则会把「上游根本没有这个模型」学成 benefit，造成永久性错判。
 */
export function markCodeArtsBenefitLearned(model: string): void {
  if (codeArtsBenefitLearned.size >= 64) return
  codeArtsBenefitLearned.add(model)
}

/** 本进程内已学到的受益模型（诊断用）。 */
export function codeArtsBenefitLearnedModels(): string[] {
  return [...codeArtsBenefitLearned]
}

/** 去掉模型 id 末尾的日期版本后缀（`models.ts:77-85` 的 `normalizeModelId`）。 */
export function normalizeModelId(id: string): string {
  if (id.length > 5) {
    const suffix = id.slice(-5)
    if (suffix.startsWith('-') && /^\d{4}$/.test(suffix.slice(1))) {
      return id.slice(0, -5)
    }
  }
  return id
}

/**
 * 解析模型条目。
 *
 * ⚠️ 过滤视觉（VL）模型：id 含 `-VL-` 或以 `-VL` 结尾的条目上下文小、
 * 不支持工具调用，不适合当 agent 主模型（源实现同样剔除）。
 *
 * ## 🔴 **对外 id 必须是原始 `model_id`，不裁版本后缀**（真实缺陷，2026-12-13）
 *
 * 用户反馈「我现在用的就是 codearts 的 DeepSeek，你跟我说用不了」—— 他是对的。
 *
 * 我对上游逐账号逐 id 实测（同账号、只换 model）：
 *
 * | model_id | 3 个账号的结果 |
 * |---|---|
 * | `deepseek-v4.1-flash` | **全部 `TM.000010051`**（无权调用） |
 * | `deepseek-v4.1-flash-1017` | **全部成功**（真实 `delta` 流） |
 *
 * 根因就在这里：上游把「旧版」与「带日期的新版」作为**两个独立条目**同时下发，
 * 而原实现用 `normalizeModelId(rawId)` 的产物**既当对外 id、又当 `seen` 去重键**
 * ⇒ 带 `-1017` 的那条被**静默吞掉** ⇒ 我们只暴露了那个上游不认的裸 id。
 *
 * 参考实现 2026-10-27 修过**完全相同**的缺陷，原文：
 * > 修前这里用 `normalizeModelId(rawId)` 的产物做 id 与去重键 ⇒ 带版本号的那条
 * > 被静默吞掉 ⇒ 用户报障「IDE 里已更新到 1017，我们的列表没更新」。
 *
 * ⇒ 现在 `id` 与 `seen` 的键都用原始 `rawId`；`normalizeModelId` 只保留两处
 * 内部用途（benefit 判定、展示名缺失时的兜底）。
 */
function parseModelEntry(
  entry: Record<string, unknown>,
  seen: Set<string>,
): { id: string; name: string, priceFactor: number | undefined } | undefined {
  const rawId = readString(entry, 'model_id')
  if (rawId.length === 0) return undefined
  // ⚠️ 原始 id（不裁后缀）；去重键也用它，否则并存的版本会被合并掉
  const id = rawId
  if (id.includes('-VL-') || id.endsWith('-VL')) return undefined
  if (seen.has(id)) return undefined
  seen.add(id)
  const rawName = readString(entry, 'model_name')
  // ⚠️ 展示名也**不裁**：`DeepSeek-V4.1-Flash-1017` 里的 1017 正是版本信息
  const name = rawName.length > 0 ? rawName : normalizeModelId(id)
  return { id, name, priceFactor: creditRateOf(entry['credit']) }
}

/**
 * 解析上游的**消耗系数**（官方叫「消耗系数」，界面显示成 `1.50x`）。
 *
 * ## 🔴 为什么必须有（用户报「codearts 的计费全都是免费，不太对吧」）
 *
 * 上游模型目录里每个条目带 `credit`（一个价格档或档列表），其中的
 * `ratio_display` 就是真实倍率（如 `"1.50x"`）。我们此前**完全没解析它**，
 * 于是这些模型的 `priceFactor` 恒为 `undefined`。
 *
 * 而 `isFree` 又被算成「是否属于赠送额度模型」—— 这两件事**不是一回事**：
 *
 * | 概念 | 含义 |
 * |---|---|
 * | `isFree` | 不消耗任何额度 |
 * | benefit 模型 | **消耗赠送额度**（额度用完就没了）⇒ **不是免费** |
 *
 * ⚠️ 把 benefit 当免费会让用户以为可以无限调用，实际在烧赠送额度。
 * 面板优先显示 `isFree`，于是整列变成「免费」—— 正是用户看到的现象。
 *
 * @returns 倍率（`> 0` 的有限数）；上游没给时 `undefined`（= 未知，**不是免费**）
 */
function creditRateOf(credit: unknown): number | undefined {
  const tier = (Array.isArray(credit) ? credit[0] : credit)
  if (typeof tier !== 'object' || tier === null) return undefined
  const record = tier as Record<string, unknown>
  const raw = record['ratio_display'] ?? record['ratioDisplay']
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const n = Number.parseFloat(String(raw))
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/** 沿路径取数组（解析失败返回 undefined）。 */
function extractArray(payload: unknown, path: readonly string[]): unknown[] | undefined {
  let value: unknown = payload
  for (const key of path) {
    if (typeof value !== 'object' || value === null) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return Array.isArray(value) ? value : undefined
}

/** 一次签名 GET；非 2xx / 网络失败返回 undefined（调用方回落到兜底）。 */
async function signedGet(
  url: string,
  credential: ProviderCredential,
  signal: AbortSignal,
  unsignedHeaders?: Readonly<Record<string, string>>,
  throwOnAuth = false,
): Promise<unknown | undefined> {
  const signed = await signRequestHuawei(
    credential.extras.ak ?? '',
    credential.extras.sk ?? '',
    credential.accessToken,
    'GET',
    url,
    new Uint8Array(),
  )
  const headers = signedHeadersToHeaders(signed)
  if (unsignedHeaders !== undefined) {
    for (const [key, value] of Object.entries(unsignedHeaders)) headers.set(key, value)
  }
  try {
    const res = await credentialFetch(url, { method: 'GET', headers, signal })
    if (!res.ok) {
      // PR6：目录路径的 401/403 如实暴露，不被兜底表掩盖。
      if (throwOnAuth && (res.status === 401 || res.status === 403)) {
        throw new ProviderError({
          provider: 'codearts',
          httpStatus: res.status,
          message: `CodeArts 凭据已失效（HTTP ${res.status}），请重新登录。`,
          retryable: true,
        })
      }
      return undefined
    }
    return (await res.json()) as unknown
  } catch (error) {
    if (error instanceof ProviderError) throw error
    return undefined
  }
}

// ── 凭据解析 ──

/**
 * 解析 CodeArts 凭据。
 *
 * ## 字段落点（**这是本供应商最容易搞错的地方**）
 *
 * | 华为凭据字段 | 本项目字段 | 说明 |
 * |---|---|---|
 * | `security_token` / `securityToken` / `access` | `accessToken` | 签名头 `x-security-token` 的值 |
 * | `access_key_id` / `accessKeyId` | `extras.ak` | 签名 `Access=` 的值 |
 * | `secret_access_key` / `secretAccessKey` | `extras.sk` | HMAC 的密钥 |
 *
 * ⚠️ `ProviderCredential.accessToken` 装的是 **security_token**（不是 AK）——
 * 这是刻意的：网关/账号池把 `accessToken` 当作「可续期的主令牌」，而
 * CodeArts 的续期轮换的正是 security_token（AK/SK 长期不变）。
 *
 * ## 宽容度
 *
 * 认三种真实形态：
 * 1. **本项目扁平形**：`{ access_token | security_token, ak, sk, uid?, nickname? }`；
 * 2. **华为 IAM `credential` 形**（`types.ts:5-13`）：
 *    `{ credential: { access, secret, securitytoken } }`；
 * 3. **华为 IAM `result` 形**（`types.ts:14-20`）：
 *    `{ result: { accessKeyId, secretAccessKey, securityToken } }`。
 *
 * 也认 snake_case 与 camelCase 两种拼写，并自动在嵌套层里找。
 *
 * ⚠️ **三元组缺任何一个都抛错**。绝不把 token 兜底成 `''` ——
 * 那会产出「永远 401」的凭据，是最难排查的失败形态（`types.ts:148-151`）。
 *
 * 导出它只为一件事：浏览器登录流程必须把拿到的凭据材料**回灌到这里**
 * （见 {@link codeArtsTicketCredentialToProvider}），从而保证「登录进来的凭据」
 * 与「粘贴导入的凭据」是**同一套解析规则**、落盘形状完全一致。
 */
export function parseCredential(input: unknown): ProviderCredential {
  const root = unwrapCredentialRoot(input)

  // ⚠️ CodeArts CLI 的 auth.json 是**另一套凭据族**，且其令牌被 Windows DPAPI
  // 加密（Worker 无法解密）。必须在「缺 security_token」之前拦下，否则用户只会
  // 看到一句「缺 security_token」，猜不到真正原因是「拿错了文件」。
  if (isCodeArtsCliAuthFile(root)) {
    throw new ProviderError({
      provider: 'codearts',
      message:
        '这是 CodeArts CLI 的登录态文件（auth.json 的 `inferhub-provider`）：'
        + '`access` / `refresh` 是 Windows DPAPI 加密块，只有创建它的同一台 Windows 用户/机器能解密；'
        + 'Cloudflare Worker 无法解密，直接发给华为网关也只会得到 `401 APIG.0301 decrypt token fail`。'
        + ' 本服务需要华为 STS 三元组 `access_key_id` / `secret_access_key` / `security_token`。'
        + ' 请在 Windows 上运行 CodeArts2API 的 `-export-session`（或从 CodeArts 桌面端导出会话 JSON），'
        + '再把导出的 session JSON 粘贴到本服务的「粘贴凭据导入」。',
    })
  }

  // ── security_token（必填） ──
  const securityToken = pickString(root, [
    'security_token', 'securityToken', 'securitytoken', 'access_token', 'accessToken', 'access', 'token',
  ])
  if (securityToken === '') {
    throw new ProviderError({
      provider: 'codearts',
      message:
        'CodeArts 凭据缺少 security_token（华为签名必需）。'
        + '请从码道 IDE / 桌面端导出凭据，或从 IAM 临时凭证里复制 `security_token`（也写作 `credential.securitytoken`）。',
    })
  }

  // ── AK / SK（必填） ──
  const ak = pickString(root, ['ak', 'access_key_id', 'accessKeyId', 'accessKey', 'AccessKeyId'])
  // `secret` 是华为 IAM `credential` 对象里的字段名（`types.ts:8`），
  // 排在最后 —— 它最泛化，只在前面几个具体名字都拿不到时才用。
  const sk = pickString(root, ['sk', 'secret_access_key', 'secretAccessKey', 'secretKey', 'SecretAccessKey', 'secret'])

  const missing: string[] = []
  if (ak === '') missing.push('AK（access_key_id）')
  if (sk === '') missing.push('SK（secret_access_key）')
  if (missing.length > 0) {
    throw new ProviderError({
      provider: 'codearts',
      message:
        `CodeArts 凭据缺少 ${missing.join(' 与 ')}。`
        + '华为云 `SDK-HMAC-SHA256` 签名必须同时具备 AK / SK / security_token 三者'
        + '（只有 security_token 无法签名，只有 AK/SK 无法通过临时凭据校验）。',
    })
  }

  // ── 账号稳定标识 ──
  // 优先服务端下发的 user_id / domain_id；都没有时回落 **AK** ——
  // AK 与账号一一对应且长期不变，是这里唯一稳定的标识（security_token 会轮换，
  // 拿它当主键会导致续期后账号池多出一条「新账号」）。
  const uid = pickString(root, ['uid', 'user_id', 'userId', 'domain_id', 'domainId']) || `ak:${ak}`
  // CodeArts2API 导出的 session JSON 把展示名放在 `account.label`。
  const account = readRecord(root, 'account')
  const nickname =
    pickString(root, ['nickname', 'user_name', 'userName', 'name'])
    || pickString(account, ['label', 'name', 'id'])
    || 'CodeArts'
  const expiresAt = pickExpiresAt(root)

  /**
   * ⚠️ **续期所需的另外两样材料必须一起存下来**（`types.ts:931-934` 的
   * `CodeArtsCredential`）：`code_verifier`（PKCE，服务端拿它的 S256 对上授权
   * 时的 code_challenge）与 `dpop_private_key_jwk`（签 DPoP proof，服务端拿它
   * 与 refresh_token 里的 `cnf.jkt` 比对）。
   *
   * 少任一样，`refresh()` 只能抛「材料不全，请重新登录」—— 从而把一份
   * **本可自愈**的凭据变成必须人工重登的废凭据（参考 `src/service.ts:18-30`
   * 的 `isCodeArtsRefreshable` 就是这三样缺一不可）。
   */
  const extras: Record<string, string> = { ak, sk }
  // ⚠️ CodeArts2API 导出的 session JSON 把续期材料放在 `loginContext` 里：
  // `pkcePair.codeVerifier` 与 `dpopKeyPair.privateKeyJwk`。只认顶层字段会让
  // 导入「成功」但**丢掉自动续期材料** —— 2 小时后凭据过期，表现为
  // 「导进来了却突然不能用」，而错误信息只说「材料不全」。
  const loginContext = readRecord(root, 'loginContext')
  const pkcePair = readRecord(loginContext, 'pkcePair')
  const dpopKeyPair = readRecord(loginContext, 'dpopKeyPair')
  const codeVerifier =
    pickString(root, ['code_verifier', 'codeVerifier'])
    || pickString(pkcePair, ['codeVerifier', 'code_verifier'])
  if (codeVerifier !== '') extras[EXTRA_CODE_VERIFIER] = codeVerifier
  const dpopJwk = asJwk(
    root['dpop_private_key_jwk']
    ?? root['dpopPrivateKeyJwk']
    ?? dpopKeyPair['privateKeyJwk']
    ?? dpopKeyPair['private_key_jwk'],
  )
  if (dpopJwk !== undefined) extras[EXTRA_DPOP_JWK] = JSON.stringify(dpopJwk)

  return {
    provider: 'codearts',
    uid,
    accessToken: securityToken,
    refreshToken: pickString(root, ['refresh_token', 'refreshToken']),
    expiresAt,
    nickname,
    extras,
  }
}

/** 取出一个合法的 ES256 私钥 JWK（形状不符返回 undefined，绝不半信半疑地用）。 */
function asJwk(value: unknown): DpopPrivateJwk | undefined {
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      return asJwk(JSON.parse(value) as unknown)
    } catch {
      return undefined
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kty = record['kty']
  const crv = record['crv']
  const x = record['x']
  const y = record['y']
  const d = record['d']
  if (kty !== 'EC' || crv !== 'P-256') return undefined
  if (typeof x !== 'string' || typeof y !== 'string' || typeof d !== 'string') return undefined
  return { kty, crv, x, y, d }
}

/** Windows DPAPI blob 的固定文件头（base64 后以 `AQAAANCM…` 开头）。 */
const DPAPI_BLOB_PREFIX_HEX = '01000000d08c9ddf0115d1118c7a00c04fc297eb'

/** 判断一个字符串是否是 Windows DPAPI 加密块（只看文件头，不尝试解密）。 */
function looksLikeDpapiBlob(value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 24) return false
  try {
    const decoded = atob(value.slice(0, 48))
    let hex = ''
    for (let i = 0; i < decoded.length; i += 1) {
      hex += decoded.charCodeAt(i).toString(16).padStart(2, '0')
    }
    return hex.startsWith(DPAPI_BLOB_PREFIX_HEX)
  } catch {
    return false
  }
}

/**
 * 识别 CodeArts CLI 的 `auth.json`（键 `inferhub-provider`）。
 *
 * ⚠️ 这不是本服务能用的凭据族：`access` / `refresh` 是 **Windows DPAPI 加密块**
 * （实测 base64 解码后以 `01000000d08c9ddf…c04fc297eb` 开头），只有创建它的
 * 同一台 Windows 用户/机器能解密。直接把它当 Bearer 发给华为网关，实测得到
 * `401 APIG.0301 decrypt token fail`。
 *
 * 单独识别它的目的：给出**可操作**的错误，而不是笼统的「缺 security_token」。
 */
function isCodeArtsCliAuthFile(root: Record<string, unknown>): boolean {
  const nested = root['inferhub-provider']
  const candidate =
    typeof nested === 'object' && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : root
  if (candidate === root && typeof root['type'] !== 'string') return false
  return (
    typeof candidate['access'] === 'string'
    && typeof candidate['refresh'] === 'string'
    && typeof candidate['accountId'] === 'string'
    && (candidate['type'] === 'oauth' || looksLikeDpapiBlob(candidate['access']))
  )
}

/**
 * 把用户粘贴的任意形状收敛到一个「字段字典」。
 *
 * 用户可能粘贴：整个凭据 JSON、`{credential:{...}}`、`{result:{...}}`、
 * 甚至是带 `data` 包装的响应体。这里逐层下钻，把找到的层**合并**成一个
 * 平铺字典（外层优先，因为外层是用户直接写的语义）。
 */
function unwrapCredentialRoot(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 凭据必须是一个 JSON 对象（含 ak / sk / security_token）。',
    })
  }
  const root = input as Record<string, unknown>
  const merged: Record<string, unknown> = { ...root }
  // 只在需要的字段确实缺失时下钻，避免内层的同名字段覆盖用户显式写的值。
  for (const key of ['credential', 'result', 'data', 'auth', 'codearts']) {
    const nested = root[key]
    if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) continue
    for (const [k, v] of Object.entries(nested as Record<string, unknown>)) {
      if (merged[k] === undefined) merged[k] = v
    }
  }
  return merged
}

/** 按候选键名顺序取第一个非空字符串。 */
function pickString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

/**
 * 解析过期时间（毫秒）。
 *
 * 兼容毫秒时间戳 / 秒级时间戳 / ISO 8601。⚠️ **秒 → 毫秒必须 ×1000** ——
 * 源项目记录过这个坑（AGENTS.md §9「`expiresAt` 单位」），不乘会让凭据
 * 永远被判定为「已过期」，从而每次请求都触发一次无意义的续期。
 *
 * 取不到时返回 0（= 未知/不过期），**不编造**一个「一小时后」的假值。
 */
function pickExpiresAt(source: Record<string, unknown>): number {
  const raw = pickString(source, ['expires_at', 'expiresAt', 'expiration', 'expireTime'])
  if (raw === '') return 0
  if (/^\d+$/.test(raw)) {
    const value = Number(raw)
    return value > 1_000_000_000_000 ? value : value * 1000
  }
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? 0 : parsed
}

// ── 浏览器回跳登录（legacy ticket + auth_callback_url） ──

/**
 * 华为 CodeArts 的跳转入口（`login.ts:11`）。
 *
 * ⚠️ 它与 {@link HUAWEI_AUTH_BASE} 是**两级跳**：本 URL 只负责带上
 * `auth_callback_url` / `plugin-name` / `ticket_id` 等参数，真正的登录页是后者
 * （见 {@link buildCodeArtsLoginUrl}）。直接打开本 URL 不会出现登录表单。
 */
/**
 * 华为登录入口。
 *
 * ## ⚠️ 必须是**带区域**的 `devcloud.cn-north-4.huaweicloud.com`（实测教训）
 *
 * 我一度改成不带区域的 `devcloud.huaweicloud.com`，理由是「带区域的那个返回 404」。
 * **那是误判，而且改坏了**：用户点开后跳到了
 * `https://devcloud.huaweicloud.com/home?IdeaType=jetbrains&auth_callback_url=…`
 * —— 一个毫不相关的落地页。
 *
 * 实测澄清（2026-10-04）：
 *
 * | host | 行为 |
 * |---|---|
 * | `devcloud.huaweicloud.com` | 对**任意路径**（含 `/doer/nonexistent`、`/home`）都返回同一段跳转脚本 —— 它是**通用兜底路由**，不是真正的 API |
 * | `devcloud.cn-north-4.huaweicloud.com` | `/doer/redirect` 返回**该路径专属**的跳转脚本（把 `service` 转给 `authui/login`） |
 *
 * ⚠️ **判据不能是「有没有 200 / 有没有响应」**：无区域的兜底对什么路径都回 200，
 * 看起来"更健康"，实际是把用户丢到一个无关页面。要判断一个端点是否**真的存在**，
 * 必须用**不存在的路径做对照**（`/doer/nonexistent` 也回同样内容 ⇒ 那是兜底）。
 *
 * ⚠️ 我先前那次 404 观察是**偶发**的（同一 URL 连打 6 次：5 次跳转脚本、1 次网络失败），
 * 被误读成「端点已下线」。**单次探测不足以判定端点存废**。
 */
export const CODEARTS_LOGIN_BASE = 'https://devcloud.cn-north-4.huaweicloud.com/doer/redirect'

/** 华为统一认证登录页（`login.ts:12`），用户实际看到的页面。 */
/**
 * 华为认证页。
 *
 * ⚠️ 用 `/authui/login`（无 `.html`）：`doer/redirect` 的跳转脚本就是拼这个路径
 *（实测响应体里的
 *  `window.location.replace('https://auth.huaweicloud.com/authui/login?service=' + …)`）。
 *
 * ⚠️ 它自己也只是个**中转**：响应里的脚本把浏览器再转到
 * `/authui/login.html` 并**保留 `service`**（实测响应体原文）——
 * 故这里不要直接写 `.html`，让华为自己走它那条链，避免与它的预期分叉。
 */
export const HUAWEI_AUTH_BASE = 'https://auth.huaweicloud.com/authui/login'

/**
 * ticket 换凭据端点（`login.ts:13`）。
 *
 * ⚠️ 它与推理端点同 host 但**不同前缀**：推理在 `/api/v2`，本端点在
 * `/snap-manager/v1/login/ticket`，且**不带华为签名**（此时还没有 AK/SK）。
 */
export const CODEARTS_TICKET_ENDPOINT =
  'https://snap-access.cn-north-4.myhuaweicloud.com/snap-manager/v1/login/ticket'

/**
 * 本服务接收浏览器回跳的路径前缀。
 *
 * ⚠️ **`state` 放在路径里而不是 query 里**（见 {@link buildCodeArtsCallbackUrl}）：
 * 参考实现的回调 URL 本身**不带 query**（`login.ts:26` 的
 * `http://127.0.0.1:<port>/authentication`），因此**无法推断**华为回跳时是
 * 「按 URL API 合并 query」还是「字符串拼 `?secret=`」。若 state 在 query 里而
 * 华为用后者，回调会变成 `?state=x?secret=y` —— `secret` 直接解析不出来。
 * 放在路径里对两种行为都成立。
 */
export const CODEARTS_LOGIN_CALLBACK_PATH = '/login/codearts/callback'

/**
 * 登录会话（= `state`）的有效期：**10 分钟**。
 *
 * 取值依据：参考实现给浏览器那一程的预算是 **180 秒**
 *（`login.ts:337` 的 `OAUTH_CALLBACK_TIMEOUT_MS`），ticket 轮询默认最多
 * **120 次 × 1 秒 ≈ 2 分钟**（`login.ts:83-88`）。两者相加约 5 分钟，
 * 再留一倍余量 ⇒ 10 分钟。**刻意不设更长**：`state` 是「能领取一份凭据」的
 * 能力凭证，窗口越短越安全。
 */
export const CODEARTS_LOGIN_STATE_TTL_MS = 10 * 60 * 1000

/** ticket 端点要求的插件名（legacy 流程；`login.ts:15`）。 */
export const CODEARTS_LOGIN_PLUGIN_NAME = 'snap_jetbrains'
/**
 * ticket 端点要求的插件版本（`login.ts:16`）。
 *
 * ⚠️ 它**不是本项目的版本**，而是参考实现逆向得到的真实插件版本号，
 * 改动它会换不到凭据（与 portal 流程的 `5.2.0` 是两套，不要混用）。
 */
export const CODEARTS_LOGIN_PLUGIN_VERSION = '26.3.3'

/**
 * ticket 端点下发的一份凭据材料（字段名对齐华为 IAM 的两种形态）。
 *
 * ⚠️ `refresh_token` / `code_verifier` / `dpop_private_key_jwk` 是**可选透传**：
 * 参考实现记录的响应里**没有**它们（`types.ts:5-22`），故一般不出现；
 * 但万一某个版本的 ticket 端点下发了它们，透传下来就能让账号**可静默续期**
 * （见 {@link codeArtsTicketCredentialToProvider}），不必为此改代码。
 */
export interface CodeArtsTicketMaterial {
  access_key_id: string
  secret_access_key: string
  security_token: string
  /** ISO 8601 或秒/毫秒时间戳字符串；空串 = 服务端未给出（不当成已过期）。 */
  expires_at: string
  domain_id: string
  user_id: string
  user_name: string
  refresh_token?: string
  code_verifier?: string
  dpop_private_key_jwk?: string
}

/** 判定「是不是一个普通对象」（数组与 null 都不算）。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * 按候选键名取第一个非空字符串（兼容服务端把标识符下发成数字）。
 *
 * 与 {@link pickString} 的差异：这个是给**不可信的上游响应**用的，故对数字
 * 也宽容（华为的 `user_id` 实测有数字形态）。
 */
function pickLooseString(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = readString(source, key)
    if (value !== '') return value
  }
  return ''
}

/**
 * 生成登录会话 id（= 回调 URL 里的 `state`）。
 *
 * ⚠️ **这就是本流程唯一的权限凭证**：谁拿到 state，谁就能把浏览器的回跳
 * 绑到某个会话上。故用 **32 字节 CSPRNG**（256 位）而不是
 * `crypto.randomUUID()`（122 位）—— 前者没有可猜的结构。
 */
export function generateCodeArtsLoginState(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * 生成本服务接收浏览器回跳的 URL。
 *
 * ⚠️ **不带 query**：理由见 {@link CODEARTS_LOGIN_CALLBACK_PATH}。
 * `origin` 取**收到本次请求的那个 origin**（`url.origin`），故自定义域与
 * `workers.dev` 域都能自动正确，无需配置。
 */
export function buildCodeArtsCallbackUrl(origin: string, state: string): string {
  return `${origin.replace(/\/+$/, '')}${CODEARTS_LOGIN_CALLBACK_PATH}/${encodeURIComponent(state)}`
}

/**
 * 按 `login.ts:25-30` 构造两级登录 URL。
 *
 * 与参考实现的**唯一差异**是回调地址由调用方给出（我们填自己的 Worker URL），
 * 其余参数名、顺序、编码方式逐字对齐 —— 参数顺序不影响语义，但保持原样便于
 * 与参考实现逐行对拍。
 */
export function buildCodeArtsLoginUrl(
  callbackUrl: string,
  ticketId: string,
): { redirectUrl: string; loginUrl: string } {
  const redirectUrl = `${CODEARTS_LOGIN_BASE}?IdeaType=jetbrains&auth_callback_url=${encodeURIComponent(callbackUrl)}`
    + `&plugin-name=${CODEARTS_LOGIN_PLUGIN_NAME}&plugin-version=${CODEARTS_LOGIN_PLUGIN_VERSION}`
    + `&ticket_id=${encodeURIComponent(ticketId)}`
  const loginUrl = `${HUAWEI_AUTH_BASE}?service=${encodeURIComponent(redirectUrl)}`
  return { redirectUrl, loginUrl }
}

/**
 * 把一次 ticket 响应归一化为凭据材料；**尚未就绪时返回 `null`**
 * （对应 `login.ts:33-62` 的 `parseCredentialResponse`）。
 *
 * 认两种响应形态（与参考实现一致，另加一层 `data` 解包）：
 * 1. `{ credential: { access, secret, securitytoken, expires_at } }`；
 * 2. `{ result: { accessKeyId, secretAccessKey, securityToken, expiration } }`。
 *
 * ⚠️ **与参考实现有一处刻意的差异**：参考实现在形态 1 里只要 `access` 与
 * `securitytoken` 非空就返回凭据（`secret` 允许是空串，`login.ts:37-47`），
 * 那会产出**永远 401** 的凭据（没有 SK 就无法完成 `SDK-HMAC-SHA256` 签名）。
 * 这里要求 AK / SK / security_token **三项全非空**才认为「就绪」，否则当作
 * 「还没到齐」继续轮询 —— 与 `parseCredential` 的严格口径一致
 * （`types.ts:148-151`：绝不把关键字段兜底成空串）。
 */
export function parseCodeArtsTicketResponse(data: unknown): CodeArtsTicketMaterial | null {
  const root = asRecord(data)
  if (root === undefined) return null
  // 一层 `data` 解包：ticket 端点在某些网关版本下会把载荷包在 data 里。
  const inner = asRecord(root['data'])

  const identity = (keys: readonly string[]): string =>
    pickLooseString(root, keys) || (inner === undefined ? '' : pickLooseString(inner, keys))

  const credential = asRecord(root['credential'])
    ?? (inner === undefined ? undefined : asRecord(inner['credential']))
  if (credential !== undefined) {
    const ak = pickLooseString(credential, ['access', 'access_key_id', 'accessKeyId'])
    const sk = pickLooseString(credential, ['secret', 'secret_access_key', 'secretAccessKey'])
    const st = pickLooseString(credential, ['securitytoken', 'securityToken', 'security_token'])
    if (ak !== '' && sk !== '' && st !== '') {
      return {
        access_key_id: ak,
        secret_access_key: sk,
        security_token: st,
        expires_at: pickLooseString(credential, ['expires_at', 'expiresAt', 'expiration']),
        domain_id: identity(['domain_id', 'domainId']),
        user_id: identity(['user_id', 'userId']),
        user_name: identity(['user_name', 'userName']),
        ...optionalRefreshMaterial(credential, root, inner),
      }
    }
  }

  const result = asRecord(root['result'])
    ?? (inner === undefined ? undefined : asRecord(inner['result']))
  if (result !== undefined) {
    const ak = pickLooseString(result, ['accessKeyId', 'access_key_id'])
    const sk = pickLooseString(result, ['secretAccessKey', 'secret_access_key'])
    const st = pickLooseString(result, ['securityToken', 'security_token', 'securitytoken'])
    if (ak !== '' && sk !== '' && st !== '') {
      return {
        access_key_id: ak,
        secret_access_key: sk,
        security_token: st,
        expires_at: pickLooseString(result, ['expiration', 'expiresAt', 'expires_at']),
        domain_id: identity(['domain_id', 'domainId']),
        user_id: identity(['user_id', 'userId']),
        user_name: identity(['user_name', 'userName']),
        ...optionalRefreshMaterial(result, root, inner),
      }
    }
  }
  return null
}

/** 透传可选的续期材料（三个容器里任一处出现即取；见 {@link CodeArtsTicketMaterial}）。 */
function optionalRefreshMaterial(
  ...sources: Array<Record<string, unknown> | undefined>
): Pick<CodeArtsTicketMaterial, 'refresh_token' | 'code_verifier' | 'dpop_private_key_jwk'> {
  const find = (keys: readonly string[]): string | undefined => {
    for (const source of sources) {
      if (source === undefined) continue
      const value = pickLooseString(source, keys)
      if (value !== '') return value
    }
    return undefined
  }
  const refresh = find(['refresh_token', 'refreshToken'])
  const verifier = find(['code_verifier', 'codeVerifier'])
  const jwk = find(['dpop_private_key_jwk', 'dpopPrivateKeyJwk'])
  return {
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    ...(verifier === undefined ? {} : { code_verifier: verifier }),
    ...(jwk === undefined ? {} : { dpop_private_key_jwk: jwk }),
  }
}

/** ticket 响应里的显式错误（`readCodeArtsTicketError` 的返回值）。 */
export interface CodeArtsTicketError {
  /** 服务端给的错误码（`error_code` / `code` / `statusCode`），可能为空串。 */
  code: string
  /** 可读原因（优先 `error_msg` / `message`）。 */
  message: string
  /**
   * 是否属于**瞬时**失败（服务端 5xx / 429）。
   *
   * 瞬时的继续轮询；非瞬时的立刻失败 —— 见 {@link fetchCodeArtsTicket}。
   */
  transient: boolean
}

/**
 * 从 ticket 响应里读出**显式业务错误**；没有错误返回 `undefined`。
 *
 * ⚠️ 这是**刻意比参考实现严格**的一处（参考实现把所有失败一律 `continue`，
 * `login.ts:99-108`）：
 * 在 Worker 里轮询预算受会话 TTL 限制，一个已经死掉的 ticket（如 secret 无效）
 * 若也照 120 次轮询，只会白打上游 120 个请求、并把失败拖到超时才暴露。
 * 本项目的纪律是「失败必须显式」（AGENTS.md §7.2），故：
 * - **有明确错误体**（`error_code` / `error` / 非 0 `code` / `success:false`）
 *   且不是 5xx/429 ⇒ **立刻抛错**并带上服务端原文；
 * - 其余（网络失败、非 JSON、HTTP 4xx 但无错误体、载荷里还没有凭据）
 *   ⇒ 一律当成「尚未就绪」继续轮询。
 *
 * ⚠️ 「HTTP 4xx 但无错误体」**不能**判死：ticket 尚未创建时端点很可能就回
 * 404（与 Qoder 设备码轮询同一形态，见 `providers/qoder.ts:1523-1526`）。
 */
export function readCodeArtsTicketError(data: unknown): CodeArtsTicketError | undefined {
  const root = asRecord(data)
  if (root === undefined) return undefined
  const inner = asRecord(root['data'])
  for (const source of [root, inner]) {
    if (source === undefined) continue
    const code = pickLooseString(source, ['error_code', 'code', 'statusCode', 'status_code'])
    const error = pickLooseString(source, ['error'])
    const message = pickLooseString(source, ['error_msg', 'message', 'msg', 'error_description'])
    const successFalse = source['success'] === false
    // `code` 为 0 / 200 表示「成功信封」（很多网关习惯），**不是**错误。
    const codeIsFailure = code !== '' && code !== '0' && code !== '200'
    if (!codeIsFailure && error === '' && !successFalse) continue
    const numeric = Number(code)
    const transient = Number.isFinite(numeric) && (numeric >= 500 || numeric === 429)
    return {
      code: code !== '' ? code : successFalse ? 'success=false' : '',
      message: message !== '' ? message : error !== '' ? error : '服务端未给出原因',
      transient,
    }
  }
  return undefined
}

/** 轮询一次的结果。 */
export type CodeArtsTicketAttempt =
  | { status: 'ready'; credential: CodeArtsTicketMaterial }
  | { status: 'pending' }

/** `fetchCodeArtsTicket` / `pollCodeArtsTicket` 的可注入项（单测据此全用 mock）。 */
export interface CodeArtsTicketOptions {
  /** 注入 fetch（单测用；默认全局 `fetch`）。 */
  fetcher?: typeof fetch
  /** 调用方取消信号（会与内部超时合并）。 */
  signal?: AbortSignal
  /** 单次请求超时（默认 15 秒）。 */
  timeoutMs?: number
  pluginName?: string
  pluginVersion?: string
}

/** 轮询选项（在 {@link CodeArtsTicketOptions} 之上加循环参数）。 */
export interface CodeArtsTicketPollOptions extends CodeArtsTicketOptions {
  /** 最多尝试次数（参考实现默认 120，`login.ts:83`）。 */
  maxAttempts?: number
  /** 两次尝试之间的间隔毫秒（参考实现默认 1000，`login.ts:88`）。 */
  gapMs?: number
  /** 注入 sleep（单测用，避免真等待）。 */
  sleep?: (ms: number) => Promise<void>
}

/**
 * **轮询一次** ticket 端点。
 *
 * 协议（逐字对齐 `login.ts:86-108`）：`GET {endpoint}?ticket_id=…&secret=…`，
 * 头为 `Content-Type: application/json;charset=UTF-8` + `plugin-name` +
 * `plugin-version`。
 *
 * @returns `ready` = 拿到凭据；`pending` = 尚未就绪 / 瞬时失败，调用方应继续。
 * @throws ProviderError 服务端给出**明确且非瞬时**的错误（见
 *   {@link readCodeArtsTicketError}）。
 */
export async function fetchCodeArtsTicket(
  ticketId: string,
  secret: string,
  options: CodeArtsTicketOptions = {},
): Promise<CodeArtsTicketAttempt> {
  const fetcher = options.fetcher ?? fetch
  const pluginName = options.pluginName ?? CODEARTS_LOGIN_PLUGIN_NAME
  const pluginVersion = options.pluginVersion ?? CODEARTS_LOGIN_PLUGIN_VERSION
  const timeoutMs = options.timeoutMs ?? 15_000
  const url = `${CODEARTS_TICKET_ENDPOINT}?ticket_id=${encodeURIComponent(ticketId)}&secret=${encodeURIComponent(secret)}`
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  let response: Response
  try {
    response = await guardedFetcher(fetcher)(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        'plugin-name': pluginName,
        'plugin-version': pluginVersion,
      },
      signal,
    })
  } catch {
    // 网络失败 / 超时：按瞬态处理，继续轮询（`login.ts:99-101` 的 `continue`）。
    return { status: 'pending' }
  }

  const text = await response.text().catch(() => '')
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    // 非 JSON（网关 HTML 错误页等）：同样按瞬态处理（`login.ts:106-108`）。
    return { status: 'pending' }
  }

  const material = parseCodeArtsTicketResponse(body)
  if (material !== null) return { status: 'ready', credential: material }

  const failure = readCodeArtsTicketError(body)
  if (failure !== undefined && !failure.transient) {
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: response.status,
      message: `CodeArts 登录换取凭据被拒（HTTP ${response.status}，${failure.code === '' ? 'error' : failure.code}）：`
        + `${failure.message}。服务端原文片段：${text.trim().slice(0, 200) === '' ? '(空响应体)' : text.trim().slice(0, 200)}`,
    })
  }
  return { status: 'pending' }
}

/**
 * 轮询 ticket 端点直到拿到凭据（默认最多 120 次 × 1 秒，与参考实现同口径）。
 *
 * ⚠️ Worker 侧的调用方**不要**直接用默认值：10ms CPU 预算下不能在请求里空等
 * 两分钟。回调里用 8 次、面板轮询里用 1 次（见 `src/index.ts`）。
 */
export async function pollCodeArtsTicket(
  ticketId: string,
  secret: string,
  options: CodeArtsTicketPollOptions = {},
): Promise<CodeArtsTicketMaterial> {
  const maxAttempts = options.maxAttempts ?? 120
  const gapMs = options.gapMs ?? 1_000
  const sleep = options.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) }))
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0 && gapMs > 0) await sleep(gapMs)
    const outcome = await fetchCodeArtsTicket(ticketId, secret, options)
    if (outcome.status === 'ready') return outcome.credential
  }
  throw new ProviderError({
    provider: 'codearts',
    retryable: true,
    message: `CodeArts 登录超时（已轮询 ${maxAttempts} 次仍未拿到凭据），请回到面板重新发起登录`,
  })
}

/**
 * 把 ticket 材料转成**本项目的凭据形状**。
 *
 * ⚠️ 这里**必须**回灌 {@link parseCredential}，而不是手搓字段：
 * 手搓会漏掉 `uid` 的兜底规则（`user_id` → `domain_id` → `ak:<AK>`）与
 * `expires_at` 的秒/毫秒/ISO 归一化，于是同一份 creds 会因为「登录进来」
 * 与「粘贴进来」而落成**两条账号记录**（或永远被判「已过期」而反复续期）。
 * 走同一条解析路径还顺带保证：缺 AK/SK/security_token 时**抛错**而不是产出
 * 一份永远 401 的凭据。
 */
export function codeArtsTicketCredentialToProvider(material: CodeArtsTicketMaterial): ProviderCredential {
  return parseCredential({
    provider: 'codearts',
    access_key_id: material.access_key_id,
    secret_access_key: material.secret_access_key,
    security_token: material.security_token,
    expires_at: material.expires_at,
    domain_id: material.domain_id,
    user_id: material.user_id,
    user_name: material.user_name,
    ...(material.refresh_token === undefined ? {} : { refresh_token: material.refresh_token }),
    ...(material.code_verifier === undefined ? {} : { code_verifier: material.code_verifier }),
    ...(material.dpop_private_key_jwk === undefined
      ? {}
      : { dpop_private_key_jwk: material.dpop_private_key_jwk }),
  })
}

// ── 模型目录 ──

/**
 * 列出模型目录。
 *
 * 实时拉取两个签名端点并合并去重（`models.ts:159-227`）：
 * 1. `opengw gateway/config` → `result.models[]`（benefit 模型）
 * 2. `snap-access /v1/model/builtin` → `builtinModels[]`（常规模型）
 *
 * 两者都失败时回落静态兜底表 —— **不抛错**：目录是建议性的，拉不到远端
 * 不代表不能对话（对话用的是调用方指定的模型 id）。
 *
 * ⚠️ 只把**未被改写 id** 的 gateway 条目记为 benefit：`normalizeModelId` 会把
 * `deepseek-v4-flash-0731` 改写成 `deepseek-v4-flash`，而两者在后端是不同模型、
 * benefit 属性相反（`models.ts:170-177`）。记录被改写过的 id 会把无后缀模型
 * 错误标成 benefit，导致它反而调用失败。
 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const now = Date.now()
  const cached = cachedModelsByUid.get(credential.uid)
  if (cached !== undefined && now - cached.at < MODEL_CACHE_TTL_MS) return cached.models

  const seen = new Set<string>()
  const entries: Array<{ id: string; name: string; priceFactor: number | undefined }> = []
  const benefitIds: string[] = []

  const gateway = await signedGet(CODEARTS_GATEWAY_CONFIG_URL, credential, signal, undefined, true)
  const gatewayModels = gateway === undefined ? undefined : extractArray(gateway, ['result', 'models'])
  if (gatewayModels !== undefined) {
    for (const item of gatewayModels) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const rawId = readString(entry, 'model_id')
      const parsed = parseModelEntry(entry, seen)
      if (parsed === undefined) continue
      if (rawId.length > 0 && normalizeModelId(rawId) === rawId) benefitIds.push(parsed.id)
      entries.push(parsed)
    }
  }

  const builtin = await signedGet(CODEARTS_BUILTIN_MODELS_URL, credential, signal, SNAP_UNSIGNED_HEADERS, true)
  const builtinModels = builtin === undefined ? undefined : extractArray(builtin, ['builtinModels'])
  if (builtinModels !== undefined) {
    for (const item of builtinModels) {
      if (typeof item !== 'object' || item === null) continue
      const parsed = parseModelEntry(item as Record<string, unknown>, seen)
      if (parsed !== undefined) entries.push(parsed)
    }
  }

  // 只在确实拿到 benefit 清单时才覆盖缓存，避免一次空响应把可用集合清空
  // （`models.ts:219-224` 同款取舍）。
  if (benefitIds.length > 0) remoteBenefitIdsByUid.set(credential.uid, benefitIds)

  // ⚠️ 兜底条目**没有倍率**（ = 未知，不是免费），
  // 与「网络失败时回落到兜底表」的语义一致。
  const source = entries.length > 0
    ? entries
    : FALLBACK_MODELS.map((id) => ({ id, name: id, priceFactor: undefined }))
  const models: ProviderModel[] = source.map((entry) => ({
    id: entry.id,
    name: entry.name,
    contextWindow: CONTEXT_WINDOWS.get(entry.id) ?? 0,
    // CodeArts 的目录响应里有 `max_tokens` 之类的字段，但源实现并不消费它
    // （`llm-adapter.ts` 目录只取 id/name）。这里给 0 = 未知，不编造。
    maxOutput: 0,
    // VL 多模态条目已在 parseModelEntry 里被剔除（源实现的同一策略），
    // 故这里恒 false —— 而非「猜」某个模型支持图片。
    supportsImage: false,
    // ## ⚠️ `isFree` 必须看「是否真的不消耗额度」
    //
    // 原来这里是 `isCodeArtsBenefitModel(entry.id)` —— 那判的是「属于赠送额度
    // 模型」，而赠送额度**用完就没了**，与「免费」是两回事。
    // 面板优先显示 `isFree`，于是整列变成「免费」（用户报的现象）。
    //
    // ⇒ 有真实倍率时以倍率为准；没有倍率时**不再假定免费**（未知就是未知）。
    ...(entry.priceFactor === undefined ? {} : { priceFactor: entry.priceFactor }),
    isFree: entry.priceFactor === 0,
  }))

  // PR6：只有远端真实目录入缓存；兜底结果不缓存 2 小时，下次重试远端。
  if (entries.length > 0) {
    if (cachedModelsByUid.size >= 32) cachedModelsByUid.clear()
    cachedModelsByUid.set(credential.uid, { models, at: now })
  }
  return models
}

// ── 对话 ──

/**
 * 发起流式对话，返回**上游原始响应**（由共享网关逐帧透传）。
 *
 * 移植要点（`llm-adapter.ts:1082-1171`）：
 * - 请求体是 **OpenAI 兼容形状**，故直接透传网关清洗过的 body；只强制
 *   `stream: true`（网关已做）并补 `tool_stream: true`，后者让后端把超大工具
 *   调用参数分段流式下发，避免单次 SSE 事件过大导致连接被掐断
 *   （`llm-adapter.ts:1099-1104`）。
 * - benefit 模型必须带 `maas_type: benefit`，且**该头参与签名**
 *   （`llm-adapter.ts:1147-1160`）。
 * - 若该账号没有 benefit 包，服务端会以 HTTP 200 + SSE
 *   `InferHub.4004.200 benefit not found` 拒绝。源实现在流里检测该码后
 *   去掉头重试一次。本层**不做**流内重试（那要求把响应体读进内存，破坏流式），
 *   改为如实透传错误帧给客户端 —— 由调用方换号或换模型。
 */
/**
 * 模型 id 的**可用别名**：裸 id → 实测可用的带版本 id。
 *
 * ## 🔴 为什么需要（真实缺陷，2026-12-13）
 *
 * 上游把「旧版」与「带日期的新版」作为两个独立条目下发，而**哪一条可用并不统一**
 * （真机逐 id 实测，3 个账号完全一致）：
 *
 * | id | 结果 |
 * |---|---|
 * | `deepseek-v4.1-flash` | `TM.000010051` 无权调用 |
 * | `deepseek-v4.1-flash-1017` | **成功** |
 * | `glm-5.3-flash` | **成功** |
 * | `glm-5.3-flash-1017` | `TM.000010051` |
 *
 * ⇒ 客户端配置里若写着裸 `deepseek-v4.1-flash`（那是历史推荐写法，
 * 也是很多客户端的默认值），它**永远调不通**，而用户完全看不出「只是差了个后缀」。
 *
 * 这张表把它**自动纠正**到实测可用的那条 —— 只在裸 id 本身不可用时才纠正，
 * 且**不删掉**裸 id 的目录条目（用户仍可显式选择它并看到真实错误）。
 *
 * ⚠️ 只登记**真机验证过**的映射，不靠命名规律推断（`glm` 就是反例）。
 */
const MODEL_ID_ALIASES: ReadonlyMap<string, string> = new Map([
  ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017'],
])

/**
 * 把请求里的模型 id 解析成**实际要发给上游的 id**。
 *
 * ⚠️ 返回 `{ model, rewritten }`：`rewritten` 用于诊断日志，
 * 便于回答「用户说选的 A，为什么打的是 B」。
 */
export function resolveCodeArtsModelId(requested: string): { model: string, rewritten: boolean } {
  const mapped = MODEL_ID_ALIASES.get(requested)
  if (mapped === undefined) return { model: requested, rewritten: false }
  return { model: mapped, rewritten: true }
}

async function chat(credential: ProviderCredential, request: ChatRequest): Promise<Response> {
  /*
   * ⚠️ 先把模型 id 解析成实测可用的那条（见 `MODEL_ID_ALIASES` 的说明），
   * **再**构造请求体 —— 否则发出去的还是那个永远 401/无权 的裸 id。
   */
  const resolved = resolveCodeArtsModelId(request.model)
  if (resolved.rewritten) {
    console.warn(`[codearts] 模型 id 别名：${request.model} → ${resolved.model}`)
  }
  const body: Record<string, unknown> = {
    ...request.body,
    model: resolved.model,
    stream: true,
    tool_stream: true,
  }
  const payload = new TextEncoder().encode(JSON.stringify(body))
  const url = `${CODEARTS_CHAT_BASE}/chat/completions`

  const isBenefit = isCodeArtsBenefitModel(resolved.model, credential.uid)

  /**
   * 发一次请求；`benefit` 为真时带上 `maas_type`（且该头参与签名）。
   *
   * ⚠️ 这个内联函数存在的唯一理由是**能发两次**（见下面的回退）。
   */
  const send = async (benefit: boolean): Promise<Response> => {
    const extraSignedHeaders = benefit ? { maas_type: 'benefit' } : undefined
    const signed = await signRequestHuawei(
      credential.extras.ak ?? '',
      credential.extras.sk ?? '',
      credential.accessToken,
      'POST',
      url,
      payload,
      extraSignedHeaders,
    )
    const headers = signedHeadersToHeaders(signed)
    headers.set('Content-Type', 'application/json')
    // Chat-Id / Session-Id 参与服务端的前缀缓存与并发会话计数
    // （`llm-adapter.ts:1162-1164`）；每次请求新生成即可。
    headers.set('Chat-Id', crypto.randomUUID().replaceAll('-', ''))
    headers.set('Session-Id', crypto.randomUUID().replaceAll('-', ''))
    headers.set('lang', 'en')
    return await credentialFetch(url, { method: 'POST', headers, body: payload, signal: request.signal })
  }

  let response: Response
  try {
    response = await send(isBenefit)
  } catch (error) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 请求失败（网络层）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  /*
   * ## benefit 头的**双向**一次性纠正（2026-12-13 真机实测后重写）
   *
   * 实测（同账号、只换这一个头）：
   *
   * | 模型 | 不带 | 带 `maas_type: benefit` |
   * |---|---|---|
   * | `glm-5.3-flash` | **200 + 真实 SSE** | `InferHub.APIG.0101.404` |
   *
   * ⇒ 两个方向都会错，所以默认**不带**（见 `isCodeArtsBenefitModel`），
   * 只在**有证据**时纠正：
   *
   * 1. **带头失败** ⇒ 去掉头重试一次（账号没有 benefit 包 / 该模型不在 benefit 通道）；
   * 2. **不带头失败且报「模型未注册」** ⇒ 补上头重试一次，**成功才学习**
   *   （`InferHub.002002009.404 The model is not registered` 是 benefit-only 的特征）。
   *
   * ⚠️ 三条约束，缺一条都会变糟：
   * 1. **每个方向只重试一次**（无限重试会把上游打成风控目标）；
   * 2. **先读完并丢弃响应体**再重试 —— 不读会在 Workers 上泄漏连接；
   * 3. **只有成功才写学习集合** —— 失败时记会把「上游根本没这个模型」学成
   *    benefit，造成永久错判（参考实现 `llm-adapter.ts:361-363` 同一条纪律）。
   */
  if (!response.ok) {
    const failureText = await response.text().catch(() => '')
    if (isBenefit) {
      // ① 带了头却失败 ⇒ 大概率是这个账号没有 benefit 包
      try {
        const retry = await send(false)
        if (retry.ok) return retry
        try { await retry.arrayBuffer() } catch { /* 丢弃 */ }
        return retry
      } catch {
        // 重试网络失败：保留原始响应（至少它带着可读原因）
      }
    } else if (failureText.includes('002002009') || failureText.includes('not registered')) {
      // ② 没带头且报「模型未注册」⇒ 该模型可能只在 benefit 通道注册
      try {
        const retry = await send(true)
        if (retry.ok) {
          // ⚠️ 只有**成功**才学习
          markCodeArtsBenefitLearned(resolved.model)
          return retry
        }
        try { await retry.arrayBuffer() } catch { /* 丢弃 */ }
        return retry
      } catch {
        // 同上
      }
    }
  }

  return response
}

// ── 积分：余额与签到 ──

/** 一次签名请求的解析结果。 */
type SnapResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: number; message: string }

/**
 * 把非 2xx 响应整理成**带服务端原因**的说明（`codearts-credits.ts:223-236`）。
 *
 * 为什么不能只写 `HTTP 401`：华为网关的错误体里带着真正的原因，例如
 * `{"error_code":"APIG.0301","error_msg":"...verify ak sk signature fail"}`。
 * 丢掉它会让「签名头位置不对」「凭据过期」「AK 无权限」这些**处置方式完全
 * 不同**的问题看起来一模一样。
 */
function describeHttpFailure(status: number, text: string): string {
  let detail = ''
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    const code = readString(parsed, 'error_code')
    const msg = readString(parsed, 'error_msg')
    detail = [code, msg].filter((part) => part.length > 0).join(' ')
  } catch {
    // 非 JSON（网关 HTML 错误页等）：截断原文，避免把整页 HTML 塞进 UI。
    detail = text.trim().slice(0, 200)
  }
  return detail.length > 0 ? `HTTP ${status}：${detail}` : `HTTP ${status}`
}

/**
 * 解包响应信封（`codearts-credits.ts:303-325`）。
 *
 * **必须兼容两种形态**，因为两个端点的信封结构不同：
 * - `ops/*` 返回 `{ code, message, data }`，且 `code !== 0` 即业务失败；
 * - `statistics/plugin` **直接返回裸对象**（没有 `data` 解包步骤）。
 *
 * 判定顺序：先看 `code`（存在且非 0 即失败），再取 `data`，没有 `data`
 * 就认为 body 本身即数据。这样两种形态都能正确解析，且不会把业务失败
 * 当成成功。
 */
function unwrapSnapEnvelope(raw: Record<string, unknown>): SnapResult {
  const code = raw.code
  if (typeof code === 'number') {
    if (code !== 0) {
      const message = readString(raw, 'message') || readString(raw, 'msg')
      return { ok: false, code, message: message.length > 0 ? message : `业务码 ${code}` }
    }
    const data = raw.data
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      return { ok: true, data: data as Record<string, unknown> }
    }
    return { ok: false, code, message: '响应缺少 data 字段' }
  }
  // 无 code 字段：裸对象形态（statistics/plugin）。
  return { ok: true, data: raw }
}

/** 发起一次带签名的 snap-access 请求（失败保留原因）。 */
async function signedSnapRequest(
  method: 'GET' | 'POST',
  url: string,
  credential: ProviderCredential,
  body: string | undefined,
  signal: AbortSignal,
): Promise<SnapResult> {
  try {
    const payload = body === undefined ? new Uint8Array() : new TextEncoder().encode(body)
    // 签名**不含** SNAP_UNSIGNED_HEADERS：那两个头在签名后追加
    // （`codearts-credits.ts:340-348`）。
    const signed = await signRequestHuawei(
      credential.extras.ak ?? '',
      credential.extras.sk ?? '',
      credential.accessToken,
      method,
      url,
      payload,
    )
    const headers = signedHeadersToHeaders(signed)
    for (const [key, value] of Object.entries(SNAP_UNSIGNED_HEADERS)) headers.set(key, value)

    const res = await credentialFetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      // 调用方传入的 signal（网关在客户端断开时取消）优先，叠加 30s 上限。
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
    const text = await res.text()
    if (!res.ok) {
      // 把服务端的错误码/原因带出来 —— 只报 `HTTP 401` 会让「签名头放错位置」
      // 这类问题极难定位（源实现踩过，见 describeHttpFailure 的注释）。
      return { ok: false, code: res.status, message: describeHttpFailure(res.status, text) }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, code: -1, message: '请求失败或响应无法解析' }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, code: -1, message: '请求失败或响应无法解析' }
    }
    return unwrapSnapEnvelope(parsed as Record<string, unknown>)
  } catch (error) {
    return { ok: false, code: -1, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 积分 metric 名 → 展示名（`codearts-credits.ts:142-148`）。 */
const CREDIT_METRIC_LABELS: Readonly<Record<string, string>> = {
  usageTotalPackageCredit: '总积分包',
  usageBasicPackageCredit: '基础积分包',
  usageOnDemandPackageCredit: '按需积分包',
  usageBonusPackageCredit: '赠送积分包',
}

/** 总额 metric 名（`codearts-credits.ts:150`）。 */
const TOTAL_CREDIT_METRIC = 'usageTotalPackageCredit'

/** 查余额。 */
async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const url = `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_PACKAGE_INFO_PATH}`
  const result = await signedSnapRequest('GET', url, credential, undefined, signal)
  if (!result.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 账户信息查询失败：${result.message}`,
      httpStatus: result.code > 0 ? result.code : 0,
      retryable: result.code === 429 || result.code === 402,
    })
  }

  const metrics = result.data.metrics
  const packages: Array<{ name: string; amount: number; expiry: number }> = []
  let totalRemain: number | undefined
  let sawAnyCreditMetric = false

  if (Array.isArray(metrics)) {
    for (const item of metrics) {
      if (typeof item !== 'object' || item === null) continue
      const record = item as Record<string, unknown>
      const label = CREDIT_METRIC_LABELS[readString(record, 'name')]
      if (label === undefined) continue
      sawAnyCreditMetric = true
      const amount = readNumber(record, 'package_credit_amount')
      const remain = readNumber(record, 'package_credit_remain')
      if (readString(record, 'name') === TOTAL_CREDIT_METRIC) totalRemain = remain
      // 额度为 0 的分类不列为资源包：列出来只会让「N 个资源包」虚高。
      if (amount <= 0 && remain <= 0) continue
      packages.push({
        name: label,
        amount: remain,
        // `statistics/plugin` **不下发**资源包的有效期字段（那是腾讯侧的形态）。
        // 如实置 0（= 无到期信息），而不是臆造一个到期时间 ——
        // 臆造会让面板显示错误的「即将过期」提醒。
        expiry: 0,
      })
    }
  }

  if (!sawAnyCreditMetric) {
    // 非积分计费账户（Token 计费）：没有积分口径。返回 0 而非抛错 ——
    // 「这个账号没有积分账户」是正常业务状态，不是失败。
    return { total: 0, expiring: 0, earliestExpiry: 0, packages: [] }
  }

  const total = totalRemain ?? packages.reduce((sum, pkg) => sum + pkg.amount, 0)
  return {
    total: Math.round(total * 100) / 100,
    // 服务端不给到期时间，故「即将过期」与「最早到期」如实为 0。
    expiring: 0,
    earliestExpiry: 0,
    packages,
  }
}

/**
 * 每日签到（完整三步流程，`codearts-credits.ts:568-641`）。
 *
 * 判定顺序（每一步都对应一个**对用户含义不同**的结果）：
 * 1. 查账户类型 —— 非积分账户 → 抛 `ProviderError`（活动范围明确限定
 *    「已升级到积分计费模式的用户」，Token 账户不该被报成「签到失败」，
 *    但也不能假装成功）；
 * 2. 查活动列表 —— 无 `USER_LOGIN` 活动 → 抛错（活动未对账号开放）；
 * 3. 活动不可领取且状态属已领取态 → `alreadyDone: true`；
 * 4. `POST /v1/ops/claim`；
 * 5. 响应 `id !== null` 时补 `POST /v1/ops/confirm`（漏掉会让积分停在
 *    「待确认」而不入账，`codearts-credits.ts:615-624`）。
 *
 * ⚠️ 第 3 步是**唯一**的幂等保护：本协议没有幂等键，也没有服务端
 * 「今天已签到」业务码可依赖（`codearts-credits.ts:55-61`），故预检不能省。
 */
async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const account = await signedSnapRequest(
    'GET',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_PACKAGE_INFO_PATH}`,
    credential,
    undefined,
    signal,
  )
  if (!account.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到前置失败（账户信息查询）：${account.message}`,
      retryable: account.code === 429,
    })
  }
  const pkg = readRecord(account.data, 'package')
  if (!readBool(pkg, 'is_credit_package')) {
    throw new ProviderError({
      provider: 'codearts',
      message: readBool(pkg, 'is_token_package')
        ? 'CodeArts 签到不可用：该账号是 Token 计费账户，不在「每日签到得积分」活动范围内。'
        : 'CodeArts 签到不可用：该账号不是积分计费账户，不在「每日签到得积分」活动范围内。',
    })
  }

  const delivery = await signedSnapRequest(
    'GET',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_DELIVERY_PATH}?channel=${CODEARTS_OPS_CHANNEL}`,
    credential,
    undefined,
    signal,
  )
  if (!delivery.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到前置失败（活动列表查询）：${delivery.message}`,
      retryable: delivery.code === 429,
    })
  }
  const items = delivery.data.items
  if (!Array.isArray(items)) {
    throw new ProviderError({ provider: 'codearts', message: 'CodeArts 签到前置失败：活动列表响应缺少 items 字段' })
  }

  const activities = items
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
  const activity = activities.find((item) => readString(item, 'type') === CODEARTS_DAILY_LOGIN_TYPE)
  if (activity === undefined) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 签到不可用：活动列表里没有「每日登录领取」（USER_LOGIN）活动，该账号当前不在活动范围内。',
    })
  }

  // 已领取判据：`claimable === false` 且 status 属于已领取态。
  if (!readBool(activity, 'claimable')) {
    const status = readString(activity, 'status')
    if (CLAIMED_STATUSES.includes(status)) {
      return { alreadyDone: true, gained: 0, detail: '今天已签到（服务端状态：已领取）' }
    }
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到不可用：活动当前不可领取（status=${status || '未知'}），既非「已领取」也非「可领取」。`,
    })
  }

  // ⚠️ campaignId 服务端下发的是**数字**（实测 `1`），故用 readString 的
  // 数字兼容分支读取，再以字符串回传（`codearts-credits.ts:274-291`）。
  const campaignId = readString(activity, 'campaignId')
  if (campaignId === '') {
    throw new ProviderError({ provider: 'codearts', message: 'CodeArts 签到失败：活动缺少 campaignId，无法领取' })
  }

  const claim = await signedSnapRequest(
    'POST',
    `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_CLAIM_PATH}`,
    credential,
    JSON.stringify({ campaignId, channel: CODEARTS_OPS_CHANNEL }),
    signal,
  )
  if (!claim.ok) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 签到领取失败：${claim.message}`,
      httpStatus: claim.code > 0 ? claim.code : 0,
      retryable: claim.code === 429,
    })
  }

  // 服务端要求确认时才补 confirm（判据 `benefit.id !== null`）。
  // ⚠️ confirm 失败**不**把整体判为失败：积分已进入待确认态，报失败会让
  // 用户以为没领到而重复点击（`codearts-credits.ts:615-624`）。
  const benefitId = claim.data.id
  if (benefitId !== null && benefitId !== undefined) {
    await signedSnapRequest(
      'POST',
      `${CODEARTS_SNAP_ENGINE_BASE}${CODEARTS_OPS_CONFIRM_PATH}`,
      credential,
      JSON.stringify({ campaignId }),
      signal,
    )
  }

  // 积分取多级回退：领取响应 → 活动条目。两处都没有时如实记 0，
  // 不臆造「1000」——文档里的 1000 是活动规则，不是本次发放的实测值。
  const gained = readNumber(claim.data, 'benefitAmount')
    || readNumber(claim.data, 'credit')
    || readNumber(claim.data, 'credits')
    || readNumber(claim.data, 'creditAmount')
    || readNumber(claim.data, 'amount')
    || readNumber(activity, 'benefitAmount')
    || readNumber(activity, 'amount')

  return {
    alreadyDone: false,
    gained,
    detail: gained > 0 ? `签到成功，获得 ${gained} 积分` : '签到成功（服务端未下发本次积分数量）',
  }
}

// ── 续期（OAuth2 refresh_token + DPoP） ──

/** base64url 编码（**去 padding**，DPoP 的 `jti` / JWS 段都用这个形态）。 */
function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** UTF-8 文本 → base64url。 */
function base64UrlFromText(text: string): string {
  return base64UrlEncode(new TextEncoder().encode(text))
}

/**
 * 用持久化的 DPoP 私钥签一个 `dpop+jwt`（`src/oauth.ts:74-85` 的 `signDpopJws`）。
 *
 * 载荷字段与参考**逐字一致**：`htm`（HTTP 方法）、`htu`（完整 URL，**不含 query**）、
 * `iat`（秒）、`jti`（32 字节 hex）。头部必须带 `jwk` —— 服务端要用公钥验签，
 * 并把它与 refresh_token 里的 `cnf.jkt` 比对。
 */
async function signDpopJws(jwk: DpopPrivateJwk, htm: string, htu: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk as unknown as JsonWebKey,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const header = base64UrlFromText(JSON.stringify({
    alg: 'ES256',
    typ: 'dpop+jwt',
    // ⚠️ 只带公钥字段：把 `d` 放进 `jwk` 会**泄漏私钥**给上游（且不符合 RFC 9449）。
    jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
  }))
  const jtiBytes = crypto.getRandomValues(new Uint8Array(32))
  const payload = base64UrlFromText(JSON.stringify({
    htm,
    htu,
    iat: Math.floor(Date.now() / 1000),
    jti: toHex(jtiBytes),
  }))
  const signingInput = `${header}.${payload}`
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(signingInput),
  )
  // ⚠️ WebCrypto 的 ECDSA 输出就是 JWS 要的 **raw r||s**（各 32 字节），
  // 与 jose 的产物一致，**不需要**再做 DER 转换。
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`
}

/**
 * 用 `refresh_token` 换一份新凭据。
 *
 * ## 协议（`src/oauth.ts:96-176`，逐字对齐）
 *
 * ```
 * POST https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens
 * headers: DPoP: <ES256 dpop+jwt>   Content-Type: application/x-www-form-urlencoded
 * body:    client_id=codearts-agent&code_verifier=…&grant_type=refresh_token
 *          &refresh_token=…
 * → { credentials: { access_key_id, secret_access_key, security_token, expiration },
 *     refresh_token }
 * ```
 *
 * ⚠️ **`code_verifier` 必须重发**：服务端拿它的 S256 对上授权时的 challenge，
 * 少了它直接换不到 token。而它**不在** access token 里，只能靠
 * {@link parseCredential} 一起存进 `extras`（这就是上面要存它的原因）。
 *
 * ⚠️ **DPoP proof 的 `htu` 是完整 URL 且不带 query**（参考实现传的就是常量
 * `STS_TOKEN_ENDPOINT` 本身）。
 *
 * ## 终态判定（**只认 refresh_token 自己失效的信号**，`src/oauth.ts:122-141`）
 *
 * - `error === 'invalid_grant'` 或 `error_code` 含 `ExpiredRefreshToken` → 终态；
 * - ⚠️ **`InvalidDPoPHeader` 不算终态**：它说的是「这次 proof 没过校验」
 *   （时钟偏差、重放判定、网关抖动），与 refresh_token 还能不能用无关。
 *   把它当终态会把材料完好的账号一步标死，只能人工重登
 *   （参考项目为此专门记录了一次真实缺陷）。
 * - 网络异常 → `retryable: true`。
 *
 * ## 返回值
 *
 * 新 `security_token` 写进 `accessToken`；**AK/SK 被服务端轮换时用新值**，
 * 未下发时保留旧的（`extras.ak` / `extras.sk` 同时也是 uid 的来源，不能丢）。
 */
async function refresh(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderCredential> {
  const refreshToken = credential.refreshToken.trim()
  const codeVerifier = (credential.extras[EXTRA_CODE_VERIFIER] ?? '').trim()
  const jwkRaw = credential.extras[EXTRA_DPOP_JWK] ?? ''
  const jwk = asJwk(jwkRaw)

  // 三样缺一即不可静默续期（参考 `src/service.ts:18-30` 的 `isCodeArtsRefreshable`）。
  const missing: string[] = []
  if (refreshToken === '') missing.push('refresh_token')
  if (codeVerifier === '') missing.push('code_verifier')
  if (jwk === undefined) missing.push('dpop_private_key_jwk')
  // ⚠️ 把 `jwk === undefined` 放进同一个条件里（而不是单独一条 `if`）：
  // 这样通过之后 TypeScript 能**收窄** `jwk` 的类型，否则下面签名处报
  // 「可能为 undefined」—— 而那句本该不可达的判空只是为了让类型系统满意。
  if (jwk === undefined || missing.length > 0) {
    // ⚠️ 这不是「网络抖动」，重试一万次也不会好 —— 明确让用户重新登录，
    // 并说清缺什么（否则用户看到「续期失败」不知道该补哪个字段）。
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 凭据缺少自动续期所需的材料（${missing.join('、')}），无法自动续期，`
        + '请重新登录「码道」并导出完整凭据（新版 IAM OAuth 凭据除三项 AK/SK/security_token 外，'
        + '还带 `refresh_token`、`code_verifier` 与 `dpop_private_key_jwk`）。',
    })
  }

  let dpop: string
  try {
    dpop = await signDpopJws(jwk, 'POST', CODEARTS_STS_TOKEN_ENDPOINT)
  } catch (error) {
    // 本地密码学失败（JWK 损坏等）→ 终态：换多少次请求都签不出来。
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts DPoP 签名失败（dpop_private_key_jwk 可能已损坏），请重新登录：`
        + `${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const form = new URLSearchParams({
    client_id: CODEARTS_OAUTH_CLIENT_ID,
    code_verifier: codeVerifier,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })

  let res: Response
  try {
    res = await credentialFetch(CODEARTS_STS_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        DPoP: dpop,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
    })
  } catch (error) {
    // 传输层失败：**不能**判为终态 —— 网络抖动不该让用户重新登录。
    throw new ProviderError({
      provider: 'codearts',
      retryable: true,
      message: `CodeArts 续期网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const text = await res.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  try {
    const candidate = JSON.parse(text) as unknown
    if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>
    }
  } catch {
    // 非 JSON（网关 HTML 错误页）：保持空对象，由下方按状态码归类。
  }

  const credentials = readRecord(parsed, 'credentials')
  const securityToken = readString(credentials, 'security_token')
  const errorCode = readString(parsed, 'error_code')
  const errorName = readString(parsed, 'error')

  /**
   * ⚠️ **`InvalidDPoPHeader` 必须先于「401/403 = 终态」被拦下，且判为可重试**。
   *
   * 参考项目为这条专门记了一次真实缺陷（`src/oauth.ts:124-141`）：把
   * `InvalidDPoPHeader` 当终态，会把**材料完好**的账号（refresh_token 还有
   * 十几天寿命、code_verifier 与 DPoP 私钥都在）一步标成「不可续期」，
   * 重启也不自愈，用户只能重新登录。
   *
   * 它说的是「**这次** proof 没通过校验」—— 时钟偏差让 `iat` 落在窗口外、
   * proof 被判重放、网关抖动，全都是**一次请求层面**的拒绝，
   * 与「refresh_token 还能不能用」无关（该错误实测以 HTTP 401 下发，
   * 故不能只看状态码）。
   *
   * 两边的代价不对称：判可重试最多再发一次 HTTP 请求；判终态则要人工重登。
   */
  if (errorName.includes('InvalidDPoPHeader')) {
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: res.status,
      retryable: true,
      // ⚠️ 文案里**刻意不出现**「重新登录」四个字：调用方按该子串判定终态
      //（同 `raccoon.ts:1245-1247` 记录的判据形态）。写成「无需重新登录」
      // 会被子串匹配**误判成终态**，正好把这条可重试的错误变成账号报废。
      message: `CodeArts 续期被拒（${errorName}：本次 DPoP proof 未通过校验，多为时钟偏差或重放判定），`
        + '将重试；凭据本身仍然有效，无需人工干预',
    })
  }

  // 终态判据**只认这两条**（见上方说明，`InvalidDPoPHeader` 已被上面的分支摘出）。
  if (errorName === 'invalid_grant' || errorCode.includes('ExpiredRefreshToken')) {
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: res.status,
      message: `CodeArts 登录态已过期（refresh_token 已失效：${errorName || errorCode}），请重新登录`,
    })
  }

  if (!res.ok || securityToken === '') {
    // 非终态的失败（5xx / 429 / 网关错误）属可重试。
    const detail = text.trim() === '' ? '(空响应体)' : text.slice(0, 200)
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `CodeArts 续期失败（HTTP ${res.status}）：${detail}`,
    })
  }

  // AK/SK 被轮换时用新值；未下发时保留旧的（它们是签名必需，丢了整份凭据就废了）。
  const nextAk = readString(credentials, 'access_key_id')
  const nextSk = readString(credentials, 'secret_access_key')
  const nextRefreshRaw = readString(parsed, 'refresh_token')
  // ⚠️ 服务端可能只回新的 access 三元组（不带新 refresh_token）——
  // 此时必须保留旧值，否则续期一次就把账号变成不可续期。
  const nextRefresh = nextRefreshRaw !== '' ? nextRefreshRaw : credential.refreshToken

  // 过期时间来自 `credentials.expiration`（ISO 串）；取不到则保留旧值，不编造。
  const expiration = readString(credentials, 'expiration')
  const parsedExpiry = expiration === '' ? Number.NaN : Date.parse(expiration)
  const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : credential.expiresAt

  return {
    // ⚠️ `{...credential}` 展开保留 uid / nickname / extras（ak、sk 之外的
    // code_verifier 与 dpop 私钥必须原样留着，否则**下一次**续期会失败）。
    ...credential,
    accessToken: securityToken,
    refreshToken: nextRefresh,
    expiresAt,
    extras: {
      ...credential.extras,
      ...(nextAk === '' ? {} : { ak: nextAk }),
      ...(nextSk === '' ? {} : { sk: nextSk }),
      [EXTRA_CODE_VERIFIER]: codeVerifier,
      [EXTRA_DPOP_JWK]: JSON.stringify(jwk),
    },
  }
}

// ── 新版浏览器 OAuth 登录（授权码 + PKCE + DPoP；粘贴回调） ──

/**
 * 新版 IAM OAuth 授权页。
 *
 * ⚠️ 与旧的 `CODEARTS_LOGIN_BASE`（devcloud ticket 流程）**完全不同**：
 * 旧流程的回调在华为侧会死循环，新版流程的 client_id 是 `codearts-agent`，
 * 回调固定为 `http://127.0.0.1:<port>/oauth/callback`。
 */
export const CODEARTS_OAUTH_PORTAL = 'https://codearts.huaweicloud.com/portal'
export const CODEARTS_OAUTH_REDIRECT_PATH = '/oauth/callback'
export const CODEARTS_OAUTH_PLUGIN_NAME = 'snap_AIIDE'
/** 参考实现 `client.go:45` 的 `PluginVersion`。 */
export const CODEARTS_OAUTH_PLUGIN_VERSION = '26.9.902'
/** 门户要求回调端口 ≥ 10000（`login.go:55`）。 */
export const CODEARTS_OAUTH_MIN_PORT = 10_000
/** 授权码登录会话的有效期（与旧 ticket 流程同量级）。 */
export const CODEARTS_OAUTH_STATE_TTL_MS = 10 * 60 * 1000

/** 一次浏览器登录发起后、**只应存在服务端**的材料。 */
export interface CodeArtsBrowserLoginStart {
  state: string
  authUrl: string
  port: number
  codeVerifier: string
  /** ES256 私钥 JWK（JSON 字符串）；必须与 verifier 一起持久化，不能回给前端。 */
  dpopPrivateKeyJwk: string
  expiresAt: number
}

/** 生成一个 [10000, 65535) 的回调端口。 */
function randomCallbackPort(): number {
  const value = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0
  return CODEARTS_OAUTH_MIN_PORT + (value % (65_535 - CODEARTS_OAUTH_MIN_PORT))
}

/** 生成 ES256（P-256）DPoP 私钥 JWK。 */
async function generateDpopPrivateJwk(): Promise<DpopPrivateJwk> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const exported = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey
  const jwk = asJwk(exported)
  if (jwk === undefined) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 浏览器登录失败：生成的 DPoP 私钥 JWK 形状不合法',
    })
  }
  return jwk
}

/**
 * 发起一次 CodeArts 浏览器登录（**不在服务端监听 127.0.0.1**）。
 *
 * 回调地址固定是 `http://127.0.0.1:<port>/oauth/callback`，因此浏览器完成
 * 登录后一定会停在「无法访问此网站」——**地址栏里的 URL 是完整的**。
 * 面板让用户把那条 URL 粘回来，由 Worker 用存好的 PKCE/DPoP 材料换凭据。
 *
 * ⚠️ `codeVerifier` / `dpopPrivateKeyJwk` **绝不能**出现在响应里：
 * 它们与授权码一起才能换到凭据，等同于「一次性账号登录态」。
 */
export async function startCodeArtsBrowserLogin(): Promise<CodeArtsBrowserLoginStart> {
  const codeVerifier = toHex(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  const codeChallenge = base64UrlEncode(new Uint8Array(digest))
  const dpopPrivateKeyJwk = JSON.stringify(await generateDpopPrivateJwk())
  const port = randomCallbackPort()
  const params = new URLSearchParams()
  params.set('theme', '2')
  params.set('locale', 'zh-cn')
  params.set('uri_scheme', CODEARTS_OAUTH_CLIENT_ID)
  params.set('client_id', CODEARTS_OAUTH_CLIENT_ID)
  params.set('port', String(port))
  params.set('code_challenge', codeChallenge)
  params.set('code_challenge_method', 'SHA-256')
  params.set('ticket_id', toHex(crypto.getRandomValues(new Uint8Array(32))))
  params.set('plugin-name', CODEARTS_OAUTH_PLUGIN_NAME)
  params.set('plugin-version', CODEARTS_OAUTH_PLUGIN_VERSION)
  return {
    state: toHex(crypto.getRandomValues(new Uint8Array(32))),
    authUrl: `${CODEARTS_OAUTH_PORTAL}/authorize?${params.toString()}`,
    port,
    codeVerifier,
    dpopPrivateKeyJwk,
    expiresAt: Date.now() + CODEARTS_OAUTH_STATE_TTL_MS,
  }
}

/**
 * 从用户粘贴的回调 URL（或裸授权码）里取 `code`。
 *
 * ⚠️ 只做字符串解析，**不对粘贴的 URL 发请求** —— 那会引入 SSRF。
 * 浏览器没监听时最终地址栏就是完整的 code URL；若用户复制的是第一跳
 *（只有 `secret` + `redirect`），提示他再复制最终那条。
 */
export function extractCodeArtsAuthorizationCode(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new ProviderError({ provider: 'codearts', message: '请粘贴登录完成后浏览器地址栏里的完整回调 URL' })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    // 允许用户直接粘贴裸授权码（有些浏览器会把 query 显示得很难复制）。
    if (/^[A-Za-z0-9._~-]{8,}$/.test(trimmed)) return trimmed
    throw new ProviderError({
      provider: 'codearts',
      message: '回调地址格式不对：请粘贴以 http://127.0.0.1: 开头的完整 URL，或直接粘贴授权码',
    })
  }
  const code = parsed.searchParams.get('code') ?? ''
  if (code !== '') return code
  if (parsed.searchParams.get('secret') !== null || parsed.searchParams.get('redirect') !== null) {
    throw new ProviderError({
      provider: 'codearts',
      message: '这是登录流程的第一跳（只有 secret/redirect）。请等浏览器跳到最终地址（含 code=）后，再复制那条 URL',
    })
  }
  const upstreamError = parsed.searchParams.get('error_description') ?? parsed.searchParams.get('error') ?? ''
  throw new ProviderError({
    provider: 'codearts',
    message: upstreamError === ''
      ? '回调 URL 里没有 code 参数，请重新完成一次登录'
      : `华为登录失败：${upstreamError}`,
  })
}

/** 浏览器登录换凭据的输入；全部来自服务端登录会话（不回前端）。 */
export interface CodeArtsAuthorizationExchangeInput {
  code: string
  codeVerifier: string
  dpopPrivateKeyJwk: string
  port: number
}

/** 换凭据测试时可注入 fetcher（生产不传，用全局 fetch）。 */
export interface CodeArtsAuthorizationExchangeOptions {
  fetcher?: typeof fetch
  signal?: AbortSignal
}

/** 用 STS 凭据查账号信息（best-effort；失败不影响凭据可用）。 */
async function fetchCallerIdentity(
  ak: string,
  sk: string,
  securityToken: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<{ id: string; name: string; domainId: string } | undefined> {
  const url = 'https://sts.cn-north-4.myhuaweicloud.com/v5/caller-identity'
  const signed = await signRequestHuawei(ak, sk, securityToken, 'GET', url, new Uint8Array())
  const res = await guardedFetcher(fetcher)(url, { method: 'GET', headers: signedHeadersToHeaders(signed), signal })
  if (!res.ok) return undefined
  const parsed = (await res.json()) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const root = parsed as Record<string, unknown>

  // ## 🔴 实测响应形状（2026-12-07，真实 STS 凭据）
  //
  // ```
  // {"account_id":"a63bd8…","principal_urn":"iam::a63bd8…:user:gao13395683360",
  //  "principal_id":"8afba8…"}
  // ```
  //
  // ⚠️ **没有 `user` 对象**！而原实现只读 `user.id` / `user.name` ——
  // 于是两个字段恒为空 ⇒ 昵称退化到写死的 `'CodeArts'`，
  // 表现为「华为账号名不显示」（用户 2026-12-07 报障）。
  //
  // ⇒ 用户名在 `principal_urn` 的**最后一段**（`…:user:<名字>`）。
  const urn = readString(root, 'principal_urn')
  const urnName = urn === '' ? '' : (urn.split(':').at(-1) ?? '')
  const user = readRecord(root, 'user')
  return {
    // 先用 `user` 形状（若上游将来改回），再退回实测字段。
    id: readString(user, 'id') || readString(root, 'principal_id'),
    name: readString(user, 'name') || urnName,
    domainId: readString(user, 'domain_id') || readString(root, 'account_id'),
  }
}

/**
 * 用授权码 + PKCE + DPoP 换 STS 凭据，并落成本项目的 `ProviderCredential`。
 *
 * 协议逐字对齐参考实现 `login.go:552-625`：
 * `POST https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens`
 * form: `client_id=codearts-agent&code=…&code_verifier=…&grant_type=authorization_code&redirect_uri=http://127.0.0.1:<port>/oauth/callback`
 * header: `DPoP: <ES256 JWS>`。
 */
export async function exchangeCodeArtsAuthorizationCode(
  input: CodeArtsAuthorizationExchangeInput,
  options: CodeArtsAuthorizationExchangeOptions = {},
): Promise<ProviderCredential> {
  const jwk = asJwk(input.dpopPrivateKeyJwk)
  if (jwk === undefined) {
    throw new ProviderError({
      provider: 'codearts',
      message: 'CodeArts 登录会话里的 DPoP 私钥已损坏，请重新发起浏览器登录',
    })
  }
  if (!Number.isInteger(input.port) || input.port < CODEARTS_OAUTH_MIN_PORT) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts 登录会话里的回调端口不合法（${input.port}），请重新发起浏览器登录`,
    })
  }
  const fetcher = options.fetcher ?? fetch
  const timeout = AbortSignal.timeout(60_000)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

  let dpop: string
  try {
    dpop = await signDpopJws(jwk, 'POST', CODEARTS_STS_TOKEN_ENDPOINT)
  } catch (error) {
    throw new ProviderError({
      provider: 'codearts',
      message: `CodeArts DPoP 签名失败（登录会话里的私钥可能损坏）：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const form = new URLSearchParams({
    client_id: CODEARTS_OAUTH_CLIENT_ID,
    code: input.code,
    code_verifier: input.codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: `http://127.0.0.1:${input.port}${CODEARTS_OAUTH_REDIRECT_PATH}`,
  })

  let res: Response
  try {
    res = await guardedFetcher(fetcher)(CODEARTS_STS_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { DPoP: dpop, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal,
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'codearts',
      retryable: true,
      message: `CodeArts 授权码换取凭据网络失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const text = await res.text().catch(() => '')
  let parsed: Record<string, unknown> = {}
  try {
    const candidate = JSON.parse(text) as unknown
    if (typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)) {
      parsed = candidate as Record<string, unknown>
    }
  } catch {
    // 非 JSON（网关 HTML 错误页）：保持空对象，由下方按状态码归类。
  }
  const result = readRecord(parsed, 'result')
  const topCredentials = readRecord(parsed, 'credentials')
  const credentials = Object.keys(topCredentials).length > 0
    ? topCredentials
    : readRecord(result, 'credentials')
  const ak = readString(credentials, 'access_key_id')
  const sk = readString(credentials, 'secret_access_key')
  const securityToken = readString(credentials, 'security_token')
  const refreshToken = readString(parsed, 'refresh_token') || readString(result, 'refresh_token')
  if (!res.ok || ak === '' || sk === '' || securityToken === '') {
    const code = readString(parsed, 'error') || readString(parsed, 'error_code')
    const desc = readString(parsed, 'error_description') || readString(parsed, 'error_msg')
    const detail = [code, desc].filter((part) => part !== '').join('：')
    throw new ProviderError({
      provider: 'codearts',
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
      message: `CodeArts 授权码换取凭据失败（HTTP ${res.status}）：${detail || text.trim().slice(0, 300) || '(空响应)'}`,
    })
  }

  const expiresAt = pickExpiresAt(credentials)
  let uid = `ak:${ak}`
  let nickname = 'CodeArts'
  try {
    const identity = await fetchCallerIdentity(ak, sk, securityToken, fetcher, signal)
    if (identity !== undefined) {
      if (identity.domainId !== '' || identity.id !== '') uid = identity.domainId || identity.id
      if (identity.name !== '') nickname = identity.name
    }
  } catch {
    // best-effort：账号信息查不到时仍用 AK 作为稳定 uid，不影响对话。
  }

  return {
    provider: 'codearts',
    uid,
    accessToken: securityToken,
    refreshToken,
    expiresAt,
    nickname,
    extras: {
      ak,
      sk,
      [EXTRA_CODE_VERIFIER]: input.codeVerifier,
      [EXTRA_DPOP_JWK]: JSON.stringify(jwk),
      realm: 'cn',
    },
  }
}

// ── 供应商实例 ──

/**
 * 从 `refresh_token`（华为 STS 下发的 JWT）里解出**真实 IAM 用户名**。
 *
 * ## 为什么需要它（真实缺陷，2026-12-13）
 *
 * 面板上两个 CodeArts 账号显示成 `hw096607406603087` / `hw030235993343877`
 * —— 那是 IAM **主体 id**，多个账号排在一起分不清谁是谁。
 *
 * 依据参考项目 `codearts-identity.ts` 的实测（2026-11-12）：
 *
 * > 名字其实**一直在凭据里**：华为 STS 的 `refresh_token` 是 JWT，载荷带一个
 * > **内嵌 base64 JSON** 字段 `user_profile`：
 * > ```
 * > { "exp": …, "type": "refreshToken",
 * >   "user_profile": "<base64 JSON>", "client_id": "codearts-agent", … }
 * > // 解出来的 user_profile
 * > { "account_name": "alice", "principal_urn": "iam::…:user:alice", … }
 * > ```
 *
 * 参考项目还**逐端点排除**了「调接口取名字」这条路（`/snap-manager/v1/statistics/plugin`
 * 等都没有用户名字段）⇒ 走 JWT 是唯一可行且**零网络请求**的方式。
 *
 * ⚠️ 失败一律返回 `undefined`（名字只是展示信息，绝不能影响登录）。
 */
export function codeartsNameFromRefreshToken(refreshToken: string): string | undefined {
  const parts = refreshToken.trim().split('.')
  if (parts.length !== 3) return undefined
  const payload = parts[1]
  if (payload === undefined || payload.length === 0) return undefined
  try {
    // base64url → base64 → 二进制 → UTF-8
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const claims = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>

    // `user_profile` 是**内嵌的 base64 JSON**（不是对象）—— 参考项目明确标注。
    const profileRaw = claims.user_profile
    let profile: Record<string, unknown> | undefined
    if (typeof profileRaw === 'string' && profileRaw !== '') {
      const inner = profileRaw.replace(/-/g, '+').replace(/_/g, '/')
      const innerPadded = inner + '='.repeat((4 - (inner.length % 4)) % 4)
      const innerBinary = atob(innerPadded)
      const innerBytes = new Uint8Array(innerBinary.length)
      for (let i = 0; i < innerBinary.length; i += 1) innerBytes[i] = innerBinary.charCodeAt(i)
      profile = JSON.parse(new TextDecoder().decode(innerBytes)) as Record<string, unknown>
    } else if (profileRaw !== null && typeof profileRaw === 'object') {
      // 兼容「已经是对象」的形态（上游将来可能改）
      profile = profileRaw as Record<string, unknown>
    }
    if (profile === undefined) return undefined

    for (const key of ['account_name', 'accountName', 'user_name', 'userName']) {
      const value = profile[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    // 兜底：从 principal_urn 末段取（`iam::…:user:alice` → `alice`）
    const urn = profile.principal_urn
    if (typeof urn === 'string') {
      const tail = urn.slice(urn.lastIndexOf(':') + 1).trim()
      if (tail !== '') return tail
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 读一次 CodeArts 账号展示名（纯本地解析，**不发网络请求**）。 */
export function fetchCodeartsNickname(credential: ProviderCredential): string | undefined {
  return codeartsNameFromRefreshToken(credential.refreshToken)
}

export const codeartsProvider: Provider = {
  /**
   * 对象判别式：CodeArts 用 **AK/SK 签名**，字段与其它家完全不重叠。
   *
   * 有 `access_key_id` + `secret_access_key` 就一定是它。
   */
  matchesShape(input) {
    // ① 本项目扁平形 / 华为 IAM `result` 形：snake_case 或 camelCase 的 AK/SK 对。
    if (
      typeof input['access_key_id'] === 'string'
      && typeof input['secret_access_key'] === 'string'
    ) return true
    // ② CodeArts2API 导出的 session JSON：`accessKey` / `secretKey` / `securitytoken`
    // 放在顶层。若不认它，自动识别会跳过 codearts，最终被 buddy 兜底抢走。
    return (
      typeof input['accessKey'] === 'string'
      && typeof input['secretKey'] === 'string'
      && (typeof input['securitytoken'] === 'string' || typeof input['securityToken'] === 'string')
    )
  },
  id: 'codearts',
  name: 'CodeArts（华为云码道）',
  capabilities: {
    /**
     * ✅ **可用：新版 IAM OAuth（授权码 + PKCE + DPoP）**。
     *
     * ## 旧 ticket 流程确实不可用（历史结论）
     *
     * 旧的 `auth_callback_url` + `doer/redirect` 链路在华为侧会死循环，
     * 且回调只认 `127.0.0.1` —— 这条老路**仍然不可用**。
     *
     * ## 新流程为什么不需要 Worker 监听本机端口
     *
     * 新版 `client_id=codearts-agent` 的授权页会把浏览器 307 到
     * `http://127.0.0.1:<port>/oauth/callback`。Worker 当然收不到这个请求，
     * 但**浏览器地址栏里会保留完整的 `?code=…` URL**：
     *
     * 1. 面板发起登录，Worker 生成 PKCE verifier + DPoP 私钥，只存在登录会话里；
     * 2. 用户在自己的浏览器完成华为登录，浏览器跳到本机回调（页面打不开）；
     * 3. 用户把地址栏里的完整 URL 粘回面板；
     * 4. Worker 用授权码 + 存好的 verifier/DPoP 私钥换 STS 凭据。
     *
     * ⚠️ 换到的凭据含 `refresh_token` / `code_verifier` / DPoP 私钥，
     * 因此**登录后仍可自动续期**，不是只能活 2 小时。
     */
    login: true,
    listModels: true,
    chat: true,
    balance: true,
    checkin: true,
  },
  parseCredential,
  listModels,
  chat,
  balance,
  checkin,
  /**
   * ✅ **可静默续期**：`POST https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens`
   * （OAuth2 `grant_type=refresh_token` + DPoP proof，完整说明见 {@link refresh}）。
   *
   * 为什么必须有它（实测踩到）：本地 CODEARTS 凭据的 `expires_at` 是 ISO 串且
   * **已经过期**，于是所有签名请求 401 `APIG.0301`；而凭据里的 `refresh_token`、
   * `code_verifier`、`dpop_private_key_jwk` 三样齐全、还能用。
   *
   * ⚠️ 与别家不同的是**续期材料**：DPoP 私钥与 PKCE verifier 现在存于
   * `extras`（旧凭据没有这两项 → 只能重新登录，见 {@link parseCredential}）。
   */
  refresh,
  /**
   * 用 `GET /v5/caller-identity` 查真实账号名（**导入路径补昵称用**）。
   *
   * ⚠️ 为什么单独有这个（真实缺陷，2026-12-07）：`parseCredential` 是**同步**的，
   * 无法联网，故「粘贴凭据导入」的账号永远拿不到真名 —— 线上两个华为账号
   * 昵称都是写死的 `'CodeArts'`。登录（OAuth）那条路能查，因为它本身就是异步的。
   *
   * ⚠️ 失败一律返回 `undefined`（**不抛**）：昵称只影响展示，查不到就保留
   * parseCredential 解析出的值，绝不能让导入失败。
   */
  async resolveNickname(credential: ProviderCredential, signal: AbortSignal) {
    const ak = credential.extras['ak'] ?? ''
    const sk = credential.extras['sk'] ?? ''
    if (ak === '' || sk === '') return undefined
    try {
      const identity = await fetchCallerIdentity(
        ak,
        sk,
        credential.accessToken,
        fetch,
        signal,
      )
      // `name` 为空说明上游没给（或形状又变了）—— 返回 undefined 让调用方保留原值。
      return identity !== undefined && identity.name !== '' ? identity.name : undefined
    } catch {
      return undefined
    }
  },
  /**
   * 换号判据：429（限流）与 402（额度耗尽）值得换号；
   * **401/403 也值得换号** —— CodeArts 经 APIG 网关鉴权，SecurityToken
   * 被提前吊销或 AK 无权限时正是这两个状态码，另一个账号可能仍有效
   * （`llm-adapter.ts:435-447` 的 `isAuthError` 即按 401/403 识别鉴权失败）。
   */
  /**
   * 是否该换号重试。
   *
   * ⚠️ **`TM.00001041`（并发会话数已达上限）必须算进来**。
   * 它是**账户级的瞬时并发限制**（HTTP **400**，不是 429），
   * 与账号本身是否健康无关 —— 若当成普通失败，会把一个好账号
   * 打进熔断冷却，而真实情况只是「同时开着的会话满了」。
   *
   * ⚠️ 参考实现的做法是**轮询排队状态端点**直到放行
   *（`llm-adapter.ts:268-278` 的 `QUEUE_STATUS_BASE`，最多 30 分钟）。
   * 本项目**不做**这个轮询：Workers 单次调用只有 10ms CPU，
   * 在请求内空等 10 秒 × N 次既超预算又占着连接。
   * 改为**换号**（其它账号可能还有余量）+ 如实把原因告诉调用方。
   */
  shouldRotate(status: number, detail?: string): boolean {
    if (status === 429 || status === 402 || status === 401 || status === 403) return true
    if (status === 400 && detail !== undefined) {
      // ① 并发会话满（瞬时，与账号健康无关）—— 见上方注释。
      if (/TM\.00001041|并发会话|peak\s+usage|try\s+again\s+after|high\s+demand|too\s+many\s+requests/i.test(detail)) {
        return true
      }
      // ② **积分耗尽** —— 必须换号（另一个账号可能还有余额）。
      //
      // ## 🔴 缺这一条会让「换号」整块**静默失效**（真实缺陷）
      //
      // 实测（参考实现 2026-11-15，2 账号 × 6 模型逐格直连 snap-access）：
      // 积分耗尽回的是 **HTTP 400** + `{"error_code":"TM.00001050","error_msg":"您的积分已耗尽…"}`
      // —— 既不是 429 也不是 402。
      //
      // 而本函数此前对 400 只认 `TM.00001041` ⇒ 积分耗尽落进 `return false`
      // ⇒ `gateway` 既不换号、也不写模型级冷却 ⇒ 用户看到「积分用完了却不会切账号」。
      //
      // ⚠️⚠️ **必须按完整码值匹配，不能按词干**：`TM.00001050`（积分耗尽）
      // 与 `TM.000010051`（无权调用该模型）**共享 9 字符词干 `TM.000010`** 后分叉，
      // 且两码**在同一批请求里同时出现**（同一账号 `glm-5.2` 回 `1051`、
      // `glm-5.3` 回 `1050`）。
      // 按词干匹配会把「无权限」判成「没钱」⇒ 对一个永远不会有积分的模型
      // 把整池账号轮一遍并全部沉底 —— **比不换号更糟**。
      //
      // ⇒ 故这里用 `\b` 界的完整码 + 中文文案两条腿（上游可能改码，文案是兜底）。
      if (/(?:^|[^0-9])TM\.00001050(?:[^0-9]|$)/.test(detail)) return true
      if (/积分已耗尽|积分耗尽|额度用尽|余额不足|insufficient\s+quota|credit\s+exhausted/i.test(detail)) {
        return true
      }
    }
    return false
  },
}
