/**
 * 上游 HTTP 客户端与**错误分类**（决定「换号」还是「罚号」）。
 *
 * ## 这个模块为什么关键
 *
 * Go 侧有 13 种 `ErrKind`、12 层判定优先级（`internal/upstream/client.go:489-596`）。
 * 分类错误的后果是不对称的：
 * - 把「临时限流」当「账号死亡」→ **误杀健康账号**（Go 侧真实事故：
 *   13 个 disabled 号 refresh 全部成功，全是历史误判的受害者）；
 * - 把「账号死亡」当「临时限流」→ 反复打无效号，放大风控。
 *
 * ## 两条必须守住的判据（来自实测）
 *
 * 1. **WAF 判据只看 `403 + 无业务信封`**（`client.go:337-340`）。
 *    实测 APISIX 对「缺凭据」回的是 **401**，web 域甚至回 **302** ——
 *    把 401/302 也当 WAF 会产生**假警报**（本项目出口验证探针就踩过这个坑）。
 * 2. **12153 单次不算死亡**：连续 3 次才禁用（`state.go:27-40`）。
 */

import type { HeaderMap } from './headers.js'
import { credentialFetch } from '../providers/outbound.js'

/** 上游业务信封（所有端点统一形态）。 */
export interface Envelope<T = unknown> {
  code: number
  msg: string
  data?: T
}

/**
 * 错误类别。
 *
 * ⚠️ 命名与 Go 的 `ErrKind` 有意保持可对照（便于查 Go 侧注释），
 * 但只保留第一版需要的子集（AGENTS.md §3.2 的范围裁剪）。
 */
export type ErrorKind =
  | 'network' // 网络层失败（连接重置/DNS/TLS）—— 可重试，不罚号
  | 'server' // 上游 5xx —— 可重试，喂熔断
  | 'rate_limited' // 429 / 6004 —— 换号 + 冷却；6004 是**模型级**
  | 'model_unavailable' // 11102：该后端无此模型 —— (账号,模型) 负缓存
  | 'credit_exhausted' // 402 / 14018 —— 硬冷却至次日 04:00
  | 'waf_blocked' // HTTP 403 且无业务信封 —— **可能是 IP 级**（会触发 IP 级判定）
  /**
   * **渠道指纹**被上游拒绝（业务码 `11128`，`unapproved channel`）。
   *
   * ⚠️ 与 `waf_blocked` 的**关键区别**（实测缺陷：我一度把两者混为一类）：
   * - `waf_blocked` 是 **HTTP 403 + 无业务信封** —— 典型的 WAF 拦截形态，
   *   有可能是**出口 IP 级**（多个账号会同时命中）⇒ 需要 IP 级判定；
   * - `channel_blocked` 是**正常的业务码响应**（`{"code":11128,...}`），
   *   只说明**这个请求的指纹**不被认可 —— **与出口 IP、与账号都无关**。
   *
   * ⇒ 混为一类会导致：每个账号的 11128 都被记成「IP 级 403 命中」，
   * 很快凑够阈值 ⇒ **误报「出口 IP 被 WAF 拦截」并全局停服**。
   *（`WAF_IP_THRESHOLD = 2`，而用户有 3 个账号，极易触发。）
   */
  | 'channel_blocked'
  | 'request_illegal' // 11140 —— 强信号，直接禁用账号
  | 'session_dead' // 12153 —— **连续 3 次**才禁用
  | 'context_exceeded' // 11115 —— 不罚号、不轮转
  | 'image_invalid' // 11135 —— 不罚号、不轮转
  | 'content_filtered' // 内容审查 —— 不罚号、不轮转（换号重放同样内容无意义）
  | 'invalid_request' // 参数类确定性错误 —— 不罚号、不轮转
  | 'auth_error' // 401 —— 续期凭据后重试
  | 'not_found' // 404 —— 路径不存在（可能需换 fallback 路径）
  | 'already_done' // 幂等命中（如签到 10001）—— 视为成功
  | 'unsupported' // 能力不支持（如 workbuddy 无签到）—— 跳过，不算失败
  | 'unknown'

/** 上游错误。`detail` 保留**原文片段**，便于定位（AGENTS.md §7.2 禁止静默失败）。 */
export class UpstreamError extends Error {
  readonly kind: ErrorKind
  readonly httpStatus: number
  readonly code: number | undefined
  readonly detail: string

