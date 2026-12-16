/**
 * 子密钥鉴权与配额守卫（`/v1/*` 的入口层）。
 *
 * ## 职责边界
 *
 * 本模块**只做**「这请求能不能放行 / 放行后怎么记账」，
 * 不碰上游、不碰账号池。真正的转发仍在 `gateway/server.ts`。
 *
 * ## 配额预留/结算（PR3）
 *
 * 放行时不知道真实 token 数（要等上游回完），故分两步：
 *   - 放行 → `reserveQuota(...)` 在 DO 内**原子**占请求数 + 按估算预留 token；
 *   - 结束后 → `settleUsage(...)` 退预留、加实际值；失败/取消 → `releaseQuota(...)`。
 *
 * ⚠️ 预留必须 await 且判定与占用同段完成：旧实现「读计数判定 → 异步记账」
 * 让并发请求全部穿过检查，且整表读-改-写记账会互相覆盖。
 * `authenticate` 里的配额检查只是**预检**（给被拒者准确原因），
 * 真正的闸门是预留那一步的原子判定。
 */

import type { Env } from '../env.js'
import type { AccountPoolDO } from '../pool/AccountPoolDO.js'
import {
  type ApiKeyRecord,
  type ApiKeyUsage,
  checkQuota,
  hashApiKey,
  isWindowExpired,
  resetUsageWindow,
} from '../store/apikeys.js'

/** 主密钥（`API_KEY` secret）比较：恒定时间。 */
function constantTimeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a)
  const eb = new TextEncoder().encode(b)
  // 长度不同也要走完整比较（否则长度会泄漏），故用最大长度循环。
  const len = Math.max(ea.length, eb.length)
  let diff = ea.length ^ eb.length
  for (let i = 0; i < len; i += 1) {
    diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0)
  }
  return diff === 0
}

/** 从请求头取 Bearer 明文。 */
export function bearerOf(request: Request): string {
  const header = request.headers.get('authorization') ?? ''
  const prefix = 'Bearer '
  return header.startsWith(prefix) ? header.slice(prefix.length) : ''
}

/**
 * 从请求里取**客户端凭据明文**，同时支持两种头（**Anthropic 客户端必需**）。
 *
 * ## 为什么必须支持 `x-api-key`（真实前提缺失）
 *
 * `Anthropic` 官方 SDK 与 **Claude Code** 发的是 **`x-api-key: <key>`**，
 * 而**不是** `Authorization: Bearer`。我们此前只读后者 ⇒ 接了 `/v1/messages`
 * 也进不来（Claude Code 拿来就会 401，而它不会告诉你「请换个头」）。
 *
 * ## 冲突策略：**同时给且值不同 ⇒ 拒绝**
 *
 * 两个头都带时，若值相同（有些客户端两个都发）就照收；**值不同则拒绝** ——
 * 不允许「任选一个能过的」：那会让一把泄漏的头悄悄覆盖另一把，
 * 也让「我以为用的是 A 密钥」变得不可验证。这与下游实现同口径。
 *
 * ⚠️ 只带一个头（任一）都接受 —— 这是绝大多数客户端的形态。
 *
 * @returns `key` 明文（空串 = 没带）；`conflict` 为真表示两个头值不同。
 */
export function clientKeyOf(request: Request): { key: string; conflict: boolean } {
  const bearer = bearerOf(request)
  // ⚠️ 大小写不敏感：`Headers.get` 本身不区分大小写，但这里显式取别名更清楚
  const rawApiKey = request.headers.get('x-api-key') ?? ''
  const apiKey = rawApiKey.trim()

  if (bearer !== '' && apiKey !== '' && bearer !== apiKey) {
    // 两个都带且不同 ⇒ 拒绝（见上）。返回空 key，由调用方翻译成 401。
    return { key: '', conflict: true }
  }
  // 优先 `Authorization`（既有行为不变），没有才用 `x-api-key`
  return { key: bearer !== '' ? bearer : apiKey, conflict: false }
}

/**
 * 取客户端 IP。
 *
 * ⚠️ 只认 `CF-Connecting-IP`：它是 Cloudflare 边缘**override** 上去的，
 * 客户端伪造不了（其他 `X-Forwarded-*` 可以）。取不到时返回空串，
 * 由 IP 白名单逻辑决定怎么处理（白名单为空 = 不限，空串也能过；
 * 白名单非空 = 空串直接拒），这是 fail-closed 的方向。
 */
export function clientIpOf(request: Request): string {
  return (request.headers.get('cf-connecting-ip') ?? '').trim()
}