  constructor(input: {
    kind: ErrorKind
    httpStatus: number
    code?: number
    message: string
    detail: string
  }) {
    super(input.message)
    this.name = 'UpstreamError'
    this.kind = input.kind
    this.httpStatus = input.httpStatus
    this.code = input.code
    this.detail = input.detail
  }
}

/** 已知业务码 → 错误类别。数值来自 Go 侧实测。 */
const CODE_KIND: Record<number, ErrorKind> = {
  6004: 'rate_limited',
  11102: 'model_unavailable',
  14018: 'credit_exhausted',
  14017: 'rate_limited',
  11140: 'request_illegal',
  12153: 'session_dead',
  11115: 'context_exceeded',
  11135: 'image_invalid',
  // ⚠️ **11128 不是 `request_illegal`**（实测缺陷，用户报「账号是好的但就是用不了」）。
  //
  // 上游原文：`Illegal API invocation from an unapproved channel` /
  // `The request was blocked by security policy.`
  //
  // 关键区别：
  // - `11140`（真正的 request_illegal）是**这个账号发了非法请求** ⇒ 该罚账号；
  // - `11128` 是**请求的渠道指纹不被认可** ⇒ 与账号无关，罚账号是错的。
  //
  // ⚠️ 而且 11128 还是上游**反探测机制自身的错误码**（AGENTS.md §6.6）：
  // 请求体里出现裸 `11128` 就会触发它。也就是说这个码**既表示拦截、又是拦截条件**。
  //
  // ⚠️ 归类为 **`channel_blocked`（不是 `waf_blocked`）**：
  // 两者都要「软冷却 + 不换号」，但 `waf_blocked` 还会触发**IP 级判定**
  //（`noteWaf`）—— 而 11128 与出口 IP **无关**，用它触发 IP 判定会**误报全局封锁**。
  // 这正是「有的软件能用、有的不能」的原因：凑够 2 个账号就整体停服 60 秒。
  11128: 'channel_blocked',
  // 幂等命中：签到已领（视为成功）
  10001: 'already_done',
  1001: 'already_done',
  14051: 'already_done',
}

/** 判定响应体是否为「业务信封」形态。 */
export function parseEnvelope(text: string): Envelope | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const value = JSON.parse(trimmed) as unknown
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    const obj = value as Record<string, unknown>
    const raw = obj.code
    const code = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
    if (!Number.isFinite(code)) return undefined
    return {
      code,
      msg: typeof obj.msg === 'string' ? obj.msg : '',
      data: obj.data,
    }
  } catch {
    return undefined
  }
}

/**
 * WAF 判据：**HTTP 403 且响应体无业务信封**。
 *
 * ⚠️ 逐字照抄 Go 的 `IsWafBlocked`（`client.go:337-340`）。
 * 两个最容易被误加的判据：
 * - **401 不是 WAF**（实测 APISIX 对缺 Authorization 就是 401）；
 * - **302 不是 WAF**（web 域 `/console/account` 对未授权回 302 跳登录）。
 * 把它们当 WAF 会让「凭据过期」看起来像「IP 被封」，排查方向完全错。
 */
export function isWafBlocked(httpStatus: number, bodyText: string): boolean {
  return httpStatus === 403 && parseEnvelope(bodyText) === undefined
}

/**
 * 分类一次响应。
 *
 * 判定顺序即语义（PR4 修正：业务语义优先于泛化状态码）：
 * 1. 已知业务码（信封 code）—— 5xx/403 里的额度、审查、参数错误先认出来；
 * 2. 文案语义（额度/限流/审查/上下文/图片/参数/鉴权/模型不存在）——
 *    各家把同一语义塞进 400/403/5xx 的情况都存在，先判 5xx 会把
 *    「额度耗尽」误记成上游故障、「403 额度」误触发续期；
 * 3. WAF（403 无信封且无上述语义）；
 * 4. 5xx → `server`；
 * 5. 其余按状态码粗分；400/422 的未知错误按确定性参数错误处理
 *    （不换号重放），provider 专有可重试语义由文案判据或决策表的
 *    provider 提示兜底（仅对 unknown 生效）。
 */
export function classify(httpStatus: number, bodyText: string): { kind: ErrorKind; code?: number; msg: string } {
  const envelope = parseEnvelope(bodyText)
  const envelopeMsg = envelope?.msg ?? ''

  // ── 1. 已知业务码优先（哪怕 HTTP 是 403/5xx） ──
  if (envelope !== undefined) {
    const mapped = CODE_KIND[envelope.code]
    if (mapped !== undefined) return { kind: mapped, code: envelope.code, msg: envelopeMsg }
    if (envelope.code === 0) return { kind: 'unknown', code: 0, msg: envelopeMsg }
  }

  // ── 2. 文案语义（信封 msg 与正文一起看） ──
  const semantic = classifyByText(`${envelopeMsg}\n${bodyText}`)
  if (semantic !== undefined) {
    return { kind: semantic, ...(envelope === undefined ? {} : { code: envelope.code }), msg: envelopeMsg || extractErrorMessage(bodyText) }
  }

  // ── 3. WAF：403 无信封且无明确语义 ──
  if (isWafBlocked(httpStatus, bodyText)) {
    return { kind: 'waf_blocked', msg: 'WAF blocked (403 without business envelope)' }
  }

  // ── 4. 5xx ──
  if (httpStatus >= 500) {
    return { kind: 'server', ...(envelope === undefined ? {} : { code: envelope.code }), msg: envelopeMsg || `upstream ${httpStatus}` }
  }

  // ── 5. 状态码粗分 ──
  if (httpStatus === 429) return { kind: 'rate_limited', msg: envelopeMsg || 'upstream 429' }
  if (httpStatus === 402) return { kind: 'credit_exhausted', msg: envelopeMsg || 'upstream 402' }
  if (httpStatus === 401) return { kind: 'auth_error', msg: envelopeMsg || 'upstream 401' }
  if (httpStatus === 403) return { kind: 'auth_error', msg: envelopeMsg || 'upstream 403' }
  if (httpStatus === 404) return { kind: 'not_found', msg: envelopeMsg || 'upstream 404' }
  if (httpStatus === 400 || httpStatus === 422) {
    return { kind: 'invalid_request', ...(envelope === undefined ? {} : { code: envelope.code }), msg: envelopeMsg || extractErrorMessage(bodyText) || `upstream ${httpStatus}` }
  }
  if (httpStatus >= 400) return { kind: 'unknown', msg: envelopeMsg || `upstream ${httpStatus}` }
  return { kind: 'unknown', msg: envelopeMsg || `unexpected status ${httpStatus}` }
}

/** 从常见错误体形状里抽一句可读文案（抽不到返回空串）。 */
function extractErrorMessage(bodyText: string): string {
  const trimmed = bodyText.trim()
  if (!trimmed.startsWith('{')) return ''
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>
    const err = obj.error
    if (err !== null && typeof err === 'object') {
      const m = (err as Record<string, unknown>).message
      if (typeof m === 'string') return m
    }
    for (const key of ['message', 'msg', 'error_msg', 'detail']) {
      const v = obj[key]
      if (typeof v === 'string' && v !== '') return v
    }
  } catch { /* 非 JSON：无文案 */ }
  return ''
}

/**
 * 按文案语义分类（各家错误形状不统一时的共同判据）。
 *
 * ⚠️ 顺序敏感：额度/限流/审查/上下文这类「换号或不换号结论明确」的
 * 语义必须排在泛化的 invalid/auth 之前；`security policy` 单独出现
 * 是渠道拦截（11128 同族），不能误判成内容审查。
 */
function classifyByText(text: string): ErrorKind | undefined {
  const lower = text.toLowerCase()
  if (lower.trim() === '') return undefined
  if (isAnthropicStyleQuota(text)
    || /积分已耗尽|积分不足|额度已用尽|额度耗尽|余额不足|insufficient (?:balance|quota|credit|funds)|quota (?:exceeded|exhausted)|credit balance is too low/.test(lower)) {
    return 'credit_exhausted'
  }
  if (/content[_ -]?filter|content[_ -]?policy (?:violation|blocked)|moderation|敏感词|内容审查|违规内容|内容违规|不合规内容|prompt (?:was )?blocked|response (?:was )?blocked by (?:content|safety)/.test(lower)) {
    return 'content_filtered'
  }
  if (/context[_ -]?(?:length|window|exceeded)|maximum context|上下文(?:超限|过长|超出)|token limit exceeded|too many tokens|input is too long/.test(lower)) {
    return 'context_exceeded'
  }
  if (/image[_ -]?(?:invalid|unsupported|too large)|invalid image|图片(?:无效|不支持|过大|格式)/.test(lower)) {
    return 'image_invalid'
  }
  if (/unapproved channel|11128|blocked by security policy|security policy/.test(lower)) return 'channel_blocked'
  if (/rate[_ -]?limit|too many requests|请求过于频繁|并发会话|concurrency limit|tm\.00001041|peak usage|high demand/.test(lower)) {
    return 'rate_limited'
  }
  if (/model[_ -]?(?:not[_ -]?found|unavailable|not registered)|no such model|模型(?:不存在|不可用|未注册)|无权调用该模型|service info not found/.test(lower)) {
    return 'model_unavailable'
  }
  if (/invalid[_ -]?(?:request|parameter|argument)|parameter (?:error|invalid)|参数(?:错误|不合法|无效)|validation error|unsupported parameter/.test(lower)) {
    return 'invalid_request'
  }
  if (/unauthor|invalid[\\W_]+(?:\\w+[\\W_]+){0,2}?token|token[\\W_]+(?:\\w+[\\W_]+){0,2}?expir|security token has expired|apig\.0602|authorization_verify_error|登录失效|凭据(?:已)?过期/.test(lower)) {
    return 'auth_error'
  }
  return undefined
}