/** 鉴权结果。 */
export type AuthResult =
  | { kind: 'admin' }
  | { kind: 'subkey'; record: ApiKeyRecord }
  | { kind: 'none' }
  | { kind: 'subkey-denied'; record: ApiKeyRecord; reason: string; status: number }
  | { kind: 'rate-limited'; retryAfterMs: number }

/** 子密钥池（全局，存在 `cn` 分片）。 */
function keyPool(env: Env): DurableObjectStub<AccountPoolDO> {
  return env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
}

/**
 * 鉴权失败限速（PR3）：每 IP 5 分钟内失败 30 次后限速。
 *
 * 阈值取向：正常客户端打错密钥重试几次就改对了，30 次/5 分钟不会误伤；
 * 而在线爆破/无效密钥洪泛会被压到每 5 分钟 30 次 DO 查找以内。
 * 主密钥命中**不受限速**（持有者本人不该被同 IP 的攻击者锁在门外，
 * 且主密钥比较不碰 DO）；子密钥成功鉴权会清掉该 IP 的失败计数。
 */
const AUTH_FAILURE_LIMIT = 30
const AUTH_FAILURE_WINDOW_MS = 5 * 60 * 1000

/**
 * 限速命中的 isolate 内负缓存：命中后一段时间内不再打 DO。
 *
 * ⚠️ 只是**放大防护**，不是权威判定（权威在 DO 的滑动窗口表）：
 * 多 isolate 各自缓存一份，过期后回 DO 复查。没有它的话，
 * 限速期间每个请求仍要一次 DO RPC，「限速」就没省下 DO 访问。
 */
const authBlockedUntil = new Map<string, number>()
const AUTH_BLOCK_CACHE_MAX = 1024

function rememberAuthBlock(ip: string, retryAfterMs: number): void {
  if (ip === '' || retryAfterMs <= 0) return
  if (authBlockedUntil.size >= AUTH_BLOCK_CACHE_MAX) {
    const now = Date.now()
    for (const [k, until] of authBlockedUntil) {
      if (until <= now) authBlockedUntil.delete(k)
    }
    if (authBlockedUntil.size >= AUTH_BLOCK_CACHE_MAX) authBlockedUntil.clear()
  }
  authBlockedUntil.set(ip, Date.now() + retryAfterMs)
}

/** 弱主密钥警告只打一次（每 isolate），避免日志刷屏。 */
let warnedWeakApiKey = false

/**
 * 主密钥强度提示（**只警告不拒绝**）。
 *
 * 部署文档推荐 `openssl rand -base64 32`（44 字符）；存量部署可能用了
 * 较短口令，强制下限会让升级后全站 401 —— 那比弱口令本身更糟。
 * 故 <32 字符只在日志里警告一次，文档注明建议长度。
 */
function warnIfWeakApiKey(expected: string): void {
  if (warnedWeakApiKey || expected.length >= 32) return
  warnedWeakApiKey = true
  console.warn(
    '[auth] API_KEY 长度不足 32 字符，强度偏弱。建议用 `openssl rand -base64 32` 重新生成并轮换。',
  )
}

/** 记录一次鉴权失败（限速计数）；失败本身不影响本次 401 结果。 */
export async function noteAuthFailure(env: Env, ip: string): Promise<void> {
  if (ip === '') return
  try {
    const verdict = await keyPool(env).recordAuthFailure(ip, AUTH_FAILURE_WINDOW_MS, AUTH_FAILURE_LIMIT)
    if (verdict.limited) rememberAuthBlock(ip, verdict.retryAfterMs)
  } catch {
    // 限速记账失败不改变鉴权结果（fail-closed 的是本次请求本身）
  }
}

/**
 * 该 IP 是否已被鉴权失败限速（管理面主密钥路径复用同一口径）。
 * 先看 isolate 负缓存，命中不打 DO；RPC 失败时不误杀（返回未限速）。
 */
export async function authFailureGate(
  env: Env,
  ip: string,
): Promise<{ limited: boolean; retryAfterMs: number }> {
  if (ip === '') return { limited: false, retryAfterMs: 0 }
  const blockedUntil = authBlockedUntil.get(ip) ?? 0
  if (blockedUntil > Date.now()) return { limited: true, retryAfterMs: blockedUntil - Date.now() }
  try {
    const verdict = await keyPool(env).checkAuthFailureRate(ip, AUTH_FAILURE_WINDOW_MS, AUTH_FAILURE_LIMIT)
    if (verdict.limited) {
      rememberAuthBlock(ip, verdict.retryAfterMs)
      return { limited: true, retryAfterMs: verdict.retryAfterMs }
    }
  } catch {
    // 限速检查失败不误杀正常请求
  }
  return { limited: false, retryAfterMs: 0 }
}