/** 惩罚维度（与账号池 applyFailure 的 kind 对齐）。 */
export type PunishmentDimension = 'soft' | 'hard' | 'breaker' | 'degrade' | 'session_dead' | 'model'

/** 错误发生的阶段（决定「可能已受理」时是否还能重放）。 */
export type ErrorPhase = 'response' | 'network' | 'header_timeout' | 'stream'

export interface ErrorDecisionInput {
  kind: ErrorKind
  httpStatus?: number
  phase?: ErrorPhase
  /** provider 专有判据的提示（仅对 unknown 生效，确定性错误不可被它翻案）。 */
  providerRotateHint?: boolean
  /** 上游明示的等待时长（Retry-After 头 / 正文解析），毫秒。 */
  retryAfterMs?: number
  /** 网络错误文案（区分连接未建立 vs 可能已受理）。 */
  message?: string
}

export interface ErrorDecision {
  /** 是否换号/换渠道重试。 */
  rotate: boolean
  /** 是否罚账号。 */
  punish: boolean
  dimension: PunishmentDimension
  /** 返回给客户端的 HTTP 状态码（轮转耗尽或不轮转时）。 */
  clientStatus: number
  /** 限流/额度类给客户端的 Retry-After（毫秒）。 */
  retryAfterMs?: number
  /** 请求可能已被上游受理（重放有重复生成/计费风险）。 */
  acceptedUnknown: boolean
}

/**
 * 🔴 **单一换号决策表**（PR4）：所有路径只消费它，不再各自判据。
 *
 * 此前有三套判据并存且互相矛盾：`shouldRotate/shouldPunish`（本文件）、
 * `mapErrorToPunishment/clientStatusFor`（server.ts）、各 provider 的
 * `shouldRotate`。后果是确定性错误（参数/上下文/图片）在 provider 路径
 * 被无条件 `continue` 打满 4 个账号、网络错误在 buddy 路径无条件换号、
 * 超时（可能已受理）也被重放造成重复生成。
 *
 * 原则：
 * - 仅明确未受理/明确可重试（限流、额度、模型不可用、5xx、鉴权、session 死亡）换号；
 * - 确定性客户端错误（参数、上下文、图片、内容审查）不换号不罚号，直接回 400；
 * - 可能已受理（等响应头超时、连接重置）不盲目重放；
 * - provider 提示只对 unknown 生效 —— 它表达的是「这家专有的可重试语义」，
 *   不能把参数错误翻案成换号（trae 的 shouldRotate 对 400 一律 true 就是反例）。
 */