/** 成功鉴权后清掉该 IP 的失败计数（不拖累同 IP 的正常客户端）。 */
export async function clearAuthFailuresFor(env: Env, ip: string): Promise<void> {
  if (ip === '') return
  authBlockedUntil.delete(ip)
  await keyPool(env).clearAuthFailures(ip).catch(() => {})
}

/**
 * 判定 `/v1/*` 请求的身份。
 *
 * 结果：`admin`（主密钥，不受配额限制）/ `subkey`（子密钥预检通过，
 * 真正占额在 `reserveQuota`）/ `subkey-denied`（命中但被拒，带原因）/
 * `none`（没命中）/ `rate-limited`（该 IP 失败太多次）。
 *
 * ⚠️ 「命中但被拒」必须与「完全没命中」区分开：前者要告诉用户**为什么**，
 * 后者只能说「密钥无效」。
 *
 * @param model - 本次请求要用的模型（`/v1/models` 传空串 = 不做模型检查）。
 */
export async function authenticate(
  request: Request,
  env: Env,
  model: string,
): Promise<AuthResult> {
  const ip = clientIpOf(request)
  const parsed = clientKeyOf(request)
  if (parsed.conflict) {
    // 双头冲突一律拒绝，且计入失败限速（不告诉调用方哪个头不对）
    await noteAuthFailure(env, ip)
    return { kind: 'none' }
  }
  const provided = parsed.key
  if (provided === '') return { kind: 'none' }

  // ① 先比主密钥（不碰 DO、不受失败限速拖累：持有者不该被同 IP 攻击者锁门外）
  const expected = env.API_KEY
  if (expected !== undefined && expected !== '' && constantTimeEqual(provided, expected)) {
    warnIfWeakApiKey(expected)
    return { kind: 'admin' }
  }

  // ② 失败限速：先查 isolate 负缓存（零 DO 访问），再查 DO 滑动窗口
  if (ip !== '') {
    const blockedUntil = authBlockedUntil.get(ip) ?? 0
    if (blockedUntil > Date.now()) {
      return { kind: 'rate-limited', retryAfterMs: blockedUntil - Date.now() }
    }
    try {
      const verdict = await keyPool(env).checkAuthFailureRate(ip, AUTH_FAILURE_WINDOW_MS, AUTH_FAILURE_LIMIT)
      if (verdict.limited) {
        rememberAuthBlock(ip, verdict.retryAfterMs)
        return { kind: 'rate-limited', retryAfterMs: verdict.retryAfterMs }
      }
    } catch {
      // 限速检查失败不放行也不误杀：继续走正常查找（查找本身 fail-closed）
    }
  }

  // ③ 按哈希找子密钥
  const pool = keyPool(env)
  let record: ApiKeyRecord | undefined
  try {
    record = await pool.findApiKeyByHash(await hashApiKey(provided))
  } catch {
    // DO 暂时不可用：**fail-closed**（拒绝），不 fail-open。
    return { kind: 'none' }
  }
  if (record === undefined) {
    await noteAuthFailure(env, ip)
    return { kind: 'none' }
  }

  // ④ 配额 / 范围**预检**（准确原因）；原子闸门在 reserveQuota
  const now = Date.now()
  // ⚠️ 显式标注为 ApiKeyUsage：DO stub 的 RPC 返回类型会给对象结果交叉上
  // Disposable（引入 @types/node 后带必填 [Symbol.dispose]），而
  // resetUsageWindow 返回纯 ApiKeyUsage，不标注则下方重赋值被判不兼容。
  // 这里只读用量字段、不持有 RPC 资源，按纯数据类型接收即可。
  let usage: ApiKeyUsage | undefined = await pool.getApiKeyUsage(record.id).catch(() => undefined)
  if (usage === undefined) return { kind: 'none' }
  if (isWindowExpired(usage, record.limits, now)) usage = resetUsageWindow(usage, now)

  const verdict = checkQuota(record, usage, ip, model, now)
  if (!verdict.ok) {
    const status = verdict.reason === 'requests' || verdict.reason === 'tokens' ? 429 : 403
    return { kind: 'subkey-denied', record, reason: verdict.message, status }
  }

  // 成功鉴权清失败计数：打错几次后改对的正常客户端不被拖累
  if (ip !== '') {
    authBlockedUntil.delete(ip)
    await pool.clearAuthFailures(ip).catch(() => {})
  }
  return { kind: 'subkey', record }
}

/**
 * 子密钥上下文（传给网关记账用）。
 *
 * ⚠️ IP 必须随上下文传：`/v1/responses` 新造的 Request 不带
 * `CF-Connecting-IP`，网关自己读会一直记到空 IP（见旧版说明）。
 * 预留 id 同理随上下文走，结算/释放靠它定位，防双记。
 */
export interface SubkeyContext {
  record: ApiKeyRecord
  /** 客户端的真实来源 IP（已从原始请求读出）。 */
  ip: string
  /** 本次请求的配额预留 id（reserveQuota 成功后写入）。 */
  reservationId?: string
  /** 是否已结算（本地幂等闸，DO 侧还有状态机兜底）。 */
  settled?: boolean
}

/**
 * 估算一次对话请求的 token 占用（预留口径）。
 *
 * 输入按请求体文本粗估（约 3 字符/token，中文偏保守、图片 base64
 * 长串截断计价避免把带图请求估爆）；输出按 `max_tokens` /
 * `max_completion_tokens`，没传时按 2048 预留，封顶 32768。
 *
 * ⚠️ 这是**占位估算**不是计费：结算时以实际 usage 为准多退少补。
 * 估算偏大只会让贴近上限的请求被误拒，不会让额度被打穿。
 */
export function estimateRequestTokens(rawBody: unknown): number {
  let text = ''
  try {
    text = JSON.stringify(rawBody, (_key, value: unknown) =>
      typeof value === 'string' && value.length > 4096 ? value.slice(0, 4096) : value) ?? ''
  } catch {
    text = ''
  }
  const input = Math.ceil(text.length / 3)
  const body = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? rawBody as Record<string, unknown>
    : {}
  const rawMax = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens
  const output = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
    ? Math.min(Math.floor(rawMax), 32_768)
    : 2048
  return input + output
}

/**
 * 原子预留配额（放行闸门）。成功后把 reservationId 写进上下文。
 *
 * ⚠️ 同一上下文重复调用直接放行（聚合/适配器复用同一上下文，
 * 不能重复占额）。DO 不可用时 fail-closed 拒绝，不静默放行。
 */
export async function reserveQuota(
  env: Env,
  subkey: SubkeyContext,
  model: string,
  estimatedTokens: number,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (subkey.reservationId !== undefined) return { ok: true }
  let result: Awaited<ReturnType<AccountPoolDO['reserveApiKeyQuota']>>
  try {
    result = await keyPool(env).reserveApiKeyQuota({
      id: subkey.record.id,
      ip: subkey.ip,
      model,
      estimatedTokens,
    })
  } catch (error) {
    console.error('[apikey] 配额预留失败：', error instanceof Error ? error.message : String(error))
    return { ok: false, status: 503, message: '配额服务暂不可用，请稍后重试' }
  }
  if (result === undefined || typeof result.ok !== 'boolean') {
    console.error('[apikey] 配额预留返回形状异常（fail-closed）')
    return { ok: false, status: 503, message: '配额服务暂不可用，请稍后重试' }
  }
  if (!result.ok) {
    const status = result.reason === 'requests' || result.reason === 'tokens' ? 429 : 403
    return { ok: false, status, message: result.message }
  }
  subkey.reservationId = result.reservationId
  return { ok: true }
}

/**
 * 结算预留：退占用、加实际 token。**即使实际为 0 也要调**
 * （否则预留一直占着）。本地 + DO 双层幂等，绝不双记。
 */
export function settleUsage(
  env: Env,
  subkey: SubkeyContext,
  input: number,
  output: number,
  model: string,
): Promise<void> {
  if (subkey.settled === true) return Promise.resolve()
  subkey.settled = true
  const pool = keyPool(env)
  const task = subkey.reservationId !== undefined
    ? pool.settleApiKeyReservation({
        reservationId: subkey.reservationId, input, output, ip: subkey.ip, model,
      })
    : input > 0 || output > 0
      ? pool.adjustApiKeyTokens({ id: subkey.record.id, ip: subkey.ip, model, input, output })
      : Promise.resolve(true)
  return task.then(
    () => undefined,
    (error: unknown) => {
      console.error('[apikey] token 结算失败：', error instanceof Error ? error.message : String(error))
    },
  )
}

/**
 * 释放预留（失败/取消、未产生 usage 时退 token 占用）。
 *
 * ⚠️ 不退请求数（请求确实放行过，与旧口径一致）。
 * 释放后若又成功（聚合换渠道），settleUsage 仍能补记实际 token。
 */
export function releaseQuota(
  env: Env,
  subkey: SubkeyContext,
  ctx?: ExecutionContext,
): void {
  if (subkey.reservationId === undefined || subkey.settled === true) return
  const task = keyPool(env)
    .releaseApiKeyReservation(subkey.reservationId)
    .then(
      () => undefined,
      (error: unknown) => {
        console.error('[apikey] 配额释放失败：', error instanceof Error ? error.message : String(error))
      },
    )
  if (ctx !== undefined) ctx.waitUntil(task)
  else void task
}