export function decideError(input: ErrorDecisionInput): ErrorDecision {
  const { kind } = input
  const base = { acceptedUnknown: false }
  switch (kind) {
    case 'rate_limited':
      return { ...base, rotate: true, punish: true, dimension: 'soft', clientStatus: 429, retryAfterMs: input.retryAfterMs ?? 60_000 }
    case 'credit_exhausted':
      return { ...base, rotate: true, punish: true, dimension: 'hard', clientStatus: 429, retryAfterMs: input.retryAfterMs ?? 3_600_000 }
    case 'model_unavailable':
      return { ...base, rotate: true, punish: true, dimension: 'model', clientStatus: 404 }
    case 'session_dead':
      return { ...base, rotate: true, punish: true, dimension: 'session_dead', clientStatus: 502 }
    case 'server':
      return { ...base, rotate: true, punish: true, dimension: 'breaker', clientStatus: 502 }
    case 'auth_error':
      // 上游凭据问题不是客户端的错：不回 401（那会让客户端以为自己的 key 坏了）
      return { ...base, rotate: true, punish: false, dimension: 'soft', clientStatus: 502 }
    case 'waf_blocked':
      return { ...base, rotate: false, punish: true, dimension: 'soft', clientStatus: 503, retryAfterMs: input.retryAfterMs ?? 60_000 }
    case 'channel_blocked':
      return { ...base, rotate: false, punish: false, dimension: 'soft', clientStatus: 502 }
    case 'request_illegal':
      return { ...base, rotate: false, punish: true, dimension: 'breaker', clientStatus: 502 }
    case 'context_exceeded':
    case 'image_invalid':
    case 'content_filtered':
    case 'invalid_request':
      return { ...base, rotate: false, punish: false, dimension: 'soft', clientStatus: 400 }
    case 'network': {
      // 等响应头超时：请求已发出、上游可能正在生成 ⇒ 不重放，软冷却退避
      if (input.phase === 'header_timeout') {
        return { rotate: false, punish: true, dimension: 'soft', clientStatus: 504, retryAfterMs: input.retryAfterMs ?? 30_000, acceptedUnknown: true }
      }
      // 连接根本没建立（DNS/拒绝连接）：明确未受理，换号安全
      const msg = (input.message ?? '').toLowerCase()
      if (/enotfound|eai_again|dns|econnrefused|connection refused|connect.*(?:failed|error)|network is unreachable/.test(msg)) {
        return { ...base, rotate: true, punish: false, dimension: 'soft', clientStatus: 502 }
      }
      // 其余网络中断（重置/超时/半开）：可能已受理，不盲目重放、不罚号
      return { rotate: false, punish: false, dimension: 'soft', clientStatus: 502, acceptedUnknown: true }
    }
    case 'not_found':
      return { ...base, rotate: false, punish: false, dimension: 'soft', clientStatus: 502 }
    case 'already_done':
    case 'unsupported':
      return { ...base, rotate: false, punish: false, dimension: 'soft', clientStatus: 502 }
    case 'unknown':
      return {
        ...base,
        rotate: input.providerRotateHint === true,
        punish: false,
        dimension: 'soft',
        clientStatus: 502,
      }
  }
}

/** 该错误类别是否「值得换号重试」（决策表的兼容包装）。 */
export function shouldRotate(kind: ErrorKind): boolean {
  return decideError({ kind }).rotate
}

/**
 * Anthropic 风格错误体里的额度判据。
 *
 * ## 为什么必须有它（真实缺陷，2026-12-13）
 *
 * 用户反馈「中国的 MiniMax 模型一调用就限流，明明根本没用过」。
 *
 * 实测那次的真实报文是：
 * ```
 * http=402  insufficient_balance_error: insufficient balance (1008)
 * ```
 * 而 `classify` 只认两种信封形状（`{code,msg}` 业务信封、或纯 HTTP 状态码）。
 * Anthropic Messages 形态的 `{"type":"error","error":{"type":"…","message":"…"}}`
 * **两样都不匹配** ⇒ 落进 `unknown`。
 *
 * 于是 402 那条分支虽然把账号冷却了，但**分类是错的**：`unknown` 不换号、
 * 也不给用户「去充值」的指引，最终表现为「一调用就说限流」。
 *
 * ## 判据（照参考项目 `minimax-adapter.ts` 的实测表）
 *
 * - `error.type` **包含** `insufficient_balance` / `insufficient_quota` /
 *   `insufficient_credit` / `billing_error`；
 * - 或正文含 `insufficient` 且**同时**出现钱相关词（point/credit/balance/quota）
 *   —— 单看 `insufficient` 会误伤 `insufficient permissions`；
 * - 或明确短语（`credit balance is too low` 等，它们不含 `insufficient`）。
 */
export function isAnthropicStyleQuota(bodyText: string): boolean {
  const text = bodyText.toLowerCase()
  if (text === '') return false
  for (const marker of [
    'insufficient_balance',
    'insufficient_quota',
    'insufficient_credit',
    'insufficient_credits',
    'billing_error',
  ]) {
    if (text.includes(marker)) return true
  }
  const moneyWords = ['point', 'credit', 'balance', 'quota']
  if (text.includes('insufficient') && moneyWords.some((w) => text.includes(w))) return true
  for (const phrase of [
    'credit balance is too low',
    'insufficient funds',
    'exceeded your current quota',
    'quota exceeded',
    '余额不足',
    '积分不足',
    '额度不足',
  ]) {
    if (text.includes(phrase)) return true
  }
  return false
}

/** 该错误类别是否应当「罚账号」（决策表的兼容包装）。 */
export function shouldPunish(kind: ErrorKind): boolean {
  return decideError({ kind }).punish
}

/**
 * 错误文案脱敏：上游原文可能回显凭据/账号标识，进客户端响应与日志前必须抹掉。
 * 只抹明确的秘密形态，不动模型名/业务码等诊断信息。
 */
export function redactErrorText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <redacted>')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '<redacted>')
    .replace(/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|secret|password|authorization)["']?\s*[:=]\s*["']?)[^"'\s,}\]]+/gi, '$1<redacted>')
    .replace(/((?:uid|user[_-]?id|account[_-]?id)["']?\s*[:=]\s*["']?)[A-Za-z0-9_-]{4,}/gi, '$1<redacted>')
}

/** 一次上游调用的选项。 */
export interface RequestOptions {
  method: 'GET' | 'POST'
  url: string
  headers: HeaderMap
  body?: string
  /** 超时（毫秒）。默认 30s。 */
  timeoutMs?: number
  /** 外部取消信号（如客户端断开）。 */
  signal?: AbortSignal
}

/** 一次上游调用的结果。 */
export interface UpstreamResponse<T = unknown> {
  ok: boolean
  httpStatus: number
  envelope: Envelope<T> | undefined
  /** 原始响应体（截断到 4KB，仅用于错误诊断）。 */
  raw: string
}

/**
 * 发一次上游请求并解信封。
 *
 * ⚠️ **不 throw**：把分类结果交回调用方，由它决定换号/罚号（Go 侧同口径）。
 * 只有网络层错误会 throw（因为那时没有 HTTP 语义可分类）——
 * 但也包装成 `UpstreamError` 便于统一处理。
 *
 * ⚠️ **响应体大小限制**：`raw` 截断到 4KB。上游错误页可能很大，
 * 全量读入会浪费 10ms CPU 预算且对诊断无益。
 */
export async function callUpstream<T = unknown>(options: RequestOptions): Promise<UpstreamResponse<T>> {
  const timeoutMs = options.timeoutMs ?? 30_000

  // 组合外部信号与超时（AbortSignal.any 在 Workers 可用）
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal])

  let response: Response
  try {
    response = await credentialFetch(options.url, {
      method: options.method,
      headers: options.headers,
      body: options.body,
      signal,
      redirect: 'manual',
    })
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    throw new UpstreamError({
      kind: 'network',
      httpStatus: 0,
      message: `上游请求失败：${message}`,
      detail: message,
    })
  }

  // 有界读体：错误页/异常上游可能回超大体，全量读入会吃满内存（PR4）。
  // 信封类响应都很小，4 MiB 上限足够；超限截断后按原文诊断。
  const text = await readTextCapped(response.body, 4 * 1024 * 1024)
  const raw = text.slice(0, 4096)
  const envelope = parseEnvelope(text) as Envelope<T> | undefined

  // 网络层「成功但业务失败」也走信封：code !== 0 视为 not ok
  const ok = response.status >= 200 && response.status < 300 && (envelope === undefined || envelope.code === 0)

  return { ok, httpStatus: response.status, envelope, raw }
}

/**
 * 发一次请求，**业务失败直接抛 `UpstreamError`**。
 *
 * 便利包装，用于那些「失败就该中断当前步骤」的调用点。
 * 需要按类别分支处理时用 {@link callUpstream} 裸接口。
 */
export async function mustUpstream<T = unknown>(options: RequestOptions): Promise<Envelope<T>> {
  const res = await callUpstream<T>(options)
  if (res.ok && res.envelope !== undefined) {
    return res.envelope
  }

  const { kind, code, msg } = classify(res.httpStatus, res.raw)
  throw new UpstreamError({
    kind,
    httpStatus: res.httpStatus,
    code,
    message: `上游错误（${kind}）：${msg || res.raw.slice(0, 200)}`,
    detail: res.raw,
  })
}

/** 流式读文本并设字节上限，超限取消读取并返回已读部分（截断语义）。 */
export async function readTextCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string> {
  if (body === null) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > limit) {
        const keep = value.byteLength - (total - limit)
        if (keep > 0) parts.push(decoder.decode(value.subarray(0, keep), { stream: true }))
        try { await reader.cancel() } catch { /* 已取消 */ }
        break
      }
      parts.push(decoder.decode(value, { stream: true }))
    }
  } catch {
    try { await reader.cancel() } catch { /* 忽略 */ }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }
  parts.push(decoder.decode())
  return parts.join('')
}
