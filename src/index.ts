/**
 * Worker 入口：路由 + 鉴权 + Cron 扇出。
 *
 * ## 职责边界（重要）
 *
 * 这里**只做三件事**：
 * 1. 路由与鉴权；
 * 2. 把状态操作**转发**给 DO（账号池 / 任务执行器）；
 * 3. Cron 触发时**只负责扇出**（唤起各账号的 TaskRunner DO），**不做实际任务工作**。
 *
 * ⚠️ 第 3 条是硬纪律：Free 计划 Cron 只有 **10ms CPU**
 * （AGENTS.md §8.2.1），在这里做任何实际工作都会超限。
 *
 * ## 为什么上游请求不放在 DO 里
 *
 * DO 的每次调用都消耗 10ms CPU 预算。把上游 fetch 放进 DO 会把
 * 「I/O 等待」与「状态修改」耦合，破坏「一次调用 = 一步」的纪律。
 * 故：**Worker 发起上游请求，DO 只管状态**。
 */

import { TaskRunnerDO, type RunContext, type TaskStep } from './taskrunner/TaskRunnerDO.js'
import { AccountPoolDO } from './pool/AccountPoolDO.js'
import { planByName } from './taskrunner/plans.js'
import { resolveMaxRequestBytes, resolveUpstream, type Env } from './env.js'
import { cliChatHeaders } from './upstream/headers.js'
import { isValidUid, LOGIN_STATE_TTL_MS, pollLogin, startLogin } from './upstream/auth.js'

/**
 * raccoon 扫码登录会话的存活时长。
 *
 * ⚠️ 与其它家不同：raccoon 的二维码**没有服务端下发的有效期**，
 * 是我们自己定的窗口。10 分钟足够「掏出手机 → 扫码 → 在微信里确认」，
 * 又不会让一个废弃会话长期占着存储。
 */
const RACCOON_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
/**
 * loomy 微信扫码登录会话的存活时长。
 *
 * ⚠️ 与 raccoon 同量级（10 分钟）：微信二维码本身的有效期也在这个尺度，
 * 更长只会让用户拿到一个已经失效的二维码去扫。
 */
const LOOMY_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
/**
 * cline 设备码登录的节流下限（毫秒）。
 *
 * ⚠️ 与 `src/providers/cline.ts` 的 `CLINE_DEVICE_MIN_INTERVAL_MS` 同值。
 * 这里单独写一份是为了避免顶层静态 import 整个 cline 模块（它是**懒加载**的：
 * 该模块带着余额 / 目录 / 续期等一大坨代码，只有真要登录时才需要）。
 * 若两处取值分叉，`intervalMs` 缺失时的兜底会与上游要求不一致。
 */
const CLINE_DEVICE_MIN_INTERVAL_MS = 1_000

/**
 * cline 登录会话在设备码到期后**多留的宽限**（毫秒）。
 *
 * ⚠️ **不能省**：`readLoginSession` 在 `expires_at <= now` 时会直接删掉会话
 * （`src/store/db.ts:128-134`），于是轮询只会拿到通用的「会话不存在或已过期」
 * —— 那条响应**没有 `status`**，面板会当成「继续等」而不是终态，
 * 用户要空等到面板自己的 100 次超时（约 5 分钟）才知道失败。
 *
 * 留出这个窗口后，`/admin/providers/login/poll` 的 cline 分支才有机会走到
 * `now > deadline` 那条判断并回 `status: 'failed'`，让面板**立刻**停下来。
 * ⚠️ 两处 `saveLoginSession`（发起时、每轮 pending 写回时）**必须用同一个值**
 * —— 否则第一轮写回就把宽限抹掉了，等于没加。
 */
const CLINE_LOGIN_SESSION_GRACE_MS = 60_000

/**
 * LobsterAI 手动回调登录的会话有效期（10 分钟）。
 *
 * 与 codearts / trae 同量级：用户要在浏览器里完成登录、再复制地址、再粘回来，
 * 给的窗口太短会在「找地址栏」那一步就过期。**刻意不设更长**：
 * `state` + `uuid` 是能换取一份凭据的能力凭证。
 */
const LOBSTERAI_LOGIN_STATE_TTL_MS = 10 * 60 * 1000

/**
 * Gemini 手动回调登录的会话有效期（10 分钟）。
 *
 * ⚠️ 与**授权码自身的寿命**对齐：Google 的授权码约 10 分钟过期，
 * 故会话设更长没有意义（粘回来也换不到令牌，只会得到 `invalid_grant`）。
 */
const GEMINI_LOGIN_STATE_TTL_MS = 10 * 60 * 1000
import { isActive, type AccountState } from './pool/state.js'
import type { ProviderModel } from './providers/types.js'
import type { LoginCredential } from './upstream/auth.js'
import { parseAuthDocument, parseAuthPayload } from './upstream/import.js'
import { handleResponses } from './gateway/responses.js'
import { handleCountTokens, handleMessages } from './gateway/messages.js'
import { handleChatCompletions, isAuthLikeFailure } from './gateway/server.js'
import {
  type AuthResult,
  type SubkeyContext,
  authFailureGate,
  authenticate,
  clearAuthFailuresFor,
  clientIpOf,
  clientKeyOf,
  noteAuthFailure,
  reserveQuota,
} from './gateway/authz.js'
import { modelAllowed } from './store/apikeys.js'
import {
  emptyApiKeyUsage,
  generateApiKey,
  hashApiKey,
  isWindowExpired,
  keyPrefix,
  normalizeApiKeyLimits,
  resetUsageWindow,
  toApiKeyView,
} from './store/apikeys.js'
import { fetchBalance } from './upstream/checkin.js'
import { listTasks } from './upstream/tasks.js'
import { listModels, pickCredential } from './gateway/models.js'
/**
 * 为 `/v1/models` 取聚合目录（跨 realm）。
 *
 * ⚠️ 与 `gateway/server.ts` 的 `loadAggregateCatalog` **同一个目的**，
 * 但那一份是私有的、且按单个 realm 取。这里为目录接口跨 realm 汇总。
 *
 * ⚠️ 逐家串行 + 单家兜错：一家凭据过期不该让聚合目录整个消失。
 */
async function loadAggregateCatalogForModels(
  env: Env,
  realms: readonly string[],
  closedProviders: ReadonlySet<string>,
  disabledModels: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<ReturnType<typeof buildVirtualModels>> {
  const catalogs: ProviderCatalog[] = []
  for (const providerId of providerIds()) {
    if (providerId === AGGREGATE_PROVIDER_ID) continue
    const provider = findProvider(providerId)
    if (provider === undefined || !provider.capabilities.listModels) continue
    // 用户关闭的家不出现在目录里（与主目录同一条纪律）
    if (closedProviders.has(providerId)) continue
    for (const realm of realms) {
      try {
        const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
        const accounts = await pool.listAccounts(realm, Date.now())
        const account = accounts.find(
          (a) => (a.provider ?? LEGACY_PROVIDER) === providerId && !a.disabled,
        )
        if (account === undefined) continue
        const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
        if (credential === undefined) continue
        const bound = providerForCall(providerId, provider, () => bindBuddy(env))
        const models = await bound.listModels(credential, AbortSignal.timeout(20_000))
        // ⚠️ **必须过滤用户停用的模型**（与主目录 `disabled.has(m.id)` 同一条纪律）。
        //
        // 实测缺陷：不过滤时聚合目录列出 **526** 条，而主目录只有 32 条 ——
        // 差额全是用户**自己在面板里停用**的模型。把它们重新暴露出来，
        // 等于让用户在聚合路径上又一次看到自己明确关掉的东西，
        // 而且「停用」这件事在聚合路径上**失效**了。
        const off = disabledModels.get(providerId)
        const kept = off === undefined || off.size === 0
          ? models
          : models.filter((m) => !off.has(m.id))
        if (kept.length > 0) catalogs.push({ provider: providerId, models: kept })
        break // 该家已取到目录，不必再试别的 realm
      } catch (error) {
        console.warn(
          `[aggregate] ${providerId}/${realm} 目录拉取失败：`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
  return buildVirtualModels(catalogs)
}

import { jsonError, readJsonCapped } from './gateway/http.js'
import { bindBuddy, WORKBUDDY_INTL } from './providers/buddy.js'
import {
  DEFAULT_PROVIDER,
  ENV_BOUND_PROVIDER,
  LEGACY_PROVIDER,
  findProvider,
  parseCredentialAnywhere,
  providerCatalog,
  providerForCall,
  providerIds,
  PROVIDERS,
} from './providers/index.js'
import { splitModelName, ProviderError, type ProviderCredential } from './providers/types.js'
import { runBatchedWithBudget } from './cron-batch.js'
import { refreshAndPersist } from './providers/refresh-service.js'
import {
  AGGREGATE_AUTO,
  AGGREGATE_PROVIDER_ID,
  buildVirtualModels,
  type ProviderCatalog,
} from './gateway/aggregate.js'
// ⚠️ 计费倍率从模型名后缀解析（`· x0.05`）—— 与聚合排序**共用同一个实现**。
// 各写一份必然分叉（聚合按它排序、面板按它展示，两处不一致会让用户困惑）。
import { priceFactorFromName } from './providers/canonical-models.js'
import {
  buildCodeArtsCallbackUrl,
  buildCodeArtsLoginUrl,
  codeArtsTicketCredentialToProvider,
  CODEARTS_LOGIN_CALLBACK_PATH,
  CODEARTS_LOGIN_STATE_TTL_MS,
  CODEARTS_OAUTH_REDIRECT_PATH,
  exchangeCodeArtsAuthorizationCode,
  extractCodeArtsAuthorizationCode,
  fetchCodeArtsTicket,
  generateCodeArtsLoginState,
  pollCodeArtsTicket,
  startCodeArtsBrowserLogin,
} from './providers/codearts.js'
import {
  buildTraeCallbackUrl,
  buildTraeLoginURL,
  TRAE_LOCAL_CALLBACK_URL,
  exchangeTraeCallback,
  generateMachineId,
  generateDeviceId,
  generateTraeLoginState,
  parseTraeCallback,
  TRAE_LOGIN_CALLBACK_PATH,
  TRAE_LOGIN_STATE_TTL_MS,
} from './providers/trae.js'
import { FAVICON_SVG, panelAsset, securityHeaders, loginSecurityHeaders, chatAsset, chatSecurityHeaders } from './panel/index.js'
import { handleChatApi } from './chat/api.js'
import { ChatStoreDO } from './chat/ChatStoreDO.js'

// DO 类必须从入口导出，否则 wrangler 找不到绑定目标。
// ⚠️ `ChatStoreDO` 是构造时**必须**存在的类（`blockConcurrencyWhile` 里建表），
// 故这里既有 import 又有 export —— 不能只写 `export { X } from`，
// 那会让它成为一个「未被使用」的再导出，打包器可能把它摇掉。
export { AccountPoolDO, TaskRunnerDO, ChatStoreDO }

/**
 * CORS 响应头（**仅 `/v1/*`**）。
 *
 * ## 为什么需要
 *
 * `/v1/*` 的定位是「给外部应用调用的 OpenAI 兼容接口」。
 * 而**浏览器里**的调用方（网页应用、本地前端、VS Code 类扩展的 webview）
 * 会先发一个 `OPTIONS` 预检 —— 没有 CORS 头就会被浏览器直接拦掉，
 * 而服务端日志里**什么都不会出现**（因为请求根本没发出去）。
 * 实测确认：之前 `OPTIONS /v1/chat/completions` 返回 404 且无任何 CORS 头。
 *
 * ## 为什么用 `*` 是安全的（这里不涉及 cookie）
 *
 * CORS 的“危险”来自「浏览器自动附带凭据」——而本服务的鉴权**只认
 * `Authorization` 头**，浏览器不会自动带上它（见面板设计里“刻意不用 cookie”的说明）。
 * 故 `*` 只是说“任何源都可以**尝试**调用”，而“能不能调”仍由密钥决定。
 * 这也与 `/v1/*` 本是公开 API 的定位一致。
 *
 * ⚠️ 绝不要给 `/admin/*` 或面板加这组头：那些端点靠的是同一个
 * `Authorization` 头，但把它们暴露给任意源，等于让任何网页都能
 * 拿着用户粘贴进去的密钥去操作账号（钓鱼面变大）。故这里**只**用于 `/v1/*`。
 */
/**
 * 判断是不是 `/v1/*` 请求（CORS 只给这一族加）。
 *
 * ⚠️ URL 解析可能抛（异常输入），此时**返回 false**（当作非 v1）：
 * 那意味着不加 CORS —— 保守方向。反过来（误判成 v1）会给管理端点加上 CORS。
 */
function isV1Request(request: Request): boolean {
  try {
    return new URL(request.url).pathname.startsWith('/v1/')
  } catch {
    return false
  }
}

/**
 * CORS 允许的请求头。
 *
 * ## ⚠️ 必须覆盖**服务端实际会接受**的每个头（黑盒排查实测，2026-11-27）
 *
 * 原来只写了 `authorization, content-type`。而 `/v1/messages` 明确支持
 * `x-api-key`（Claude Code / Anthropic SDK 发的就是这个头，不是
 * `Authorization`），请求还带 `anthropic-version` —— 浏览器预检
 * `Access-Control-Request-Headers: x-api-key,anthropic-version` 时，
 * 因不在允许列表而**预检失败**，浏览器直接不放行请求。
 *
 * ⚠️ 症状是「服务端支持，但浏览器用不了」，而**用 curl 测一切正常**
 * —— 所以这条只有在浏览器里才会暴露，极难归因。
 *
 * ⇒ 允许列表必须与 `clientKeyOf` 实际接受的头**逐字对应**。
 * 将来再加接受的头，这里必须同步。
 */
const CORS_ALLOW_HEADERS = 'authorization, content-type, x-api-key, anthropic-version'

function withCors(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('access-control-allow-origin', '*')
  // ⚠️ 允许列表见 {@link CORS_ALLOW_HEADERS}：漏掉任何一个服务端支持的头，
  // 都会让浏览器端静默失败。
  headers.set('access-control-allow-headers', CORS_ALLOW_HEADERS)
  headers.set('access-control-allow-methods', 'GET, POST, OPTIONS')
  // ⚠️ 预检结果缓存 24 小时：否则**每个**请求都多一次 OPTIONS 往返，
  // 对流式对话这种高频场景是纯粹的延迟浪费。
  headers.set('access-control-max-age', '86400')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** JSON 响应助手，统一 no-store（避免缓存鉴权结果）。 */
/**
 * 解析 `?realm=` 查询参数。
 *
 * 🔴 **必须夹白名单**（安全缺陷，2026-12-13，安全审计 P2）。
 *
 * 原实现是把查询参数**原样**传给 `env.ACCOUNT_POOL.idFromName(realm)`。
 * 而 `idFromName` 对任意字符串都会**实例化一个新的 DO** 并跑一遍建表迁移：
 * 一个持有有效子密钥的调用方只要循环 `?realm=<随机串>`，就能无上限地制造
 * DO 实例、消耗存储与请求配额（Free 计划是全账户共享额度）。
 *
 * ⇒ 只认项目里真实存在的两个分片；其它一律回落默认（`cn`），
 * 并且**记录日志**，便于发现有人在探测。
 */
function resolveRealm(url: URL, fallback: 'cn' | 'global' = 'cn'): 'cn' | 'global' {
  const raw = url.searchParams.get('realm')
  if (raw === null || raw === '') return fallback
  if (raw === 'cn' || raw === 'global') return raw
  console.warn(`[realm] 忽略非法 realm=${JSON.stringify(raw.slice(0, 40))}，回落 ${fallback}`)
  return fallback
}

/**
 * 日志用路径脱敏：登录回调把 `state` 嵌在路径段里
 * （`/login/<provider>/callback/<state>`），state 本身是能力凭证，
 * 原样进日志等于泄漏。只保留路径模板，state 段替换为 `<state>`。
 */
function redactedPathForLog(pathname: string): string {
  return pathname.replace(/^(\/login\/[^/]+\/callback)\/[^/]+/, '$1/<state>')
}

/**
 * 读管理面的 JSON 请求体，**带体积上限**。
 *
 * ## 为什么必须有（安全缺陷，2026-12-13，安全审计 P3）
 *
 * `/admin/*` 下二十余处都是裸 `await request.json()` —— 完全绕过
 * `MAX_REQUEST_BYTES`。这些端点虽然已鉴权，但一个 100 MB 的 body
 * 仍会吃满 Worker 的 128 MB 内存 / 打爆 CPU 预算（1101/1102），
 * 而不是一个可读的 413。
 *
 * 语义与既有调用点一致：**解析失败回空对象**（大量端点依赖
 * `.catch(() => ({}))` 的宽容行为）。但**超限不宽容** ——
 * 那是必须让调用方知道的错误。
 */
async function readAdminBody<T>(
  request: Request,
  env: Env,
): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  const capped = await readJsonCapped(request, resolveMaxRequestBytes(env))
  if (!capped.ok) return { ok: false, response: capped.response }
  return { ok: true, body: capped.value as T }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * 常量时间字符串比较。
 *
 * ⚠️ 用摘要 + `timingSafeEqual` 而不是 `===`：`===` 会在首个不同字节处短路，
 * 泄漏「已匹配多少前缀」的时序信息，足以逐字节爆破密钥
 * （Go 侧 `internal/httpauth` 同口径，连缺头也走一次比较以保持耗时形状）。
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  // 先各自摘要成定长，避免「长度不同」本身泄漏信息
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const va = new Uint8Array(ha)
  const vb = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < va.length; i += 1) diff |= (va[i] ?? 0) ^ (vb[i] ?? 0)
  return diff === 0
}

/** 校验 Bearer 密钥。未配置 `API_KEY` 时**拒绝一切**（fail-closed，不 fail-open）。 */
type AuthorizedResult = { ok: true } | { ok: false; retryAfterMs?: number }

async function authorized(request: Request, env: Env): Promise<AuthorizedResult> {
  const expected = env.API_KEY
  // ⚠️ fail-closed：没配密钥就是配置错误，不能静默放行。
  if (expected === undefined || expected === '') return { ok: false }

  // ## ⚠️ 必须同时接受 `x-api-key`（黑盒排查实测，2026-11-27）
  //
  // `/messages` 是 `/v1/messages` 的别名，走**这条**鉴权闸门，而它原先只认
  // `Authorization: Bearer`。于是同一份密钥：
  //   · 打 `/v1/messages`（走 `guardV1` → `clientKeyOf`）⇒ 200
  //   · 打 `/messages`（走这里）⇒ **401**
  //
  // ⚠️ 症状是「同一个密钥、两个路径，一个通一个不通」，而 README 明确承诺
  // 支持 `x-api-key`。改成与 `clientKeyOf` 同口径：优先 Authorization，
  // 没有才用 x-api-key；两个都给且不同则拒绝（不允许「任选一个能过」）。
  const { key, conflict } = clientKeyOf(request)
  const ip = clientIpOf(request)
  if (conflict) {
    await noteAuthFailure(env, ip)
    return { ok: false }
  }
  const provided = key
  // 即使 provided 为空也执行比较，保持耗时形状
  if (await constantTimeEqual(provided, expected)) {
    // 主密钥命中不受失败限速拖累（持有者不被同 IP 攻击者锁在门外），
    // 并清掉该 IP 的失败计数。
    if (ip !== '') await clearAuthFailuresFor(env, ip)
    return { ok: true }
  }
  if (provided === '') return { ok: false }
  // 失败限速（PR3）：已限速回 429 且不再记录（窗口自然排空）；
  // 未限速记录本次失败后回 401。
  const gate = await authFailureGate(env, ip)
  if (gate.limited) return { ok: false, retryAfterMs: gate.retryAfterMs }
  await noteAuthFailure(env, ip)
  return { ok: false }
}

/** 路由处理。 */
/**
 * @param ctx Worker 的 ExecutionContext。
 *
 * ⚠️ **必须有它**：响应流结束后，Worker 会**取消所有未完成的 promise**。
 * 用量记账发生在流结束时（`onFinish`），若不用 `ctx.waitUntil()` 托住，
 * 它会被直接取消 —— 表现为「对话成功但用量恒为 0」，且**没有任何错误日志**
 * （线上实测踩到；这正是本项目一直在警告的静默失败形态）。
 */
/**
 * 调供应商接口，遇到 401/403 **先续期再重试一次**。
 *
 * ## ⚠️ 为什么必须抽出来（实测踩到）
 *
 * 上游令牌有寿命，过期后所有请求 401。本项目原先**从不续期** ——
 * 结果 cline/raccoon/codearts 三个账号的余额查询全报 auth_error，
 * 而它们的模型目录明明拉得到（证明凭据本身没问题，只是 access token 过期）。
 *
 * 续期只试**一次**：续期后仍 401 说明 refresh token 也废了，再试只是白打上游。
 *
 * @returns `{ credential, value }`；续期成功时 `credential` 是新凭据（调用方已落盘）。
 */
async function withRefreshRetry<T>(
  env: Env,
  pool: DurableObjectStub<AccountPoolDO>,
  realm: string,
  providerId: string,
  credential: ProviderCredential,
  call: (credential: ProviderCredential) => Promise<T>,
): Promise<{ credential: ProviderCredential; value: T }> {
  try {
    return { credential, value: await call(credential) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // ⚠️ 判据要**宽**，因为各家的鉴权错误文案千差万别：
    // - WorkBuddy: `auth_error` / `upstream 401`
    // - Raccoon:   `code=200003` + `authorization_verify_error`
    // - Cline:     `http=401` + `Unauthorized`
    // - 通用:       `403` / `Forbidden` / `token` / `unauthorized`
    //
    // 实测踩到：只匹配 `auth_error|401|403|Unauthorized|token` 时，
    // Raccoon 的 `code=200003` 不含这些词 → 续期从不触发 →
    // 账号明明有**有效的** refresh token（手工验证能换到新令牌）却一直 401。
    //
    // 宁可偶尔多试一次续期（续期失败会走 catch 落回原错误），
    // 也不要漏掉真正的鉴权失败。
    // ## 🔴 必须复用 `isAuthLikeFailure`，不要在这里另写一份正则
    //
    // 这里原先是一份**独立的**旧正则：`invalid.?token` / `token.?expir`。
    // 而 `gateway/server.ts` 的同名判据早已改成
    // `invalid[\W_]+(?:\w+[\W_]+){0,2}?token`（因为 `.?` 漏掉了
    // minimax 的 `invalid access token`）。
    //
    // ⇒ 两份判据分叉的后果：minimax 令牌过期时，**`/v1/models` 不会续期**
    //   （只有对话路径靠 401 兜底才活）—— 目录里那一家的模型会整批消失，
    //   用户以为「这家没模型了」。
    //
    // ⚠️ 这是本项目「同一个 bug 只修一半」的第 3 次（前两次见
    // `clientGone` 与 SSE 前缀解析）。**同一条判据只能有一个实现。**
    const status = error instanceof Error && 'httpStatus' in error
      ? (error as { httpStatus: number }).httpStatus
      : 0
    if (!isAuthLikeFailure(status, message)) throw error

    const provider = findProvider(providerId)
    if (provider?.refresh === undefined) throw error

    // ⚠️ 走续期统一入口（单飞 + 重读比对 + DO 租约），不要裸调 refresh：
    // 目录路径与网关/cron 并发时，同一把一次性 RT 会被消费多次。
    const fresh = await refreshAndPersist({
      pool, realm, providerId, credential,
      refresh: (c) => provider.refresh!(c, AbortSignal.timeout(30_000)),
    })
    console.warn(`[refresh] ${providerId} 续期成功，已回写凭据`)
    return { credential: fresh, value: await call(fresh) }
  }
}

/**
 * 把设备码登录拿到的凭据转成该供应商的 `ProviderCredential`。
 *
 * ## ⚠️ 为什么必须走供应商自己的 `parseCredential`（不要手搓字段）
 *
 * 手搓会漏掉 `extras`，而 `extras` 里有两个字段是**主流程必需**的：
 * - `realm`：决定账号落到哪个 `AccountPoolDO` **分片** —— 落错分片等于
 *   「账号存进去了，但按 realm 查永远查不到」（`/admin/import` 同样从
 *   `credential.extras['realm']` 取分片，见本文件的导入端点）；
 * - `enterpriseId`：续期请求的必填头 `X-Enterprise-Id`，漏了企业账号**永远续期失败**
 *   （`src/providers/buddy.ts:194-196` 明确记了这条）。
 *
 * `domain` 也必须落实：`AccountPoolDO.migrateBuddyIds` 用
 * 「`provider === 'workbuddy'` **且** domain 不含 `workbuddy.ai`」判定为
 * 「本项目早期把国内版叫 workbuddy 时存下的账号」并迁到 `buddy`
 * （`src/pool/AccountPoolDO.ts:178-181`）。国际版登录若 domain 为空串，
 * 刚存进来的国际账号会被这条迁移**误判成国内账号**（静默、且要重新登录才能恢复）。
 * 故国际版缺 domain 时补上本轮登录**实际使用**的固定域名 —— 这不是编造：
 * 下面 `/admin/providers/login/start` 的 workbuddy 分支恒用该域名发起登录。
 */
function toProviderCredential(providerId: string, cred: LoginCredential): ProviderCredential {
  const provider = findProvider(providerId)
  if (provider === undefined) {
    throw new Error(`未知供应商「${providerId}」，无法把登录结果转成凭据`)
  }
  return provider.parseCredential({
    accessToken: cred.accessToken,
    refreshToken: cred.refreshToken,
    expiresAt: cred.expiresAt,
    domain:
      cred.domain !== ''
        ? cred.domain
        : providerId === WORKBUDDY_INTL.id
          ? 'www.workbuddy.ai'
          : '',
    // ⚠️ realm 用**本轮登录请求的** realm，不靠 domain 猜：
    // 上游 token 响应里未必带 domain，而 `parseAuthDocument` 在缺 domain 时会
    // 回落 `cn`（`src/upstream/import.ts:166-167`）—— 国际版会被错判成国内版。
    realm: cred.realm,
    uid: cred.uid,
    enterpriseId: cred.enterpriseId,
    nickname: cred.nickname,
  })
}

/**
 * 把供应商登录拿到的凭据加密落盘（与 `/admin/import` 同一套 key 规则）。
 *
 * ⚠️ 存储 key 的加前缀规则必须与导入路径**完全一致**，
 * 否则同一个账号会因为「登录进来」和「导入进来」而变成两条记录。
 *
 * ⚠️ **分片由凭据里的 `realm` 决定**（不是由调用方传进来的 stub 决定）：
 * `realm` 是「这个账号属于哪个 `AccountPoolDO` 分片」的唯一真相源，
 * 与 `/admin/import` 取分片的口径一致。若改为「调用方传哪个 stub 就存哪个分片」，
 * 国际版（realm=global）登录会被存进 cn 分片 —— 表现为「登录成功，但账号列表为空」，
 * 且极难归因。故这里自己按 `extras['realm']` 取 stub。
 */
/**
 * 存储 key 的**唯一**构造规则（登录落盘与批量导入共用）。
 *
 * ## 🔴 为什么不能按「是不是默认供应商」决定加不加前缀（真实故障）
 *
 * 改前规则是 `providerId === DEFAULT_PROVIDER ? uid : \`${providerId}:${uid}\``。
 * 它把「存储 key 的形状」绑在了**一个会变的配置值**上，代价是：
 *
 * - 默认供应商从 buddy 改成 Trae 之后，**同一个 Trae 账号**在改动前落盘是
 *   `trae:12345`、改动后是 `12345` —— 两条记录指向同一份凭据，
 *   账号列表里出现重复项，而旧账号的冷却/停用标记仍挂在旧 key 上
 *   （表现：禁用了旧的那条，新的那条照旧可用）。
 * - 更糟的是**历史 buddy 账号**：它们存的是**裸 uid**（没有前缀），
 *   若规则改成「都加前缀」，这些账号会全部读不到。
 *
 * ## ⇒ 现行规则：**按供应商 id 白名单**，与默认供应商彻底无关
 *
 * - **只有 `buddy`**：**裸 uid**。
 *   它在「默认供应商 = buddy」时期就是裸 uid（当时的规则是
 *   `providerId === DEFAULT_PROVIDER ? uid : \`+p+:+\`+uid+\``），
 *   既有国内账号全部是这个形状。
 * - **`workbuddy`（国际版）**：**带前缀** `workbuddy:<uid>`。
 *   ⚠️ 它在旧规则下**不是**默认供应商 ⇒ 历史数据一直是**带前缀**的。
 *   本轮我一度把它也写进「裸 uid」白名单（理由是「两个腾讯变体同族」）——
 *   那是**错的**，后果是实测到的真实现象：
 *   同一个 `zihang518@gmail.com` 在 `global` 分片里出现**两条**记录
 *   （`workbuddy:46a2…` 是旧的、`46a2…` 是本次新导的），
 *   而停用/冷却标记仍挂在旧 key 上（表现：禁用了旧的那条，新的照旧可用）。
 * - 其余所有供应商：`<provider>:<uid>`。
 *
 * ⚠️ 这条规则**是持久化格式**：改动它等于改数据的物理地址。改之前必须
 * 同时提供迁移（读写两侧都要认旧 key），否则就是把既有账号「弄丢」。
 */
const BARE_UID_PROVIDERS: ReadonlySet<string> = new Set(['buddy'])

/** 构造账号的存储 key（见 {@link BARE_UID_PROVIDERS} 的规则说明）。 */
function storageUidFor(providerId: string, uid: string): string {
  return BARE_UID_PROVIDERS.has(providerId) ? uid : `${providerId}:${uid}`
}

async function persistProviderCredential(
  env: Env,
  credential: ProviderCredential,
  now: number,
): Promise<Record<string, unknown>> {
  const providerId = credential.provider
  /*
   * 🔴 **落库前补齐昵称**（真实缺陷，2026-12-12）。
   *
   * 用户反馈：「商汤和 qodercn 的用户名又不行了」。
   *
   * 根因：设备码/扫码登录的令牌响应里**没有用户名**，两个适配器都为此写了
   * 补全函数（`fetchQoderUserNickname` / `enrichRaccoonCredential`），
   * 但**没有任何地方调用它们** —— `fetchQoderUserNickname` 全仓库只有定义与注释。
   *
   * 于是 `nickname` 永远停在适配器的兜底值（qoder 是 `uid`，raccoon 是
   * `Raccoon <uid>`），面板上显示成一串 UUID，看起来就是「用户名丢了」。
   *
   * ⚠️ 补全**必须在这里做**而不是在各登录分支：登录入口有 20 多处（设备码、
   * 扫码、粘贴回调、API 密钥…），逐处加必然漏；而它们全部经由本函数落库。
   *
   * ⚠️ 补全失败**不能**影响落库（昵称只是展示信息）。
   */
  let finalCredential = credential
  try {
    if (providerId === 'qoder' || providerId === 'qodercn') {
      const { fetchQoderUserNickname } = await import('./providers/qoder.js')
      const name = await fetchQoderUserNickname(providerId, credential, AbortSignal.timeout(10_000))
      if (name !== undefined && name.trim() !== '') {
        finalCredential = { ...credential, nickname: name.trim() }
      }
    } else if (providerId === 'raccoon') {
      const { enrichRaccoonCredential } = await import('./providers/raccoon.js')
      const enriched = await enrichRaccoonCredential(credential, AbortSignal.timeout(10_000))
      // ⚠️ 只有真拿到东西才采信：`enrich` 失败时**原样返回**，
      // 直接赋值会把 uid 稳定化那次也算成功，实际什么都没补。
      if (enriched.nickname !== credential.nickname || enriched.uid !== credential.uid) {
        finalCredential = { ...credential, nickname: enriched.nickname }
      }
    } else if (providerId === 'minimax' || providerId === 'minimaxintl') {
      /*
       * 🔴 MiniMax 的昵称要**另查端点**（真实缺陷，2026-12-13）。
       *
       * 登录响应只有 access_token / expires_in / refresh_token / scope / token_type，
       * **不含身份**；而 access_token 又不是 JWT ⇒ 解不出 sub。
       * 于是昵称一直停留在 `stableKeyOf(accessToken)`（`minimax-59f3…` 这种）。
       *
       * 端点与判据见 `fetchMinimaxIdentity` 的说明（参考项目真机实测）。
       */
      const { fetchMinimaxIdentity } = await import('./providers/minimax.js')
      const name = await fetchMinimaxIdentity(providerId, credential, AbortSignal.timeout(10_000))
      if (name !== undefined && name.trim() !== '') {
        finalCredential = { ...credential, nickname: name.trim() }
      }
    }
  } catch (error) {
    console.warn(
      `[login] ${providerId} 昵称补全失败（不影响登录）：`,
      error instanceof Error ? error.message : String(error),
    )
  }

  const storageUid = storageUidFor(providerId, finalCredential.uid)
  const realm = finalCredential.extras['realm'] ?? 'cn'
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  await pool.createAccount(
    { uid: storageUid, nickname: finalCredential.nickname, realm, provider: providerId },
    now,
  )
  await pool.revive(storageUid, now, undefined, true)
  await pool.putCredential(storageUid, finalCredential, now)
  return { done: true, provider: providerId, uid: storageUid, nickname: finalCredential.nickname, realm }
}

/**
 * 找出某供应商的账号**实际在哪个分片**。
 *
 * ## ⚠️ 为什么必须有它（实测踩到：「国际版的模型管理不了」）
 *
 * 账号按凭据的 `extras.realm` 分片存放（WorkBuddy 国际版在 `global`），
 * 而模型的「启用/停用」列表是**按供应商存在分片里**的
 *（`disabledModels`，见 `AccountPoolDO`）。
 *
 * 所有管理类端点原先一律 `body.realm ?? 'cn'` —— 于是对国际版：
 * 读的是 cn 分片（那里没有它的停用记录，看起来「一个都没关」），
 * 写也写进 cn 分片（**真正的账号在 global，读的时候根本看不到**）。
 * 用户的表现就是「开关点了没反应 / 管理不了」。
 *
 * 规则：先用调用方指定的分片；若该分片里**这个供应商一个账号都没有**，
 * 就回退到另一个。只在「一个都没有」时回退，避免把
 *「有账号但都在冷却」误判成「该换分片」。
 */
async function realmForProvider(
  env: Env,
  providerId: string,
  requested: string | undefined,
): Promise<string> {
  const candidates = requested === undefined || requested === '' ? ['cn', 'global'] : [requested]
  for (const realm of candidates) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const has = (await pool.listAccounts(realm, Date.now())).some(
      (a) => (a.provider ?? LEGACY_PROVIDER) === providerId,
    )
    if (has) return realm
  }
  // 都没账号：用调用方指定的（或默认 cn），让后续逻辑如实报「没有账号」
  return requested === undefined || requested === '' ? 'cn' : requested
}

/**
 * 写「停用模型」列表 —— 写到**该供应商账号所在的规范分片**，
 * 并把同一批 id 从**另一个分片**清掉（自愈）。
 *
 * ## ⚠️ 为什么必须清另一个分片（实测踩到）
 *
 * 修复前所有管理端点都写 `realm='cn'`，于是 WorkBuddy 国际版的停用记录
 * 被写进了 **cn** 分片（而它的账号在 global）。后来读的时候是**两个分片合并**，
 * 于是「在 global 里启用」之后，cn 分片里那条陈旧记录仍然把模型标成已停用 ——
 * 表现为「开关点了返回 ok，但状态没变」，用户说「管理不了」。
 *
 * 所以写入时必须**双写清理**：规范分片设成新值，另一个分片把同批 id 删掉。
 * 这样无论历史脏数据在哪，下一次写操作都会把它纠正过来（自愈，无需手工迁移）。
 */
async function writeDisabledModels(
  env: Env,
  providerId: string,
  realm: string,
  mutate: (current: Set<string>) => void,
): Promise<number> {
  const canonical = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
  const current = new Set(await canonical.getDisabledModels(providerId))
  mutate(current)
  await canonical.setDisabledModels(providerId, [...current])

  // ⚠️ 另一个分片**镜像**成同一份列表（不是「按 current 过滤」）。
  //
  // 我第一版写成 `otherList.filter((id) => !current.has(id))` —— 那是错的：
  // 它保留的是「canonical 里**仍然**停用的 id」，于是当 canonical 本来就是空
  //（WorkBuddy 国际版的停用记录**全在 cn** 分片、global 里一条没有）时，
  // `current` 为空 ⇒ 一个都不删 ⇒ cn 那 29 条陈旧记录原封不动，
  // 合并读取后模型仍显示为停用（用户看到的还是「开关没反应」）。
  //
  // 正确做法是**镜像**：停用状态在逻辑上属于「供应商」而非「分片」，
  // 故两个分片最终应持有同一份列表。这样无论历史脏数据落在哪，
  // 任何一次写操作都会把它纠正过来（自愈），也不需要手工迁移。
  const otherRealm = realm === 'cn' ? 'global' : 'cn'
  const other = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(otherRealm))
  const finalList = [...current]
  const otherList = await other.getDisabledModels(providerId)
  const same =
    otherList.length === finalList.length && otherList.every((id) => current.has(id))
  if (!same) {
    await other.setDisabledModels(providerId, finalList)
  }
  return current.size
}

/**
 * 找出登录会话**实际存在哪个分片**（cn / global）。
 *
 * ⚠️ 必须两个都查：账号按凭据的 `realm` 分片存放，而登录会话与账号同分片 ——
 * WorkBuddy 国际版的会话在 `global`，其余家在 `cn`。只查 `cn` 会让国际版登录
 * 永远回「会话不存在或已过期」（会话就在隔壁分片里）。
 *
 * ⚠️ 这是**免鉴权路径（浏览器回调）与鉴权路径共用**的查找：两边必须
 * 用同一套规则，否则会出现「回调说会话在 global、轮询只找 cn」这类撕裂。
 */
async function findLoginSession(
  env: Env,
  state: string,
): Promise<
  { realm: string; payload: Record<string, unknown>; pool: DurableObjectStub<AccountPoolDO> } | undefined
> {
  if (state === '') return undefined
  for (const realm of ['cn', 'global']) {
    const probe = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const session = (await probe.getLoginSession(state, Date.now())) as Record<string, unknown> | undefined
    // ⚠️ 连同**命中分片的 stub** 一起返回：调用方要就地更新会话
    // （cline 的设备码节流状态每轮都要写回），自己按 realm 重建 stub
    // 容易写错分片，而写错分片的表现是「节流失效」这种静默故障。
    if (session !== undefined) return { realm, payload: session, pool: probe }
  }
  return undefined
}

/** 从会话载荷里安全读字符串（缺失/类型不符返回空串）。 */
function sessionString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  return typeof value === 'string' ? value : ''
}

/** 从会话载荷里安全读数值（缺失/类型不符返回 `undefined`）。 */
function sessionNumber(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 终态落盘前的**原子 claim**：消费掉登录会话（读出即删），防并发双轮询
 * 重复落盘、回调材料被重放消费。返回 undefined 表示已被别的请求消费。
 *
 * ⚠️ claim 后落盘失败必须把载荷 save 回去（见 restoreLoginSession），
 * 否则一次瞬时失败就让用户整轮登录作废 —— 原有「落盘成功才清会话」
 * 的重试语义要保留，claim 只是把删除提前到落盘之前并原子化。
 */
async function claimLoginSession(
  pool: DurableObjectStub<AccountPoolDO>,
  state: string,
  now: number,
): Promise<Record<string, unknown> | undefined> {
  const claimed = (await pool.consumeLoginSession(state, now)) as Record<string, unknown> | undefined
  return claimed !== null && typeof claimed === 'object' ? claimed : undefined
}

/** claim 后落盘失败时把会话载荷恢复回去（保留原过期时刻）。 */
async function restoreLoginSession(
  pool: DurableObjectStub<AccountPoolDO>,
  state: string,
  payload: Record<string, unknown>,
  now: number,
): Promise<void> {
  const expiresAt = sessionNumber(payload, 'expiresAt') ?? (now + 10 * 60 * 1000)
  await pool.saveLoginSession(state, payload, expiresAt).catch(() => {})
}

/**
 * 渲染**浏览器回跳登录**的结果页（codearts 与 trae 共用）。
 *
 * ## 为什么是**纯静态 HTML**
 *
 * 页面必须**不带任何脚本**：面板的 CSP 是 `default-src 'none'; script-src 'self'`，
 * 而这里复用同一套安全头（`securityHeaders()`）。要放脚本就得放开
 * `unsafe-inline`，那等于放弃 XSS 防护（`src/panel/index.ts` 的原注释）。
 * 用户只需要「看一眼说明 + 点回面板」，静态 HTML 完全够用。
 *
 * ⚠️ 所有插值都经 `escapeHtml`：`detail` 可能包含**上游原文**
 * （如 ticket 端点返回的错误文案），不转义就是反射型 XSS。
 *
 * ## ⚠️ 为什么两家必须共用（而不是各写一份）
 *
 * codearts 与 trae 的回调页做的是**同一件事**（告诉用户「回面板去，凭据由面板
 * 写」），差异只有标题与说明文字。各写一份必然漂移 —— 上一轮 codearts 的页面
 * 就出现过「文案说有脚本、实际没有」这种只有一处改到的问题。
 * 故这里只保留**一个**渲染函数，两家传不同文案。
 */
function loginCallbackPage(input: {
  status: number
  ok: boolean
  title: string
  detail: string
}): Response {
  const color = input.ok ? '#1a7f37' : '#b42318'
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:640px;margin:12vh auto;padding:28px 32px;background:#161b22;border:1px solid #30363d;border-radius:12px">
<h1 style="margin:0 0 12px;font-size:20px;color:${color}">${escapeHtml(input.title)}</h1>
<p style="margin:0 0 18px;line-height:1.7;font-size:14px;color:#c9d1d9">${escapeHtml(input.detail)}</p>
<p style="margin:0 0 8px;line-height:1.7;font-size:14px;color:#8b949e">
凭据由<b>面板</b>负责写入（本页不写任何凭据）。请回到面板查看结果，无需关闭本页。
</p>
<p style="margin:18px 0 0"><a href="/panel/" style="color:#58a6ff;font-size:14px">返回管理面板</a></p>
</main>
</body>
</html>`
  return new Response(body, {
    status: input.status,
    headers: { ...securityHeaders(), 'content-type': 'text/html; charset=utf-8' },
  })
}

/** HTML 转义（回调页会插入上游原文，必须转义）。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 浏览器落点：`GET /login/codearts/callback/<state>?secret=…`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 浏览器是被华为**重定向**过来的，它带不了 `Authorization` 头。
 * 故这里**不能**用管理密钥，改用 `state` 本身作为能力凭证：
 * - `state` 是 32 字节 CSPRNG（{@link generateCodeArtsLoginState}），不可猜；
 * - 它绑定到一个**已经存在**的 `codearts` 登录会话（`kind === 'codearts'`），
 *   所以回调**永远无法**给任意其它供应商写凭据 —— 供应商只能来自会话载荷，
 *   **绝不**从 URL 参数取；
 * - 会话 10 分钟过期（{@link CODEARTS_LOGIN_STATE_TTL_MS}），且用完即删。
 *
 * ## 为什么 `state` 在**路径**里
 *
 * 见 `src/providers/codearts.ts` 的 {@link CODEARTS_LOGIN_CALLBACK_PATH} 注释：
 * 参考实现的回调 URL 不带 query（`login.ts:26`），故无法推断华为是「合并 query」
 * 还是「字符串拼 `?secret=`」；state 放路径里对两种行为都成立。
 * 同时这里对 query 形态（`?state=`）与最坏情况的「`state=x?secret=y`」都做了
 * 兼容解析，见下方剥离逻辑。
 *
 * ## 为什么真正的轮询不在这里阻塞
 *
 * 浏览器在等这一份响应，不能堵着它两分钟。故：
 * - 立刻回一个静态提示页；
 * - `ctx.waitUntil` 里**尽力**轮询 8 次（约 8 秒），成功就把凭据材料写回会话；
 * - 真正的权威是 `GET /admin/providers/login/poll`（面板每 3 秒调一次），
 *   它既读回这里的结果、也能自己再打一次 ticket 端点。
 * 这样即使 `waitUntil` 被 Worker 提前回收（它只是尽力而为），登录也不会失败。
 */
/**
 * 从华为回调的 query 里解出 `state` 与 `secret`（**纯函数**）。
 *
 * ## ⚠️ 为什么必须抽出来（而不是留在回调处理器里）
 *
 * 「手动粘贴回调链接」那条路径（`/admin/providers/login/submit-callback`）也要
 * 解析**同一种** URL。若在那边再写一遍参数提取，就会出现两份实现 ——
 * 而本仓库反复踩过「同一个 bug 只修一半」（`parseSseLine` 那次最典型：
 * 一处容忍 `data:` 无空格、另一处不容忍，于是错误帧永远扫不到）。
 *
 * 故判据只此一份：回调处理器与手动提交都调它。
 *
 * ## 三种完成信号都要认（实测）
 *
 * 1. `?secret=<值>` —— 标准形态；
 * 2. `?fingerprint=<base64(URL)>` —— 解出内层 URL，从它的 query 取 token；
 *    ⚠️ 实测它**未必带 token**（可能只是 `/doer/login?...` 自身地址）；
 * 3. `?token=` / `access_token` / `accessToken` / `authCode` —— 直接回传。
 *
 * @returns `secret` 为**空串**表示「还没完成」（不是错误）
 */
export function parseCodeArtsCallbackQuery(
  search: URLSearchParams,
): { state: string; secret: string; fingerprintToken: string } {
  let state = search.get('state') ?? ''
  let secret = search.get('secret') ?? ''

  // ② `fingerprint` 内层 URL 的 token（解不出就留空，不当作错误）
  let fingerprintToken = ''
  const fingerprintRaw = search.get('fingerprint') ?? ''
  if (fingerprintRaw !== '') {
    try {
      // Workers 里没有 Buffer，用 atob 解 base64（含 URL-safe 变体）
      const normalized = fingerprintRaw.replaceAll('-', '+').replaceAll('_', '/')
      const decoded = atob(normalized)
      const inner = new URLSearchParams(new URL(decoded).search)
      fingerprintToken = inner.get('token')
        ?? inner.get('access_token')
        ?? inner.get('accessToken')
        ?? inner.get('authCode')
        ?? ''
    } catch {
      // 解码失败：不当作错误（它可能只是我们看不懂的中间态），继续走 secret 分支
    }
  }

  // ⚠️ 最坏情况：上游把 `?secret=` 直接拼在了已有 query 后面，
  // 于是 state 变成 `"<state>?secret=<secret>"`。剥出来，否则两边都拿不到。
  const questionMark = state.indexOf('?')
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    if (secret === '') secret = inner.get('secret') ?? ''
    state = state.slice(0, questionMark)
  }

  // ③ 直接回传 token
  const directToken = search.get('token')
    ?? search.get('access_token')
    ?? search.get('accessToken')
    ?? search.get('authCode')
    ?? ''
  if (directToken !== '') secret = secret === '' ? directToken : secret

  return { state, secret, fingerprintToken }
}

async function handleCodeArtsCallback(
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)
    ? decodeURIComponent(path.slice(CODEARTS_LOGIN_CALLBACK_PATH.length + 1))
    : ''
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''
  let secret = params.get('secret') ?? ''

  /**
   * ⚠️ **`fingerprint` 是华为的另一种回传形态**（实测用户反馈里出现）。
   *
   * 参考实现**同时**处理两种（`login.ts:187-200` 与 `:201`）：
   * - `?secret=<值>` → 拿它去 ticket 端点换凭据；
   * - `?fingerprint=<base64(URL)>` → 解出那个 URL，从它的 query 里取
   *   `token` / `access_token` / `accessToken` / `authCode`（`pickToken`，
   *   `login.ts:149-155`）。
   *
   * 我们的实现**原先只有 `secret` 分支** —— 若华为回的是 `fingerprint`，
   * 我们会直接判「回调参数不完整」，用户看到的就是一直等不到结果。
   *
   * ⚠️ `fingerprint` 里的 URL **未必带 token**：实测用户反馈里那个
   * fingerprint 解出来只是 `/doer/login?...` 自身的地址（没有 token 字段）——
   * 那种情况下它**不是**完成信号，应继续当作「等待中」，而不是报错。
   * 故这里只在**真的解出 token** 时才认它。
   */
  // ⚠️ 三种完成信号的解析**只有一份实现**（`parseCodeArtsCallbackQuery`），
  // 手动提交回调的那条路径也调它 —— 见该函数头部的说明。
  let fingerprintToken = ''
  {
    const parsed = parseCodeArtsCallbackQuery(params)
    // state 已在上面从**路径**取过；路径优先，故只在路径为空时采用 query 的。
    if (state === '') state = parsed.state
    if (secret === '') secret = parsed.secret
    fingerprintToken = parsed.fingerprintToken
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 用户报障：华为登录完成后面板一直停在「等待授权中…」。
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `secret` 的值 —— 它是换取凭据的能力凭证，
  // 写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[codearts-callback] 收到回跳：path=${redactedPathForLog(path)} `
    + `params=[${[...params.keys()].join(',')}] `
    + `secretLen=${secret.length} stateLen=${state.length}`,
  )

  // 用户在华为页面上取消授权：不是错误，但要如实说明（参考实现只回 400）。
  const upstreamError = params.get('error') ?? params.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = params.get('error_description') ?? params.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `华为侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  // ⚠️ `fingerprint` 里解出 token 时，它**等价于** `secret`（都是完成信号），
  // 故不能因为它没带 `secret` 就判「参数不完整」。
  if (state === '' || (secret === '' && fingerprintToken === '')) {
    // ⚠️ 文案要点明**收到了什么**，便于用户与我们一起定位。
    // 实测用户反馈：华为把他送到了 `/doer/login?...&fingerprint=<base64(当前URL)>`，
    // 那个 fingerprint 解出来**不含 token** —— 即浏览器还没走到回调。
    // 只说「参数不完整」会让人以为是我们这边坏了。
    const got = [...params.keys()].join(', ') || '（无 query 参数）'
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: `这次跳转没有带上可用于换取凭据的 state/secret（实际收到：${got}）。`
        + '请在面板重新发起登录；若反复出现，请把浏览器地址栏内容反馈给我们。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'codearts') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  // ⚠️ 回调单次消费：已收到 secret/credential 时重复回跳（刷新、重放）
  // 不得覆盖已有材料，更不能再触发一轮 ticket 换取。
  if (sessionString(saved.payload, 'secret') !== '' || saved.payload['credential'] !== undefined) {
    return loginCallbackPage({
      status: 200,
      ok: true,
      title: '授权已收到，请回到面板',
      detail: '本次登录的回调已经处理过了，无需重复操作。请切回管理面板查看结果。',
    })
  }

  const ticketId = sessionString(saved.payload, 'ticketId')
  if (ticketId === '') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话已损坏',
      detail: '会话里没有 ticket_id，无法换取凭据。请在面板重新发起登录。',
    })
  }

  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设。
  // （`getLoginSession` 不回传 expires_at，故创建会话时把它一并存进载荷。）
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + CODEARTS_LOGIN_STATE_TTL_MS)
  const withSecret: Record<string, unknown> = { ...saved.payload, secret, secretAt: Date.now() }
  await pool.saveLoginSession(state, withSecret, expiresAt)

  // 后台尽力轮询：成功即把**凭据材料**写回会话，供 `/admin/providers/login/poll` 落盘。
  // ⚠️ 这里不调用 `persistProviderCredential`：落盘只有一条路（poll 端点），
  // 避免「回调写一次、轮询又写一次」两处各自演进。
  ctx.waitUntil(
    (async (): Promise<void> => {
      try {
        const material = await pollCodeArtsTicket(ticketId, secret, { maxAttempts: 8, gapMs: 1_000 })
        await pool.saveLoginSession(state, { ...withSecret, credential: material }, expiresAt)
      } catch (error) {
        // 超时是**预期的**（8 次拿不到就交给面板继续），不写任何标记；
        // 只有服务端明确拒绝（非瞬时）才记下原因，让面板如实显示而不是空等。
        const terminal = error instanceof ProviderError && !error.retryable
        if (!terminal) return
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[codearts-login] ticket 换取凭据被拒：${message}`)
        await pool.saveLoginSession(state, { ...withSecret, failed: message }, expiresAt)
      }
    })(),
  )

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完，本服务正在用华为回传的 secret 换取凭据。'
      + '请切回管理面板（本页可以关闭），凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 CodeArts 浏览器登录：把 ticket 换到的材料落盘成正式凭据。
 *
 * 两个来源，优先级明确：
 * 1. 会话里已有 `credential`（回调的后台轮询写进来的）⇒ 直接用；
 * 2. 否则自己再**打一次** ticket 端点（回调的 `waitUntil` 只有 30 秒预算，
 *    且可能被提前回收 ⇒ 面板轮询必须能独立完成这件事）。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，**在这里空等会叠加**成并发
 * 轮询同一个 ticket。按一次的粒度做，整体节奏交给面板。
 */
async function pollCodeArtsLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${failed}` })
  }

  let material: unknown = payload['credential']
  if (material === undefined) {
    const secret = sessionString(payload, 'secret')
    if (secret === '') {
      return json({
        done: false,
        status: 'awaiting_browser',
        // ⚠️ 文案里带上**自查方法**：这条分支意味着「浏览器还没回到本服务」。
        // 用户能据此区分「登录没做完」与「回调没接住」——
        // 前者继续操作即可，后者需要看浏览器地址栏并反馈给我们。
        message: '等待浏览器完成授权…（登录成功后浏览器应自动跳到本服务的「授权完成」提示页。'
          + '若浏览器停在华为页面不动、或跳到别处，请把地址栏内容反馈给我们）',
      })
    }
    const ticketId = sessionString(payload, 'ticketId')
    let outcome
    try {
      outcome = await fetchCodeArtsTicket(ticketId, secret)
    } catch (error) {
      // 明确被拒：记进会话，后续轮询复述同一原因（不静默、也不无限重试）。
      const message = error instanceof Error ? error.message : String(error)
      await pool.saveLoginSession(state, { ...payload, failed: message }, sessionNumber(payload, 'expiresAt') ?? now + CODEARTS_LOGIN_STATE_TTL_MS)
      return json({ done: false, status: 'failed', message: `CodeArts 登录失败：${message}` })
    }
    if (outcome.status === 'pending') {
      return json({ done: false, status: 'pending', message: '已收到授权回调，正在换取凭据…' })
    }
    material = outcome.credential
  }

  // ⚠️ 走 provider 自己的解析（同一套 uid / expiresAt / extras 规则），
  // 保证「登录进来」与「粘贴导入」落成**同一条**账号记录。
  const credential = codeArtsTicketCredentialToProvider(material as never)
  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * 浏览器落点：`GET /login/trae/callback/<state>?<TRAE 回传的凭证>`（**免鉴权**）。
 *
 * ## 为什么不鉴权（以及凭什么安全）
 *
 * 与 codearts 完全同款（见 {@link handleCodeArtsCallback} 的说明）：浏览器是被
 * TRAE **重定向**过来的，带不了 `Authorization` 头，故改用 `state` 本身作为
 * 能力凭证 —— 32 字节 CSPRNG、绑定到一个**已经存在**的 `trae` 会话
 * （`kind === 'trae'`，供应商只来自会话载荷、**绝不**从 URL 取）、10 分钟过期。
 *
 * ## ⚠️ 与 codearts 的两处关键差异
 *
 * 1. **这里不换取凭据，只把材料写回会话。**
 *    TRAE 的 `ExchangeToken` 会**轮换** `refresh_token`（见 `trae.ts` 的
 *    {@link refresh}），而回调的 `ctx.waitUntil` 与面板轮询是**两个独立请求**。
 *    若两边都交换，第二次会用同一个旧 refreshToken 打上游 —— 必然失败，
 *    且可能把第一次拿到的凭据丢掉（`types.ts` 的「轮换型 refresh token 的
 *    操作纪律」）。codearts 能在回调里轮询是因为它的 ticket 换取是**幂等 GET**。
 * 2. **凭证材料必须落在会话里**（`callback` 字段），不能放模块内存 ——
 *    回调与轮询是两个 HTTP 请求，Workers 无跨请求内存（AGENTS.md §4.2）。
 *
 * ## 为什么不需要 `ctx.waitUntil`
 *
 * 这一程只做「解析 URL + 写一次 DO」，没有要等的上游请求，故同步完成即可。
 */
async function handleTraeCallback(
  env: Env,
  url: URL,
  path: string,
): Promise<Response> {
  // ── state：路径优先，其次 query ──
  let state = path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)
    ? decodeURIComponent(path.slice(TRAE_LOGIN_CALLBACK_PATH.length + 1))
    : ''
  const params = url.searchParams
  if (state === '') state = params.get('state') ?? ''

  // ⚠️ 最坏情况的剥离：若 TRAE 把凭证直接拼在了已有 query 后面，我们会解析出
  // `state = "<state>?refreshToken=…"`（与 codearts 的 `?secret=` 同型风险）。
  // 把 query 部分还原成可解析的 search，否则 state 找不到会话、
  // 而凭证又读不到 —— 表现为「回调页报会话不存在」。
  const questionMark = state.indexOf('?')
  let search = params
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    for (const [key, value] of inner) if (!search.has(key)) search.append(key, value)
    state = state.slice(0, questionMark)
  }

  // ⚠️ **诊断日志**（排查「登录后一直显示登录中」必需）。
  //
  // 要判断是「浏览器压根没回跳到我们」还是「回跳了但参数形态与预期不符」，
  // 必须能看见**实际收到的参数名**。
  //
  // ⚠️ 只记**参数名与长度**，不记 `refreshToken` / `userJwt` 的值 ——
  // 它们是能换取凭据的秘密，写进日志等于泄漏（日志会进面板、也可能被导出）。
  console.log(
    `[trae-callback] 收到回跳：path=${redactedPathForLog(path)} `
    + `params=[${[...search.keys()].join(',')}] stateLen=${state.length}`,
  )

  // 用户在 TRAE 页面上取消授权：不是错误，但要如实说明。
  const upstreamError = search.get('error') ?? search.get('error_code')
  if (upstreamError !== null && upstreamError !== '') {
    const description = search.get('error_description') ?? search.get('error_msg') ?? ''
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '授权未完成',
      detail: `TRAE 侧返回了错误：${upstreamError}${description === '' ? '' : `（${description}）`}。请在面板重新发起登录。`,
    })
  }

  if (state === '') {
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调参数不完整',
      detail: '这次跳转没有带上 state。请在面板重新发起登录；'
        + '若反复出现，请改用「粘贴凭据导入」。',
    })
  }

  const saved = await findLoginSession(env, state)
  // ⚠️ **必须**校验 kind：会话是「谁」只能由服务端记的载荷说了算。
  // 不校验就等于允许用任意 state 把凭据写进任意供应商的流程里。
  if (saved === undefined || saved.payload['kind'] !== 'trae') {
    return loginCallbackPage({
      status: 410,
      ok: false,
      title: '登录会话不存在或已过期',
      detail: '会话有效期 10 分钟（浏览器耗时过久会过期）。请回到面板重新点「发起登录」。',
    })
  }

  // ⚠️ 回调单次消费：已有 callback 材料时重复回跳不得覆盖（防重放）。
  if (saved.payload['callback'] !== undefined) {
    return loginCallbackPage({
      status: 200,
      ok: true,
      title: '授权已收到，请回到面板',
      detail: '本次登录的回调已经处理过了，无需重复操作。请切回管理面板查看结果。',
    })
  }

  // ⚠️ 从**拼好的 search** 重建相对 URL 交给 provider 解析：这样上面剥离出来的
  // `state?refreshToken=…` 形态也能被正常解出（provider 只关心凭证参数）。
  const parsed = parseTraeCallback(`/login/trae/callback?${search.toString()}`)
  if (!parsed.ok) {
    // ⚠️ **必须把失败也写回会话**：否则面板只能一直等到超时，
    // 用户看到的是「一直在等待」，而真实原因是「上游换了流程」或「参数名变了」。
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
    const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
    await pool.saveLoginSession(state, { ...saved.payload, failed: parsed.reason }, expiresAt)
    return loginCallbackPage({
      status: 400,
      ok: false,
      title: '回调无法解析',
      detail: `${parsed.reason}。请在面板重新发起登录；若反复出现，请改用「粘贴凭据导入」。`,
    })
  }

  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
  // ⚠️ 回写时必须用**会话原本的过期时刻**（载荷里自带的 `expiresAt`）。
  // 若写成 `Date.now() + TTL`，每次回跳都会把窗口续满 —— 一个被泄漏的 state
  // 就能被无限续期，能力凭证的窗口形同虚设（与 codearts 同款理由）。
  const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)
  await pool.saveLoginSession(
    state,
    { ...saved.payload, callback: parsed.info, callbackAt: Date.now() },
    expiresAt,
  )

  return loginCallbackPage({
    status: 200,
    ok: true,
    title: '授权完成，请回到面板',
    detail: '浏览器这一程已经走完。请切回管理面板（本页可以关闭），'
      + '凭据会自动加密保存到账号池。',
  })
}

/**
 * 完成一次 TRAE 浏览器登录：用回调写下的材料换凭据并落盘。
 *
 * ⚠️ **只有这里调 `ExchangeToken`**（回调只解析、不交换）—— 理由见
 * {@link handleTraeCallback} 的差异说明：该端点会轮换 refreshToken，
 * 两处都调会让第二次必然失败。
 *
 * ⚠️ 单次尝试（不是循环）：面板每 3 秒轮询一次，在这里空等会叠加成并发请求。
 */
async function pollTraeLogin(
  env: Env,
  saved: { realm: string; payload: Record<string, unknown> },
  state: string,
  now: number,
): Promise<Response> {
  const payload = saved.payload
  const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))

  // 终态失败：反复轮询不会有别的结果，如实复述原因（而不是让面板空等到超时）。
  const failed = sessionString(payload, 'failed')
  if (failed !== '') {
    return json({ done: false, status: 'failed', message: `TRAE 登录失败：${failed}` })
  }

  // 已有材料 ⇒ 只做「换凭据 + 落盘」，不再看浏览器那一程。
  // 还没有 ⇒ 说明回调尚未到达，如实告诉面板「等浏览器」。
  //
  // ⚠️ 换取失败**不写 `failed`**：`ExchangeToken` 的 5xx / 429 是瞬时的
  // （`traePostJson` 已标 `retryable`），写死会让用户必须重新发起登录；
  // 而面板会继续轮询，下一次很可能就成功。只有明确的 4xx 才值得记成终态。
  const material = payload['callback']
  if (material === undefined || typeof material !== 'object' || material === null) {
    return json({
      done: false,
      status: 'awaiting_browser',
      message: '等待浏览器完成授权…（登录后浏览器会跳到本服务的提示页，回到本面板即可）',
    })
  }

  const machineId = sessionString(payload, 'machineId')
  const deviceId = sessionString(payload, 'deviceId')
  if (machineId === '' || deviceId === '') {
    return json({
      done: false,
      status: 'failed',
      message: 'TRAE 登录失败：登录会话缺少 machine_id / device_id，请重新发起登录',
    })
  }

  let credential: ProviderCredential
  try {
    credential = await exchangeTraeCallback(
      material as never,
      { machineId, deviceId },
      { nowMs: now },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const terminal = error instanceof ProviderError && !error.retryable
    if (terminal) {
      const expiresAt = sessionNumber(payload, 'expiresAt') ?? (now + TRAE_LOGIN_STATE_TTL_MS)
      await pool.saveLoginSession(state, { ...payload, failed: message }, expiresAt)
      return json({ done: false, status: 'failed', message: `TRAE 登录失败：${message}` })
    }
    // 瞬时失败：如实回一句，会话保留，面板下一次轮询会重试。
    return json({ done: false, status: 'pending', message: `换取凭据失败，正在重试：${message}` })
  }

  const result = await persistProviderCredential(env, credential, now)
  // 落盘成功后才清会话：失败时保留，用户可继续轮询重试。
  await pool.removeLoginSession(state)
  return json(result)
}

/**
 * Worker 的 `fetch` 入口 —— **带兜底的异常边界**。
 *
 * ## 🔴 为什么必须包这一层（实测缺陷）
 *
 * 原先 `export default { fetch: handle }` 直接暴露业务函数，而 `handle`
 * **完全没有 try/catch**。于是任何一个未捕获的抛出（provider 里某个
 * 解析分支、DO RPC、上游返回了意外形状…）都会变成 Cloudflare 的
 * **裸 `error code: 1101`**：
 *
 * - 客户端只看到 `error code: 1101` + HTTP 500，**不知道发生了什么**；
 * - 我们这边也拿不到可读原因（日志里只有 CF 的内部码）；
 * - 实测触发场景：qoder 排队 3 轮耗尽后（约 122s）抛出的路径。
 *
 * ⚠️ 这与本项目「**绝不静默失败**」（§7.2）的纪律直接冲突 ——
 * `1101` 就是最彻底的静默失败：既没有原因，也没有可操作信息。
 *
 * 故这里加一层边界：把抛出转成**带可读原因**的 500 JSON，
 * 同时在日志里打出完整堆栈（`console.error` 会进 Workers Logs）。
 *
 * ⚠️ **只兜异常，不改行为**：正常路径一个字节都不受影响。
 */
async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    const response = await handleInner(request, env, ctx)
    return isV1Request(request) ? withCors(response) : response
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    // ⚠️ 打完整堆栈进 Workers Logs —— 否则排查时只剩一个 1101。
    // 请求信息也打上（路径 + 方法），但**绝不打 Authorization**。
    const url = (() => { try { return new URL(request.url) } catch { return undefined } })()
    /*
     * 🔴 **内部异常原文不再直接回给客户端**（安全缺陷，2026-12-13）。
     *
     * 原先回的是 `服务内部错误：${message}` —— `message` 可能是
     * `URI malformed`、SQL 报错、DO 报错、甚至上游返回的原始文本。
     * 这些对攻击者是**免费的内部结构情报**（表名、列名、上游实现细节），
     * 对用户却毫无帮助（他看不懂，也无法据此行动）。
     *
     * ⇒ 用一个**关联 ID** 取代原文：用户看到 ID，我们能凭 ID 在日志里
     *   精确定位那次请求。既保留可观测性，又不外泄内部信息。
     */
    const incidentId = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
    console.error(
      `[unhandled] incident=${incidentId} ${request.method} `
      + `${url === undefined ? '(bad url)' : redactedPathForLog(url.pathname)} → ${message}\n${stack}`,
    )
    // 回给客户端**可读原因 + 关联 ID**（而不是 `error code: 1101`，也不泄漏内部细节）。
    const failure = new Response(
      JSON.stringify({
        error: {
          message: `服务内部错误（编号 ${incidentId}）。这通常是一次瞬时故障，请稍后重试；`
            + '若持续出现，把这个编号提供给管理员即可定位。',
          type: 'internal_error',
          code: 'internal_error',
          incidentId,
        },
      }),
      { status: 500, headers: { 'content-type': 'application/json; charset=utf-8' } },
    )
    // ⚠️ 异常分支同样要加 CORS：否则 `/v1/*` 出错时浏览器只会报
    // 「CORS 错误」，把真正的 500 原因**完全遮住**（排查会走大弯路）。
    return isV1Request(request) ? withCors(failure) : failure
  }
}

/**
 * 从请求体里读 `model`（不消费 body）。
 *
 * ⚠️ 用 `request.clone()`：直接 `request.json()` 会把 body 读掉，
 * 后面 `handleChatCompletions` 再读就报 `Body is unusable`。
 * Clone 是标准做法（两路各持一份流）。
 *
 * 读不到 model 时返回空串（由调用方决定怎么处理 —— 不要在这里报错，
 * 因为「model 缺失」的真实报错应该由网关层给出更准确的文案）。
 */
async function peekModel(request: Request): Promise<string> {
  // ## 🔴 为什么不再 `request.clone().json()`（CPU 优化，2026-12-07）
  //
  // 用户报「用着用着就报 CPU 占用高」。实测（Node，同构 JSON）：
  //
  // | body 大小 | 完整解析一次 | 解析两次 |
  // |---|---|---|
  // | 64 KiB  | 0.45 ms | 0.90 ms |
  // | 256 KiB | 1.23 ms | 2.47 ms |
  // | 1 MiB   | **4.84 ms** | **9.68 ms** |
  //
  // 而这里**只是为了拿一个 `model` 字段**就把整个 body 解析一遍，紧接着
  // `handleChatCompletions` 里的 `readJsonCapped` **又解析一遍**。
  // 1 MiB 的请求（带图片/长上下文很常见）光这一步就吃掉 9.7 ms ——
  // **几乎等于 Free 计划全部 10 ms CPU 预算**，后面还要转发、记账、渲染 SSE。
  //
  // ⇒ 改为**只读前 64 KiB 做轻量扫描**：`model` 是 OpenAI 协议的必填字段，
  //   客户端几乎总是把它写在 body 最前面（我们的校验也要求它必填）。
  //   扫不到就返回空串（后续 `readJsonCapped` 还会读到真实值并给出准确的 400）。
  //
  // ⚠️ 扫描失败**绝不能**影响正确性：这里只是「尽早知道模型名用于鉴权/记账」，
  //   真正的一致性判据在 `handleChatCompletions` 里。
  const PEEK_BYTES = 64 * 1024
  try {
    const reader = request.clone().body?.getReader()
    if (reader === undefined) return ''
    let received = 0
    const chunks: Uint8Array[] = []
    // 🔴 **绝不能 `await reader.cancel()`**（我踩过，2026-12-07）
    //
    // 实测：`request.clone()` 的 reader 在只读了一部分后调 `cancel()`，
    // 这个 Promise **永不 resolve**（Node 上 3 秒超时实测挂住）。
    // 后果不是「泄漏一点内存」，而是**每个对话请求直接卡死**。
    //
    // ⇒ 读够就 `break`，**不 cancel**：tee 的另一半由下游 `readJsonCapped`
    //   完整消费，未读数据的清理交给 GC 与请求结束时的回收。
    while (received < PEEK_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      chunks.push(value)
      received += value.length
    }
    // 拼接（只到上限附近，字节量很小）
    const head = new Uint8Array(Math.min(received, PEEK_BYTES))
    let offset = 0
    for (const c of chunks) {
      const take = Math.min(c.length, head.length - offset)
      if (take <= 0) break
      head.set(c.subarray(0, take), offset)
      offset += take
    }
    // ⚠️ 用 `stream: true` 的 TextDecoder：多字节字符可能正好切在窗口边界，
    // 不带它会产出 U+FFFD 并把后面的字段名一起搅掉。
    const text = new TextDecoder().decode(head)
    return scanModelField(text)
  } catch {
    return ''
  }
}

/**
 * 从（可能是截断的）JSON 文本里扫出 `"model":"…"`。
 *
 * ⚠️ 用正则而不是 `JSON.parse`：截断的文本本来就不是合法 JSON，
 * 而我们要的只是**一个字段**，不必付出解析整棵树的代价。
 * 匹配失败返回空串 —— 调用方会退化成「先按无模型名鉴权」，
 * 真实校验仍在 `handleChatCompletions`。
 */
function scanModelField(text: string): string {
  const m = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (m === null) return ''
  try {
    // 反转义（`\"` / `\\` / `\uXXXX` 等）
    return JSON.parse(`"${m[1] ?? ''}"`) as string
  } catch {
    return m[1] ?? ''
  }
}

/** 子密钥守卫的结果。 */
interface V1Guard {
  /** 非 `undefined` 时应直接返回它（鉴权失败）。 */
  denied?: Response
  /** 命中的子密钥上下文（主密钥时为 `undefined`）。 */
  key?: SubkeyContext
}

/**
 * `/v1/*` 的鉴权与配额守卫。
 *
 * ## 为什么必须在这一层做（而不是在 `handleInner` 的鉴权段）
 *
 * 模型白名单需要请求体里的 `model` 字段，而请求体只能读一次 ——
 * 在鉴权段读了，后面的网关就拿到了一个已消费的 body。
 * 故把「需要模型才能判的鉴权」推到网关入口，用 `request.clone()` 预读。
 *
 * ## 记账时机（关键）
 *
 * **放行时立即占请求数名额**，不等响应结束 —— 否则流式响应会到最后一刻
 * 才计数，并发请求会全部穿过配额检查（配额形同虚设）。
 * token 则在流结束后由 `settleUsage` 补录（那时才知道）。
 */
async function guardV1(
  request: Request,
  env: Env,
  cached: AuthResult | undefined,
): Promise<V1Guard> {
  const model = await peekModel(request)
  const auth = cached ?? (await authenticate(request, env, model))

  if (auth.kind === 'none') {
    return {
      denied: json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401),
    }
  }
  if (auth.kind === 'admin') return {}
  if (auth.kind === 'rate-limited') {
    const seconds = Math.max(1, Math.ceil(auth.retryAfterMs / 1000))
    const denied = json(
      { error: { message: `鉴权失败次数过多，请 ${seconds} 秒后再试`, type: 'rate_limit_exceeded' } },
      429,
    )
    denied.headers.set('retry-after', String(seconds))
    return { denied }
  }
  if (auth.kind === 'subkey-denied') {
    // ⚠️ 被拒也要记一笔（`rejected`）—— 用户排查「为何调用不了」时
    // 在面板上能看到「有 N 次被拒」，而不是只看到「没用过」。
    // 但**不**计入 requests（配额不该因为被拒而消耗）。
    try {
      await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')).recordApiKeyRejected({
        id: auth.record.id,
        ip: clientIpOf(request),
        model,
      })
    } catch {
      // 记账失败不影响拒绝结果
    }
    return {
      denied: json({ error: { message: auth.reason, type: 'permission_error' } }, auth.status),
    }
  }

  // 命中可用子密钥：
  // ⚠️ 模型白名单已在 `authenticate` 里查过（它拿着同一份 `model`），
  // 这里是第二道防线：防止有人后续改动走到这条路径时绕过。
  if (model !== '' && !modelAllowed(model, auth.record.limits.models)) {
    return {
      denied: json({ error: { message: `模型 ${model} 不在允许列表内`, type: 'permission_error' } }, 403),
    }
  }

  // ⚠️ 这里**不再占名额**（PR3）：占额移到 handleChatCompletions 解析完
  // 请求体之后原子预留（能按真实 body 估算 token，且判定与占用同段完成）。
  // count_tokens 不占额（纯本地估算，既有语义保持）。
  // ⚠️ IP 在**这里**读（拿的是原始 request），随上下文传下去 ——
  // `/v1/responses` 会新造 Request，届时 CF-Connecting-IP 已经不在头里了。
  return { key: { record: auth.record, ip: clientIpOf(request) } }
}

/** 真正的业务路由（异常由上面的 {@link handle} 统一兜住）。 */
async function handleInner(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname

  /**
   * `/v1/*` 本次请求的鉴权结果（`undefined` = 尚未判定）。
   *
   * ⚠️ 之所以用变量在函数作用域里传递，而不是每个分支各自调一次
   * `authenticate`：鉴权要读 DO（两三次往返），一个请求只能鉴一次；
   * 且 `/v1/chat/completions` 的 prompt 里就带着模型名，
   * 「先暂存结果、到分支里再用」能让模型白名单在同一处生效。
   */
  let v1Auth: AuthResult | undefined

  // ── 免鉴权：存活探针（不含任何敏感信息） ──
  if (path === '/healthz') {
    return json({ ok: true, service: 'free-llm-router' })
  }

  // ── 管理面板静态资源（**免鉴权**，但统统加安全响应头） ──
  // ⚠️ 为什么页面可以免鉴权：它不含任何敏感信息（不知道有哪些账号、也不知道 token）。
  // 真正的数据都在 /admin/* 与 /v1/* 后面，一律要 Bearer 密钥。
  // 页面把口令存 localStorage、每个请求带 Authorization 头 ——
  // 刻意不用 cookie（cookie 会自动附带，需要额外 CSRF 防护；Authorization 头不会）。
  const asset = panelAsset(path)
  if (asset !== undefined) {
    // ⚠️ 登录页有自己的 CSP：它含一个真实 `<form>`，而 `form-action 'none'`
    // 会把提交拦下并在控制台报错（见 `CSP_LOGIN` 的说明）。
    const isLoginPage = path === '/login' || path === '/login/'
    const headers = isLoginPage ? loginSecurityHeaders() : securityHeaders()
    return new Response(asset.body, {
      status: 200,
      headers: { ...headers, 'content-type': asset.contentType },
    })
  }

  // ── /chat 静态资源（**免鉴权**，理由与面板完全相同） ──
  //
  // ⚠️ 聊天页同样不含任何敏感信息：它不知道有哪些账号、也不知道任何 token。
  // 真正的数据在 `/chat/api/*`（要 Bearer）与 `/v1/*`（要 Bearer）后面。
  // 页面把密钥存 localStorage、每个请求带 Authorization 头 —— 不用 cookie。
  //
  // ⚠️ **必须放在 `/chat/api/*` 的路由之前**：`chatAsset` 只匹配精确路径
  //（不含 `/chat/api/...`），故两者不会冲突，但顺序上先判静态资源更省一次
  // 字符串比较（静态资源请求量远大于 API）。
  const chatFile = chatAsset(path)
  if (chatFile !== undefined) {
    return new Response(chatFile.body, {
      status: 200,
      // ⚠️ 聊天页有自己的 CSP：它含真实 `<form>`（连接密钥那一步），
      // `form-action 'none'` 会拦掉提交（见 `CSP_CHAT` 的说明）。
      headers: { ...chatSecurityHeaders(), 'content-type': chatFile.contentType },
    })
  }

  // ── /chat/api/*：聊天记录的读写（**必须鉴权**） ──
  //
  // ⚠️ 放在这里而不是 `/v1/*` 那一段：它走的是**子密钥或主密钥**，
  // 但语义是「管理自己的聊天记录」，与模型网关无关。
  // 数据隔离由 DO 实例边界保证（见 `chat/tenant.ts`）。
  if (path === '/chat/api' || path.startsWith('/chat/api/')) {
    // ⚠️ `handleChatApi` 的返回类型是 `Response | undefined`（它先判前缀再分发），
    // 但这里已经确认过前缀，故它必然返回响应。
    // 兜底一个 404 而不是 `!` 断言：万一将来它改了判据变成不认某个子路径，
    // 我们想要的是一条可读的 404，而不是运行时的 `undefined` 响应。
    const chatResponse = await handleChatApi(request, env, path)
    return chatResponse ?? json({ error: { message: '未知的聊天接口', type: 'not_found' } }, 404)
  }


  // ── /favicon.ico：返回**真正的图标**（不能是 204） ──
  //
  // 🔴 **这里返回 204 会让 `<link rel="icon">` 完全失效**（用户报障，2026-11-27）
  //
  // 浏览器对**每个**页面都会自动请求 `/favicon.ico`（即使已写了 `<link>`）。
  // 原实现返回 `204 No Content` —— 那样确实「不报错」，但浏览器会把这个
  // 204 当作「本站图标就是这个空响应」，于是**标签页图标始终空白**，
  // 而我们写在 HTML 里的 `<link rel="icon">` 根本轮不到生效。
  // 用户看到的就是「加了图标还是不显示图标」。
  //
  // ⚠️ 这个坑极隐蔽：`<link rel="icon">` 单独看完全正确、CSP 也放行了、
  // curl 抓 HTML 也能看到该标签 —— 只有**真的用浏览器打开**才暴露，
  // 因为决定权在浏览器那次额外请求上。
  //
  // ⇒ 改为返回与 `<link>` **同源同内容**的 SVG（常量集中在 panel/index.js，
  //   两处各写一份必然漂移）。
  if (path === '/favicon.ico') {
    return new Response(FAVICON_SVG, {
      status: 200,
      headers: {
        ...securityHeaders(),
        'content-type': 'image/svg+xml; charset=utf-8',
        // 静态资源可缓存；但别缓存太久，否则图标更新后用户看不到
        'cache-control': 'public, max-age=86400',
      },
    })
  }

  // 老的 /chat 前缀（无尾斜杠）重定向到带斜杠，避免相对路径解析错误
  if (path === '/chat') {
    return new Response(null, { status: 302, headers: { location: '/chat/' } })
  }

  // 老的 /panel 前缀（无尾斜杠）重定向到带斜杠，避免相对路径解析错误
  if (path === '/panel') {
    return new Response(null, { status: 302, headers: { location: '/panel/' } })
  }

  // ── CodeArts 浏览器登录回调（**免鉴权**，见 handleCodeArtsCallback 的说明） ──
  //
  // ⚠️ 必须放在下面的鉴权检查**之前**：浏览器是被华为重定向过来的，
  // 带不了 `Authorization` 头。安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL
  // + 绑定 codearts 会话）保证，不靠密钥。
  if (path === CODEARTS_LOGIN_CALLBACK_PATH || path.startsWith(`${CODEARTS_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleCodeArtsCallback(env, ctx, url, path)
  }

  // ── TRAE 浏览器登录回调（**免鉴权**，见 handleTraeCallback 的说明） ──
  //
  // ⚠️ 与 codearts 同款，必须在鉴权检查**之前**：浏览器是被 TRAE 重定向过来的。
  // 安全性由 `state`（32 字节 CSPRNG + 10 分钟 TTL + 绑定 trae 会话）保证。
  if (path === TRAE_LOGIN_CALLBACK_PATH || path.startsWith(`${TRAE_LOGIN_CALLBACK_PATH}/`)) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET', ...securityHeaders() } })
    }
    return await handleTraeCallback(env, url, path)
  }

  // ── 鉴权 ──
  //
  // ## 两套凭据
  //
  // 1. **主密钥**（Worker secret `API_KEY`）—— 全量权限：面板、`/admin/*`、`/v1/*`；
  // 2. **子密钥**（自定义 API Key）—— **只能**调 `/v1/*`，且受配额/IP/模型限制。
  //
  // ⚠️ 子密钥走的是「先放行、后记账」：模型白名单要从**请求体**里读，
  // 而请求体只能读一次，故对话路径的鉴权推到 `guardV1()` 里做
  //（它用 `request.clone()` 预读 model，不消费原 body）。这里只处理：
  //   - `/admin/*` 与面板：**只认主密钥**（子密钥不得触管理面）；
  //   - `/v1/models`：无请求体，在这里就能判完；
  //   - 其余 `/v1/*`：交给各分支自己的 `guardV1()`。
  const isV1 = path.startsWith('/v1/')
  // ⚠️ `/messages*` 是 `/v1/messages*` 的别名（Anthropic 官方客户端会直接用
  // 不带 `/v1` 的形态），必须与 v1 同口径 —— 否则 CORS 预检与鉴权都会不一致
  //（见 `authorized()` 与 {@link CORS_ALLOW_HEADERS} 的说明）。
  const isV1Api = isV1 || path === '/messages' || path === '/messages/count_tokens'

  // ⚠️ CORS 预检：浏览器调用方会先发 `OPTIONS`。必须在**鉴权之前**处理 ——
  // 预检请求**不带** `Authorization`（那是浏览器的规定），
  // 它落到鉴权分支就只会拿到 401，于是真正的请求永远不会发出。
  if (isV1Api && request.method === 'OPTIONS') {
    return withCors(new Response(null, { status: 204 }))
  }

  if (isV1) {
    // `/v1/models` 没有请求体（拿不到模型名）⇒ 在这里就能判完。
    // `/v1/chat/completions` 与 `/v1/responses` 需要请求体里的 model，
    // 放到下面的分支里用 `guardV1` 判。
    if (path === '/v1/models') {
      const auth = await authenticate(request, env, '')
      if (auth.kind === 'none') {
        return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
      }
      if (auth.kind === 'rate-limited') {
        const seconds = Math.max(1, Math.ceil(auth.retryAfterMs / 1000))
        const denied = json(
          { error: { message: `鉴权失败次数过多，请 ${seconds} 秒后再试`, type: 'rate_limit_exceeded' } },
          429,
        )
        denied.headers.set('retry-after', String(seconds))
        return denied
      }
      if (auth.kind === 'subkey-denied') {
        // ⚠️ 被拒也要记一笔（`rejected`）—— 否则面板上「用量全 0、却调不通」
        // 看不出发生了什么。与 `guardV1` 的处理保持一致。
        try {
          await env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn')).recordApiKeyRejected({
            id: auth.record.id, ip: clientIpOf(request), model: '',
          })
        } catch { /* 记账失败不影响拒绝结果 */ }
        return json({ error: { message: auth.reason, type: 'permission_error' } }, auth.status)
      }
      v1Auth = auth
      // ⚠️ **子密钥必须在这里占名额**。
      //
      // 实测缺陷：一开始只在 `guardV1`（对话路径）里计数，于是
      // `/v1/models` 可以**无限次**调用而不消耗任何配额 —— 面板上
      // 「请求数」永远是 0，用户会以为配额统计坏了。
      //
      // 为什么不把「列模型」当免费操作：既然它走同一个网关、同一个鉴权、
      // 消耗同一份上游连接预算，把它排除在外只会让「用量」这个数字
      // 与实际发生的调用对不上 —— 而一个对不上的配额表比没有配额表更糟。
      if (auth.kind === 'subkey') {
        // 原子占请求数名额（PR3；列模型不预留 token）
        const reserved = await reserveQuota(
          env, { record: auth.record, ip: clientIpOf(request) }, '', 0,
        )
        if (!reserved.ok) {
          return json({ error: { message: reserved.message, type: 'rate_limit_exceeded' } }, reserved.status)
        }
      }
    }
    // 其余 `/v1/*` 不在鉴权（`v1Auth` 仍是 `undefined`）——见各分支。
  } else if (isV1Api) {
    /*
     * 🔴 **`/messages*` 别名必须走与 `/v1/*` 相同的鉴权口径**（真实缺陷，2026-12-13）。
     *
     * `isV1Api` 早就把 `/messages` 与 `/messages/count_tokens` 算进来了
     *（为了 CORS 预检），但**鉴权分支只判 `isV1`**（`path.startsWith('/v1/')`）。
     * 于是同一个子密钥：
     * - `POST /v1/messages` ⇒ 走 `guardV1` ⇒ **200**
     * - `POST /messages`     ⇒ 走下面的 `authorized()`（只比主密钥）⇒ **401**
     *
     * 症状是「Anthropic 官方客户端（它直接打 `/messages`）用子密钥一直 401，
     * 而同一个 Key 打 `/v1/messages` 正常」—— 用户完全看不出是路径差异。
     *
     * ⇒ 别名路径在这里**不拦**（交给下面各自的 `guardV1`），
     * 与 `/v1/*` 保持同一条判据。CORS 预检也已经在上面按 `isV1Api` 处理过。
     */
  } else {
    const authz = await authorized(request, env)
    if (!authz.ok) {
      if (authz.retryAfterMs !== undefined) {
        const seconds = Math.max(1, Math.ceil(authz.retryAfterMs / 1000))
        const response = json(
          { error: { message: `鉴权失败次数过多，请 ${seconds} 秒后再试`, type: 'rate_limit_exceeded' } },
          429,
        )
        response.headers.set('retry-after', String(seconds))
        return response
      }
      return json({ error: { message: 'Missing or invalid API key', type: 'authentication_error' } }, 401)
    }
  }

  // ── 登录：发起（返回授权 URL 给前端/用户） ──
  if (path === '/admin/login/start' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string; provider?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    // ⚠️ 按供应商选登录域：
    // - `buddy`（国内版）→ `copilot.tencent.com`
    // - `workbuddy`（国际版）→ `www.workbuddy.ai`
    // 两家的 `/v2/plugin/auth/state` 协议完全相同，只是域名不同
    // （实测国际版返回 `https://www.workbuddy.ai/login?platform=CLI&state=...`）。
    const loginProvider = body.provider ?? LEGACY_PROVIDER
    // ⚠️ **realm 由供应商决定，不由客户端决定**。
    // 国际版账号必须落 `global` 分片，且会话也必须存在同一个分片里，
    // 否则轮询时找不到会话（轮询按 realm 分片逐个查）。
    // 面板历史上对所有供应商都传 `realm: 'cn'` —— 一律照收的话，
    // 国际版账号会被存进 `cn` 分片，表现为「登录成功但账号列表里没有它」。
    const realm = loginProvider === WORKBUDDY_INTL.id ? 'global' : (body.realm ?? 'cn')
    const bases = resolveUpstream(env)
    const chatBase = loginProvider === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : bases.chat
    try {
      const { state, authUrl } = await startLogin({ chatBase, realm })
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      await pool.saveLoginSession(
        state,
        { realm, provider: loginProvider, createdAt: Date.now() },
        Date.now() + LOGIN_STATE_TTL_MS,
      )
      return json({ ok: true, state, authUrl, realm, provider: loginProvider, expiresInMs: LOGIN_STATE_TTL_MS })
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
        502,
      )
    }
  }

  // ── 登录：轮询（用户完成授权后返回凭据并落盘加密） ──
  if (path === '/admin/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state')
    if (state === null || state === '') return json({ error: { message: 'state 必填' } }, 400)

    const now = Date.now()
    // 会话存在哪个 realm 的分片里：先试 cn，再试 global。
    // ⚠️ 这是刻意的简化：两个 realm 各查一次比维护一张全局索引表便宜，
    // 且账号数少（1–3 个）时开销可忽略。
    for (const realm of ['cn', 'global']) {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const session = (await pool.getLoginSession(state, now)) as
        | { realm: string; provider?: string; createdAt: number }
        | undefined
      if (session === undefined) continue

      // ⚠️ 按**会话里记的供应商**选登录域与 realm：
      // 会话是发起时写下的，比客户端在轮询阶段的任何输入都可信。
      const providerId = session.provider ?? LEGACY_PROVIDER
      const bases = resolveUpstream(env)
      const chatBase = providerId === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : bases.chat
      const sessionRealm = providerId === WORKBUDDY_INTL.id ? 'global' : session.realm

      let credential
      try {
        credential = await pollLogin({ chatBase, realm: sessionRealm, state })
      } catch (error) {
        return json(
          { error: { message: error instanceof Error ? error.message : String(error), type: 'login_poll_failed' } },
          502,
        )
      }

      // 还没完成授权：不是错误，继续轮询
      if (credential === undefined) return json({ done: false, message: '等待授权中' })

      // 安全边界：uid 会被用作 storage key，必须校验
      if (!isValidUid(credential.uid)) {
        return json(
          { error: { message: '上游返回的 uid 含非法字符，已拒绝入库', type: 'invalid_uid' } },
          502,
        )
      }

      // ⚠️ 落盘走与其它供应商**同一条路**（`persistProviderCredential`）。
      //
      // 之前这里直接存 `pollLogin` 的原始结果（`LoginCredential`），
      // 它**没有 `provider` 与 `extras`** —— 于是：
      // 1. `buddy.refresh()` 读 `credential.extras['realm']` 会抛 TypeError，
      //    表现为「登录进来的账号一到期就废」；
      // 2. 国际版凭据的 `extras.realm` 丢失，账号落不到 `global` 分片。
      // 转换一次即两个问题同时消掉，且与 `/admin/import` 的落盘形状一致。
      const providerCredential = toProviderCredential(providerId, { ...credential, realm: sessionRealm })
      const result = await persistProviderCredential(env, providerCredential, now)
      // 只有在**落盘成功之后**才清会话 —— 失败时保留，用户可继续轮询重试
      await pool.removeLoginSession(state)

      // ⚠️ 只回非敏感字段：**绝不回 token**
      return json({ ...result, encrypted: true })
    }

    return json({ error: { message: 'unknown or expired state（请重新发起登录）', type: 'unknown_state' } }, 404)
  }

  // ── 删除账号（连带凭据；不可逆，故要求显式确认字段） ──
  // ── 按账号启用/停用（面板的「停用 / 启用」按钮） ──
  //
  // ⚠️ 与 `/admin/accounts/remove` 的区别：这个**可逆**，故**不需要 confirm**。
  // 用户点错了再点一次就好，加确认反而烦。
  if (path === '/admin/accounts/toggle' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      uid?: string; realm?: string; disabled?: boolean
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    if (typeof body.disabled !== 'boolean') {
      return json({ error: { message: 'disabled 必须是布尔值' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const ok = await pool.setAccountDisabled(body.uid, body.disabled, Date.now())
    if (!ok) return json({ error: { message: '账号不存在' } }, 404)
    return json({ ok: true, uid: body.uid, disabled: body.disabled, realm })
  }

  if (path === '/admin/accounts/remove' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ uid?: string; realm?: string; confirm?: boolean }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    // ⚠️ 删除不可逆，要求显式 confirm —— 防手滑把账号删了
    if (body.confirm !== true) {
      return json(
        { error: { message: '删除不可逆，需在请求体里带 "confirm": true', type: 'confirm_required' } },
        400,
      )
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    // ⚠️ 连带 purge TaskRunner 状态：否则删号后任务队列/context 还在，
    // alarm 会继续拿已删账号跑步（取不到凭据、401 收尾），且「删账号」
    // 的预期（状态一并消失）不成立。TaskRunner 按 uid 命名，与 realm 无关。
    // 先 purge 再删凭据/账号：purge 失败时账号还在，用户可重试删除。
    await env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(body.uid)).purge(body.uid)
    await pool.removeCredential(body.uid)
    await pool.removeAccount(body.uid)
    return json({ ok: true, removed: body.uid, realm })
  }

  // ── 按供应商发起设备码登录 ──
  //
  // ⚠️ 只有**导出完整登录流程**（start + poll 两个函数）的供应商能走这里。
  // 其余家即便声明了 `login: true` 也无法从本服务发起 —— 见各 provider 的
  // `capabilities.loginBlockedReason`（这是刻意如实声明的，不是遗漏）。
  if (path === '/admin/providers/login/start' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      provider?: string; realm?: string; phone?: string
      /**
       * 登录方式（仅 loomy 用）：`'wechat'` 走微信扫码，缺省走短信。
       *
       * ⚠️ 两种方式**都可行**（微信流程全是出站 HTTPS）——
       * 见 `providers/loomy.ts` 的 `capabilities.login` 注释（那里更正过
       * 一条「微信不可行」的错误判断）。
       */
      mode?: string
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const providerId = body.provider ?? ''
    // ⚠️ 会话分片必须与**账号将要落入的分片**一致，否则轮询时找不到会话
    //（轮询按 realm 逐个分片查，见 `/admin/providers/login/poll`）。
    /*
     * ⚠️ 登录会话必须落在**账号将要落入的同一个分片**。
     *
     * `minimaxintl` 的凭据现在带 `extras.realm = 'global'`（见
     * `minimax.ts` 的 `parseCredential` 包装），若会话仍存 `cn`，
     * 就会出现「会话在 cn、账号在 global」的分裂 —— 轮询虽能跨分片找到会话，
     * 但后续按 realm 的管理操作会两边都看不到完整状态。
     */
    const loginRealm = body.realm ?? (
      providerId === WORKBUDDY_INTL.id || providerId === 'minimaxintl' ? 'global' : 'cn'
    )
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(loginRealm))

    // ── qoder（阿里系，国际版）/ qodercn（中国版） ──
    //
    // ⚠️ **两站共用一套设备码流程**，差异只在 `startQoderLogin` 的参数
    // （`buildQoderProduct` 决定 authBase / clientId / openApiBase）。
    // 轮询侧**不需要**再分派：`pollQoderLogin` 从会话里读 `productId`，
    // 会话是发起时写下的，比客户端在轮询阶段的任何输入都可信。
    if (providerId === 'qoder' || providerId === 'qodercn') {
      const { startQoderLogin } = await import('./providers/qoder.js')
      // ⚠️ 必须传对 variant：传错会让用户在**错误的站点**授权，
      // 拿到的令牌打不通对应站的推理端点（401，且看起来像「凭据坏了」）。
      const session = await startQoderLogin(providerId)
      const state = crypto.randomUUID()
      // 会话存 DO（**不返回 verifier 给前端**：那是换取令牌的秘密）
      await pool.saveLoginSession(
        state,
        { provider: providerId, kind: 'qoder', session },
        Date.now() + 15 * 60 * 1000,
      )
      return json({ ok: true, provider: providerId, state, authUrl: session.loginUrl })
    }
    if (providerId === 'zcode') {
      const { startZcodeLogin } = await import('./providers/zcode.js')
      const flow = await startZcodeLogin(AbortSignal.timeout(20_000))
      const state = crypto.randomUUID()
      await pool.saveLoginSession(state, { provider: 'zcode', kind: 'zcode', flow }, Date.now() + 15 * 60 * 1000)
      return json({ ok: true, provider: 'zcode', state, authUrl: flow.authorizeUrl })
    }
    // ── codearts（华为云码道）：新版 IAM OAuth + **粘贴回调 URL** ──
    //
    // ⚠️ 不在 Worker 上监听 127.0.0.1（做不到），也不要求用户本机跑回调服务：
    // 授权页会把浏览器 307 到 `http://127.0.0.1:<port>/oauth/callback`，
    // 页面打不开是**预期的**，但地址栏里那条带 `?code=…` 的 URL 是完整的。
    // 面板让用户把它粘回来，由通用的 `/login/submit-callback` 换凭据。
    //
    // `state` 是登录会话主键（32 字节 CSPRNG）。PKCE verifier 与 DPoP 私钥
    // 只存进会话，**绝不回给前端**。
    if (providerId === 'codearts') {
      try {
        const started = await startCodeArtsBrowserLogin()
        await pool.saveLoginSession(
          started.state,
          {
            provider: 'codearts',
            kind: 'codearts-oauth',
            realm: loginRealm,
            port: started.port,
            codeVerifier: started.codeVerifier,
            dpopPrivateKeyJwk: started.dpopPrivateKeyJwk,
            createdAt: Date.now(),
            expiresAt: started.expiresAt,
          },
          started.expiresAt,
        )
        return json({
          ok: true,
          provider: 'codearts',
          state: started.state,
          authUrl: started.authUrl,
          // 面板据此告诉用户「浏览器会跳到这里、打不开是正常的」
          callbackUrl: `http://127.0.0.1:${started.port}${CODEARTS_OAUTH_REDIRECT_PATH}`,
          port: started.port,
          mode: 'paste-callback',
          realm: loginRealm,
          expiresInMs: started.expiresAt - Date.now(),
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }
    // ── trae（字节 TRAE）：浏览器回跳 + ExchangeToken ──
    //
    // 与 codearts 同型（回调指向**本服务自己的 URL**），但有两处必须照抄的差异：
    //
    // 1. `machine_id` / `device_id` 必须**本次生成并持久化进凭据**
    //    （`trae.ts:17-19`）：它们是设备指纹与签到设备号，且 `device_id`
    //    **逐账号必须互异**（同一天两个账号共用会被「该设备已签到」拦截）。
    //    两者都是 **32 位 hex** —— 不是 16 位纯数字（那是 CodeBuddy 的格式）。
    // 2. `auth_callback_url` 必须是**我们自己的 URL**。参考实现写死
    //    `http://127.0.0.1:18080/authorize`（`trae-oauth.ts:4-11`），那是宿主的
    //    限制；该参数由我们构造并随登录 URL 一起发给 TRAE。
    //    ⚠️ **未验证**：TRAE 是否接受非 localhost 的回调地址 —— 见 trae.ts 文件头。
    //
    // `state` 用 32 字节 CSPRNG（不是 randomUUID）：它是这条免鉴权路径上
    // **唯一**的能力凭证 —— 谁拿到 state，谁就能把浏览器的回跳绑到该会话。
    // 它同时是「回调 URL 的路径段」与「登录会话主键」，必须是**同一个值**。
    if (providerId === 'trae') {
      const state = generateTraeLoginState()
      const machineId = generateMachineId()
      const deviceId = generateDeviceId()
      // 🔴 **发给 TRAE 的回调地址必须是 `127.0.0.1:18080/authorize`**，
      // **不能**是本服务的 URL（用户报障「授权页显示 TRAE 自己的网络错误」的真因）。
      //
      // 见 `TRAE_LOCAL_CALLBACK_URL` 的完整说明：TRAE 的 `auth_type=local`
      // 就是「本机回调」，非回环地址在浏览器那一程会停在 TRAE 的报错页。
      //
      // ⚠️ 注意两者的分工：
      // - `authCallbackUrl` → 发给 TRAE（**固定回环地址**）；
      // - `callbackUrl` → 只写进会话载荷供诊断（用户该粘回的链接形态）。
      const authCallbackUrl = TRAE_LOCAL_CALLBACK_URL
      const callbackUrl = buildTraeCallbackUrl(url.origin, state)
      const authUrl = buildTraeLoginURL(machineId, deviceId, authCallbackUrl)
      const expiresAt = Date.now() + TRAE_LOGIN_STATE_TTL_MS
      // ⚠️ `expiresAt` 也存进载荷：回调回写凭证时要沿用它（否则每次回跳都会把
      // 窗口续满 —— `getLoginSession` 不回传 expires_at，见 store/db.ts:128）。
      await pool.saveLoginSession(
        state,
        {
          provider: 'trae',
          kind: 'trae',
          realm: loginRealm,
          machineId,
          deviceId,
          callbackUrl,
          authCallbackUrl,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'trae',
        state,
        authUrl,
        callbackUrl,
        realm: loginRealm,
        expiresInMs: TRAE_LOGIN_STATE_TTL_MS,
      })
    }
    // ── raccoon（商汤小浣熊）：微信扫码，二维码由**本服务**渲染 ──
    //
    // ⚠️ 与其余家最关键的不同：**没有「服务端下发二维码」这一步**。
    // `qrcode_code` 是**客户端自造**的 32 位 hex（参考实现
    // `src/raccoon-oauth.ts:112-118`），二维码内容是我们自己拼的公开登录页
    //（`buildQrLoginUrl`），服务端只在轮询时认这个 code。
    //
    // 故这条流程**不需要用户点开任何外部链接**：面板直接内联 SVG，
    // 用户用微信扫即可 —— 比「打开浏览器 → 登录 → 回跳」的家更省事。
    //
    // 为什么值得做（用户诉求）：本地 DSH 客户端与本服务此前**共用同一份凭据文件**，
    // 而 raccoon 的 `refresh_token` 是**一次性轮换**的 —— 两边互相续期会把对方顶掉，
    // 账号「用一天就废」。本服务自己扫码后即拥有独立凭据，两边不再打架。
    //
    // ⚠️ 会话存 `cn` 分片：raccoon 的凭据不带 `extras.realm`，
    // 与 buddy 同属国内分片（见 `realmForProvider`）。
    if (providerId === 'raccoon') {
      // ## ⚠️ 2026-11-21：扫码链已死，改走官方浏览器授权链
      //
      // 实测：扫码确认页 `/login/mp` **已 404**（签发本身成功，但用户扫进去
      // 只看到 404 页，界面上零报错）。而轮询端点仍正常 ⇒ 旧实现会一直「耐心
      // 等待」一个永远不会被完成的授权。
      //
      // ⇒ 改用官方现在走的那条：`/authorize` 页 → 回跳 127.0.0.1 带 code →
      // `login_with_authorization_code` 换码。回跳落在本机端口，故与
      // trae / codearts / lobsterai / gemini 同一条路：**手动粘贴回调链接**。
      const { createRaccoonAuthorizeSession } = await import('./providers/raccoon.js')
      const session = createRaccoonAuthorizeSession()
      const state = crypto.randomUUID()
      const expiresAt = Date.now() + RACCOON_LOGIN_STATE_TTL_MS
      await pool.saveLoginSession(
        state,
        {
          provider: 'raccoon',
          kind: 'raccoon',
          realm: loginRealm,
          // ⚠️ 官方页要求的 64 位 hex CSRF 令牌，回跳时原样带回，用于校验
          authorizeState: session.state,
          port: session.port,
          redirectUri: session.redirectUri,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'raccoon',
        state,
        authUrl: session.authorizeUrl,
        redirectUri: session.redirectUri,
        realm: loginRealm,
        expiresInMs: RACCOON_LOGIN_STATE_TTL_MS,
      })
    }
    // ── cline：WorkOS 设备码（**用户码**式，不是扫码也不是回跳） ──
    //
    // ⚠️ 与其余家的关键不同：授权页要用户**手输一个 user code**，
    // 故返回体里带 `userCode`（面板必须显眼地展示它，而不是只给一个链接）。
    //
    // 三步协议（`src/providers/cline.ts` 的「设备码登录」小节，
    // 原始依据 `deepseek-harness-codearts/src/cline-oauth.ts:18-38`）：
    // ① 拿设备码 → ② 轮询 WorkOS token → ③ 注册成 Cline 自己的 token。
    // **第 ③ 步不能省**：WorkOS 的 token 只是「证明你是谁」。
    //
    // ⚠️ 会话里的 `intervalMs` / `nextPollAt` / `deadline` 是**必须持久化**的：
    // 面板每 3 秒发一个**独立** HTTP 请求来轮询，而 Workers 没有跨请求内存
    // —— 把间隔放在模块变量里会随 isolate 回收丢失，于是 `slow_down` 的
    // 累积退避**静默失效**（表现为被 WorkOS 持续限流）。
    //
    // cline 属 `cn` 分片（凭据不带 `extras.realm`，与 buddy 同域）。
    if (providerId === 'cline') {
      const { requestClineDeviceAuthorization } = await import('./providers/cline.js')
      try {
        const started = await requestClineDeviceAuthorization({ signal: AbortSignal.timeout(30_000) })
        const state = crypto.randomUUID()
        const now = Date.now()
        // 设备码自身有效期（上游 `expires_in`，缺省 5 分钟）就是会话期限 ——
        // 会话比设备码活得久没有意义（轮询只会得到 expired_token）。
        const deadline = now + started.expiresInMs
        // ⚠️ 会话 TTL 比 `deadline` **多留 {@link CLINE_LOGIN_SESSION_GRACE_MS}**：
        // 理由见该常量的注释（不留的话设备码一过期，轮询只会拿到
        // 没有 `status` 的「会话不存在」，面板会一直空等）。
        const sessionTtl = deadline + CLINE_LOGIN_SESSION_GRACE_MS
        await pool.saveLoginSession(
          state,
          {
            provider: 'cline',
            kind: 'cline',
            realm: loginRealm,
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            ...started.verificationUriComplete === undefined
              ? {}
              : { verificationUriComplete: started.verificationUriComplete },
            intervalMs: started.intervalMs,
            // 首次轮询也要等满一个 interval（设备码规范要求）
            nextPollAt: now + started.intervalMs,
            deadline,
            createdAt: now,
          },
          sessionTtl,
        )
        return json({
          ok: true,
          provider: 'cline',
          state,
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          // ⚠️ 没有就不编造：面板会回落到 `verificationUri`（用户多输一次 code）
          ...started.verificationUriComplete === undefined
            ? {}
            : { verificationUriComplete: started.verificationUriComplete },
          // `requestClineDeviceAuthorization` 已保证该值 > 0（非法值回落到默认）
          expiresInMs: started.expiresInMs,
          realm: loginRealm,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }

    // ── minimax（MiniMax Code 中国版）：OAuth 设备码 + PKCE 轮询 ──
    //
    // ⚠️ 与 cline 同型（设备码 + 用户码），但三处判据不同，写错会得到
    //「用户还没来得及点授权就报失败」：
    // 1. `pending` 是 **HTTP 200 + status**，而标准 OAuth 是
    //    **非 200 + error=authorization_pending** —— **两种都要认**；
    // 2. PKCE 是 **S256**（`crypto.subtle.digest`，无需 `node:crypto`）；
    // 3. `slow_down` 退避是 **+5 秒**（cline 是 +1），且**累积**。
    // 依据：`deepseek-harness-codearts/src/minimax-oauth.ts:10-16,196-201,276-280`。
    //
    // ⚠️ 账号域是 `account.minimax.cn`，业务域是 `agent.minimax.cn` —— 不可混用。
    if (providerId === 'minimax' || providerId === 'minimaxintl') {
      const { startMinimaxLogin, minimaxSiteFor } = await import('./providers/minimax.js')
      // ⚠️ 站点必须跟着 provider 走：国际版的账号域是 `account.minimax.io`、
      // 业务域是 `agent.minimaxi.com`（实测，见 `MinimaxSite` 的注释）。
      // 传错站点的症状是「授权页打不开 / 令牌换回来却 401」。
      const site = minimaxSiteFor(providerId)
      try {
        const started = await startMinimaxLogin(AbortSignal.timeout(30_000), fetch, site)
        const state = crypto.randomUUID()
        const now = Date.now()
        const deadline = now + started.expiresInSec * 1000
        const sessionTtl = deadline + CLINE_LOGIN_SESSION_GRACE_MS
        await pool.saveLoginSession(
          state,
          {
            provider: providerId,
            kind: 'minimax',
            realm: loginRealm,
            // ⚠️ 设备码 + PKCE verifier 都必须持久化：Workers 无跨请求内存，
            // 放在模块变量里 isolate 一回收就丢，续期/轮询会静默失败。
            deviceCode: started.deviceCode,
            codeVerifier: started.codeVerifier,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            verificationUriComplete: started.verificationUriComplete,
            intervalSec: started.intervalSec,
            // 首次轮询也要等满一个 interval（设备码规范要求）
            nextPollAt: now + started.intervalSec * 1000,
            deadline,
            createdAt: now,
          },
          sessionTtl,
        )
        return json({
          ok: true,
          provider: providerId,
          state,
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          expiresInMs: started.expiresInSec * 1000,
          realm: loginRealm,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }

    // ── loomy（讯飞办公助手）：**短信验证码**登录 ──
    //
    // ## ⚠️ 与其它家都不同：它**没有 loginUrl**，要用户输入
    //
    // 参考实现的注释写得很清楚（`src/loomy-oauth.ts:6-7`）：
    // > 那 7 个都是「返回 loginUrl → 前端 window.open → 轮询 login.poll」。
    // > 短信登录**没有 URL 可打开**，故走「发验证码 → 用户输入 → 提交」三步。
    //
    // ## ✅ 为什么它在 Workers 上**可行**
    //
    // 短信路径是**纯 HTTP 三步**，不需要任何本地回调监听。
    //
    // ⚠️ **更正**：此处曾写「loomy 的微信扫码需要本地服务器承载弹窗页 ⇒ 不可行」。
    // **那个判断是错的** —— 它把「展示二维码的 HTML 壳」与「登录协议本身」
    // 混为一谈。微信流程的每个网络调用都是出站 HTTPS
    //（`open.weixin.qq.com` / `long.open.weixin.qq.com` / `account.xfinfr.com`），
    // 而展示二维码本该由面板渲染 `buildLoomyWechatQrImageUrl(uuid)` 承担。
    // 详见 `providers/loomy.ts` 的 `capabilities.login` 注释。
    //
    // ## 流程
    //
    // 1. `POST {provider:'loomy', phone}` → 发短信，返回 `state`（存 msgid）
    // 2. `POST {provider:'loomy', phone, code, state}` → 校验，拿 session/userid
    //
    // ⚠️ `msgid` 必须持久化在登录会话里（Workers 无跨请求内存）——
    // 丢了它第二步会被服务端判「msgid 无效」，而那个报错与真实原因无关
    //（参考实现 `loomy-oauth.ts:141-144` 专门为此不返回空串）。
    // ── loomy：**微信扫码**（二维码由本服务渲染，与 raccoon 同形态） ──
    //
    // ⚠️ 面板默认给 loomy 走短信（见 `startModalLogin`），
    // 但只要显式传 `mode: 'wechat'` 就走这条 —— 两条路径**都可行**，
    // 因为微信流程全是出站 HTTPS（见 `providers/loomy.ts` 的更正说明）。
    //
    // 流程（`providers/loomy.ts`）：
    // ① 拉微信授权页 → 正则取 `uuid`；
    // ② 面板渲染 `qrImageUrl`（`open.weixin.qq.com/connect/qrcode/<uuid>`）；
    // ③ 轮询 `long.open.weixin.qq.com/connect/l/qrconnect` 拿一次性 `code`；
    // ④ 用 `code` 换 `rcode`（`bindLoomyThirdAccount`）→ 视 `bind` 走 skip 或绑手机号。
    //
    // ── gemini（Google Cloud Code Assist）：浏览器登录 + **手动粘贴回调链接** ──
    //
    // ⚠️ Google 对原生应用**只允许 loopback 重定向**（RFC 8252），
    // 而本项目注册的 `redirect_uri` 就是 `http://localhost:<port>/oauth-callback`
    // —— Worker 收不到那个端口。故与 trae / codearts / lobsterai 同一条路：
    // 让用户把地址栏（带 `?code=…`）粘回来。
    if (providerId === 'gemini') {
      const { buildGeminiAuthUrl } = await import('./providers/gemini.js')
      const state = crypto.randomUUID()
      const expiresAt = Date.now() + GEMINI_LOGIN_STATE_TTL_MS
      await pool.saveLoginSession(
        state,
        { provider: 'gemini', kind: 'gemini', realm: loginRealm, createdAt: Date.now(), expiresAt },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'gemini',
        state,
        authUrl: buildGeminiAuthUrl(state),
        realm: loginRealm,
        expiresInMs: GEMINI_LOGIN_STATE_TTL_MS,
      })
    }

    // ── lobsterai（有道龙虾）：浏览器登录 + **手动粘贴回调链接** ──
    //
    // ⚠️ LobsterAI 的 `redirect_uri` 必须是 `http://127.0.0.1:<port>/auth/callback`
    // （portal 登录页会校验），Worker 收不到那个端口。故与 trae / codearts 同一条路：
    // 让用户把地址栏（带 `?authCode=…`）粘回来。
    //
    // ⚠️ `uuid` / `firstKeyfrom` 必须**随会话持久化**（Workers 无跨请求内存），
    // 且它们最终要进凭据的 `extras` —— 续期请求体要用它们（缺了就续期失败）。
    if (providerId === 'lobsterai') {
      const { createLobsteraiLoginSession } = await import('./providers/lobsterai.js')
      const session = createLobsteraiLoginSession()
      const state = crypto.randomUUID()
      const expiresAt = Date.now() + LOBSTERAI_LOGIN_STATE_TTL_MS
      await pool.saveLoginSession(
        state,
        {
          provider: 'lobsterai',
          kind: 'lobsterai',
          realm: loginRealm,
          uuid: session.uuid,
          firstKeyfrom: session.firstKeyfrom,
          createdAt: Date.now(),
          expiresAt,
        },
        expiresAt,
      )
      return json({
        ok: true,
        provider: 'lobsterai',
        state,
        authUrl: session.loginUrl,
        realm: loginRealm,
        expiresInMs: LOBSTERAI_LOGIN_STATE_TTL_MS,
      })
    }

    // ⚠️ 会话里存 `uuid` 与 `lastErrcode`：轮询**必须原样回传**，
    // 而 Workers 没有跨请求内存（面板每几秒发一个独立请求）。
    if (providerId === 'loomy' && body.mode === 'wechat') {
      const { fetchLoomyWechatUuid, buildLoomyWechatQrImageUrl } = await import('./providers/loomy.js')
      try {
        const uuid = await fetchLoomyWechatUuid(
          crypto.randomUUID().replace(/-/g, ''),
          AbortSignal.timeout(30_000),
        )
        const state = crypto.randomUUID()
        await pool.saveLoginSession(
          state,
          {
            provider: 'loomy',
            kind: 'loomy-wechat',
            realm: loginRealm,
            uuid,
            // ⚠️ 长轮询要求带上一次的 errcode（`last` 参数），
            // 故它必须**持久化**，不能放模块变量。
            lastErrcode: '',
            createdAt: Date.now(),
          },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: 'loomy',
          state,
          // 面板用 `<img src>` 直接显示（微信官方图片端点，无需前端 QR 库）
          qrImageUrl: buildLoomyWechatQrImageUrl(uuid),
          realm: loginRealm,
          expiresInMs: LOOMY_LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `微信二维码获取失败：${message}`, 'wechat_qr_failed')
      }
    }

    if (providerId === 'loomy') {
      const { sendLoomySmsCode } = await import('./providers/loomy.js')
      // 🔴 **必须复用上面已经解析过的 `body`，不能再次 `request.json()`**。
      //
      // ## 实测缺陷（用户报「明明是 11 位号码却发不了验证码」）
      //
      // 原先这里写了 `await request.json()` **第二次**。而 HTTP 请求体是
      // **一次性流** —— 第二次读会抛 `TypeError: body used already`
      //（或 `Unexpected end of JSON input`），被 `.catch(() => ({}))` 吞掉后
      // `phone` 恒为 `''` ⇒ **任何号码都被判「请填写 11 位手机号」**。
      //
      // ⚠️ 症状极具误导性：错误文案说的是「号码格式不对」，而真实原因是
      // **我们没读到号码**。用户会反复检查自己输入的号码。
      // ⚠️ 这类「静默吞掉解析异常」的写法正是本项目明令禁止的
      //（AGENTS.md §7.2「失败必须显式」）—— `.catch(() => ({}))` 让一个
      // 必然失败的操作看起来像「用户传了空值」。
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      // ⚠️ 只做**最基本的**格式检查（11 位数字，1 开头）—— 详细的号码规则
      // 交给上游判（它才知道哪些号段可用）。这里拦的是明显的空值/乱填。
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await sendLoomySmsCode(phone, AbortSignal.timeout(30_000))
        const state = crypto.randomUUID()
        const now = Date.now()
        // ⚠️ 验证码 5 分钟有效（上游 `LOOMY_SMS_CODE_TTL_SECONDS = 300`）。
        //
        // ## 🔴 `expiresAt` 是**绝对时刻**，不是「有效期时长」
        //
        // `saveLoginSession(state, payload, expiresAt)` 的第三个参数
        // **必须是 `Date.now() + TTL` 形态的绝对毫秒时间戳**
        //（见 `AccountPoolDO.ts:767-769` → `writeLoginSession` 直接拿它比 `now`）。
        //
        // ⚠️ 我原先写的是裸的 `5 * 60 * 1000`（= 300000）—— 那是一个
        // **1970-01-01T00:05:00Z** 的时刻 ⇒ 会话**存进去就已经过期** ⇒
        // 第二步必然报「登录会话不存在或已过期，请重新发起登录」，
        // 而第一步明明刚返回成功、验证码也真的发出去了。
        // **教训**：这个参数名是 `expiresAt`（时刻）而非 `ttl`（时长），
        // 凡是「传时长还是时刻」的接口都极易写错，且症状是**静默失效**。
        // 其他调用点全部是 `Date.now() + …`，可对照。
        const expiresAt = now + 5 * 60 * 1000
        await pool.saveLoginSession(
          state,
          { provider: 'loomy', kind: 'loomy-sms', realm: loginRealm, phone, msgid, createdAt: now, expiresAt },
          expiresAt,
        )
        return json({ ok: true, provider: 'loomy', state, phone, needsCode: true })
      } catch (error) {
        return json(
          { error: { message: error instanceof Error ? error.message : String(error), type: 'login_start_failed' } },
          502,
        )
      }
    }
    // ── workbuddy（国际版）：与 buddy 同一套设备码协议，只是换域名 ──
    //
    // ⚠️ 这条分支此前**缺失**，故 `/admin/login/start?provider=workbuddy` 会
    // 落到下面的 501（登录不支持）—— 国际版账号只能靠粘贴凭据导入。
    //
    // 协议逐项对照（国际版与国内版**完全同形**，只有域名不同）：
    // - `POST {base}/v2/plugin/auth/state?platform=CLI` → `state` + `authUrl`
    //   （参考实现 `deepseek-harness-codearts/src/buddy-oauth.ts:134-166`；
    //    入口函数 `src/upstream/auth.ts:96-119` 的 `startLogin`，此处复用）；
    // - 轮询 `GET /v2/plugin/auth/token`、取账号 `GET /v2/plugin/login/account`
    //   （`src/upstream/auth.ts:129-200` 的 `pollLogin`）。
    //
    // ⚠️ realm 必须是 `global`：它决定账号落哪个 `AccountPoolDO` 分片，
    // 也是 `refreshCredential` 选续期域的依据
    //（`global` → `www.workbuddy.ai`，见 `src/upstream/auth.ts:266`）。
    // 且国际版必须**显式传 realm**，不能靠 domain 兜底 —— 见 `toProviderCredential`。
    if (providerId === WORKBUDDY_INTL.id) {
      try {
        const { state, authUrl } = await startLogin({ chatBase: WORKBUDDY_INTL.chatBase, realm: 'global' })
        await pool.saveLoginSession(
          state,
          { realm: 'global', provider: WORKBUDDY_INTL.id, kind: 'buddy', createdAt: Date.now() },
          Date.now() + LOGIN_STATE_TTL_MS,
        )
        return json({
          ok: true,
          provider: WORKBUDDY_INTL.id,
          state,
          authUrl,
          realm: 'global',
          expiresInMs: LOGIN_STATE_TTL_MS,
        })
      } catch (error) {
        return json(
          {
            error: {
              message: error instanceof Error ? error.message : String(error),
              type: 'login_start_failed',
            },
          },
          502,
        )
      }
    }
    return jsonError(
      501,
      `供应商「${providerId}」不支持从本服务发起登录（${providerId === DEFAULT_PROVIDER ? '请用 /admin/login/start' : '请粘贴凭据导入'}）`,
      'login_unsupported',
    )
  }

  // ── loomy 短信登录第 2 步：提交验证码 ──
  //
  // ⚠️ 为什么单独一个端点而不是复用 `/login/poll`：
  // 短信登录**不是轮询** —— 它是「用户输入后主动提交」。
  // 塞进 poll（那是个按 state 查询的 GET）会让两种语义混在一处：
  // poll 是**幂等只读**，而这个**会消费验证码**（提交即用掉）。
  // ⚠️ 更不能做成 GET：验证码会进 URL，落进日志与 Referer。
  if (path === '/admin/providers/login/loomy/sms' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      state?: string; phone?: string; code?: string; realm?: string
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const state = typeof body.state === 'string' ? body.state : ''
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')

    const realm = body.realm === 'global' ? 'global' : 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    // ⚠️ **复用既有的 `findLoginSession`，不要自己再写一遍查找循环。**
    //
    // ## 🔴 实测缺陷（用户报「讯飞登录显示登录会话不存在或已过期」）
    //
    // 我原先自己写了个循环，并把 `getLoginSession()` 的返回值当成
    // 「带 `payload` 包装」的对象去取 `hit.payload` —— **那一层不存在**：
    // `getLoginSession()` 返回的就是**会话载荷本身**（`AccountPoolDO.ts:776-779`）。
    // ⇒ `hit.payload` 恒为 `undefined` ⇒ 第二步**必然**报
    // 「登录会话不存在或已过期」，而第一步明明刚发过验证码。
    //
    // ⚠️ 而 `findLoginSession`（`index.ts:376-392`）**已经**把
    // `{realm, payload: session, pool}` 包好了 —— 它才是那个包装层。
    // **教训：同一个查找逻辑已有共享实现时，不要自己再写一遍** ——
    // 我写的那版把「包装层的形状」搞错了，而这类错误只表现为「查不到」。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-sms') {
      return jsonError(400, '该会话不是短信登录，请重新发起', 'wrong_flow')
    }
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    const phone = typeof saved.payload['phone'] === 'string' ? saved.payload['phone'] : ''
    if (msgid === '' || phone === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid/phone，请重新发起登录', 'session_incomplete')
    }

    const { loginLoomyBySmsCode } = await import('./providers/loomy.js')
    try {
      const result = await loginLoomyBySmsCode(phone, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码是**一次性**的：无论成败都清掉会话，
      // 免得用户拿同一个码重复提交（上游会回「已使用」，那个报错会让人困惑）。
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      // ⚠️ 失败**也清会话**（同上：码已消费）。用户需要重新发码。
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      // ⚠️ 文案要说清「下一步做什么」：用户卡在这里最需要知道的是「重新获取验证码」。
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'sms_failed' } },
        400,
      )
    }
  }

  // ── loomy 微信扫码：补绑手机号（`bind === 0` 时才走到这里） ──
  //
  // 两个动作共用本端点（`action` 区分）：
  //   · `send`  ⇒ 向该手机号下发验证码（`bindLoomySendMsg`）
  //   · `check` ⇒ 校验验证码并完成绑定 + 登录（`bindLoomyCheckCode`）
  //
  // ⚠️ 为什么不复用短信端点：那条走的是 `/login/phone/*`（手机号**直接登录**），
  // 而这里是 `/login/thirdAccount/bind/*`（**给微信账号补绑手机号**）——
  // 端点与语义都不同。混用会让「微信登录」变成「手机号登录」，
  // 用户拿到的账号与他扫的那个微信无关。
  if (path === '/admin/providers/login/loomy/bind' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      state?: string; action?: string; phone?: string; code?: string; realm?: string
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const state = typeof body.state === 'string' ? body.state : ''
    const action = body.action === 'check' ? 'check' : 'send'
    if (state === '') return jsonError(400, 'state 必填（重新发起登录）', 'missing_state')

    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return jsonError(404, '登录会话不存在或已过期，请重新发起登录', 'session_not_found')
    }
    if (saved.payload['kind'] !== 'loomy-wechat') {
      return jsonError(400, '该会话不是微信登录，请重新发起', 'wrong_flow')
    }
    const rcode = typeof saved.payload['rcode'] === 'string' ? saved.payload['rcode'] : ''
    if (rcode === '') {
      // ⚠️ 还没扫码成功就来绑手机号 ⇒ 如实说明，别让用户以为是自己填错了
      return jsonError(400, '尚未完成微信扫码，请先扫码', 'wechat_not_confirmed')
    }

    const { bindLoomySendMsg, bindLoomyCheckCode } = await import('./providers/loomy.js')
    if (action === 'send') {
      const phone = typeof body.phone === 'string' ? body.phone.trim() : ''
      if (!/^1\d{10}$/.test(phone)) {
        return jsonError(400, '请填写 11 位手机号（以 1 开头）', 'invalid_phone')
      }
      try {
        const msgid = await bindLoomySendMsg(rcode, phone, AbortSignal.timeout(30_000))
        // ⚠️ `msgid` 与 `phone` 必须写回会话：校验那一步两个都要用，
        // 而 Workers 无跨请求内存。
        await saved.pool.saveLoginSession(
          state,
          { ...saved.payload, msgid, phone },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({ ok: true, sent: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return jsonError(502, `验证码发送失败：${message}`, 'bind_send_failed')
      }
    }

    // action === 'check'
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    if (!/^\d{4,8}$/.test(code)) return jsonError(400, '请填写收到的验证码', 'invalid_code')
    const msgid = typeof saved.payload['msgid'] === 'string' ? saved.payload['msgid'] : ''
    if (msgid === '') {
      await saved.pool.removeLoginSession(state)
      return jsonError(400, '登录会话缺少 msgid，请重新发送验证码', 'session_incomplete')
    }
    try {
      const result = await bindLoomyCheckCode(rcode, code, msgid, AbortSignal.timeout(30_000))
      // ⚠️ 验证码一次性：无论成败都清会话（与短信端点同口径）
      await saved.pool.removeLoginSession(state)
      return json(await persistProviderCredential(env, result.credential, Date.now()))
    } catch (error) {
      await saved.pool.removeLoginSession(state)
      const message = error instanceof Error ? error.message : String(error)
      return json(
        { error: { message: `验证码校验失败：${message}。请重新获取验证码后再试。`, type: 'bind_failed' } },
        400,
      )
    }
  }

  // ── 登录：**API 密钥表单**（OpenCode Zen） ──
  //
  // ## 为什么单独一个端点，而不塞进 `/admin/providers/login/start`
  //
  // 那条路是「发起 → 拿 state → 轮询会话」的异步流程，而这里是**同步完成**的
  // （表单提交即落盘）。塞进去会让「发起登录」有两种返回形状，面板必须靠
  // 猜测来分派 —— 本项目已经因为「同一个概念两处判据不同」踩过坑（AGENTS.md §9.1e）。
  //
  // ## 安全与纪律
  //
  // - 本端点在下方的**鉴权之后**（与其它 `/admin/*` 一样，必须带管理密钥）；
  // - API 密钥**绝不回显**、**绝不进日志**（落盘由 `persistProviderCredential`
  //   走 AES-GCM 加密）；
  // - ⚠️ 保存前**先校验**：拿 key 打一次只读的 `GET /zen/v1/models`。
  //   实测该端点对无效 key 回 401（不带 Authorization 反而 200），
  //   故「带 key 仍 200」才是真的可用。校验失败**不落盘** ——
  //   否则用户会看到「登录成功」然后在第一次调用时才发现 key 填错了。
  if (path === '/admin/providers/login/api-key' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      provider?: string; apiKey?: string; nickname?: string; realm?: string
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const providerId = typeof body.provider === 'string' ? body.provider : ''
    if (providerId !== 'opencode') {
      return jsonError(400, `供应商「${providerId}」不支持 API 密钥表单登录`, 'login_unsupported')
    }
    const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : ''
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
    if (nickname === '') {
      return jsonError(400, '请填写自定义名称（用于在账号列表里区分不同的 API 密钥）', 'missing_nickname')
    }
    if (nickname.length > 40) {
      return jsonError(400, '自定义名称太长了（最多 40 个字符）', 'nickname_too_long')
    }
    if (apiKey === '') {
      return jsonError(400, '请填写 API 密钥（形如 `sk-…`，或匿名通道的 `public`）', 'missing_api_key')
    }

    const { credentialFromApiKeyLogin, verifyApiKey } = await import('./providers/opencode.js')
    let credential: ProviderCredential
    try {
      // ⚠️ 先构造凭据（它会做形状校验），再校验 key。
      // 顺序不能反：形状不对的输入应该在**打上游之前**就被拒掉。
      credential = credentialFromApiKeyLogin(apiKey, nickname)
    } catch (error) {
      return jsonError(
        400,
        error instanceof Error ? error.message : String(error),
        'invalid_api_key',
      )
    }

    try {
      // 校验是一次只读请求，与分片无关；分片只影响落盘位置（OpenCode 恒为 cn）。
      await verifyApiKey(apiKey, AbortSignal.timeout(15_000))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = error instanceof ProviderError && error.httpStatus === 401 ? 401 : 502
      return jsonError(status, `校验失败，未保存：${message}`, 'api_key_verification_failed')
    }

    const realm = body.realm === 'global' ? 'global' : 'cn'
    const withRealm: ProviderCredential = {
      ...credential,
      extras: { ...credential.extras, realm },
    }
    const result = await persistProviderCredential(env, withRealm, Date.now())
    // ⚠️ 用户**亲手输入**的名称是权威值：同一个 key 重新登录并改名时，
    // `createAccount` 的 `nicknameWorthUpdating` 是保守判据（只补空/uuid），
    // 不会覆盖一个「看起来像样」的旧名字 ⇒ 必须在这里显式 setNickname。
    const storageUid = typeof result['uid'] === 'string' ? result['uid'] : ''
    if (storageUid !== '') {
      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      await pool.setNickname(storageUid, nickname, Date.now()).catch(() => {})
    }
    return json({ ...result, nickname })
  }

  // ── 轮询供应商登录结果 ──
  // ── 登录：**手动提交回调链接**（手机 / 另一台电脑完成授权的兜底路径） ──
  //
  // ## 为什么必须有这个端点
  //
  // 好几家的授权回调都落在 `http://127.0.0.1:<port>/…` —— 那是**桌面客户端**
  // 在自己的机器上监听端口。而 Workers 没有监听 socket（AGENTS.md §2.5 第 2 条），
  // 于是两件事同时发生：
  //
  // 1. 浏览器被上游重定向到 `127.0.0.1:<port>` ⇒ 用户看到**浏览器的**
  //    「无法访问此网站」（不是我们的页面）；
  // 2. 但**地址栏里带着完整凭证材料**（`refreshToken` / `code` / `secret`…）。
  //
  // ⇒ 只要让用户把那条地址**整段粘回来**，我们就能像收到回调一样解析它。
  // 这不需要任何本地端口，也不需要上游配合 —— 它只是「人工搬运一次 URL」。
  //
  // ## 安全
  //
  // 必须带管理密钥（与其它 `/admin/*` 一样，此端点在下方的鉴权之后）。
  // `state` 绑定到**已存在**的登录会话，供应商只从会话载荷取、**绝不**从请求体取
  // —— 否则任何一次提交都能把凭据写进别家的流程里。
  if (path === '/admin/providers/login/submit-callback' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ state?: string; callbackUrl?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const state = typeof body.state === 'string' ? body.state : ''
    const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl.trim() : ''
    if (state === '') return json({ error: { message: 'state 必填（请从面板重新发起登录）' } }, 400)
    if (callbackUrl === '') {
      return json({ error: { message: '请粘贴浏览器地址栏里的完整回调链接' } }, 400)
    }

    const saved = await findLoginSession(env, state)
    if (saved === undefined) {
      return json(
        { error: { message: '登录会话不存在或已过期（有效期 10 分钟），请重新发起登录', type: 'unknown_state' } },
        404,
      )
    }

    const kind = sessionString(saved.payload, 'kind')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
    // ⚠️ 必须用**会话原本的过期时刻**回写（不能续满窗口），与浏览器回调同口径。
    const expiresAt = sessionNumber(saved.payload, 'expiresAt') ?? (Date.now() + TRAE_LOGIN_STATE_TTL_MS)

    // ── TRAE ──
    //
    // 回调形态：`…/authorize?refreshToken=…&userInfo={…}&userJwt={…}`
    // （**直传 token**，不是 OAuth 的 `?code=` 交换）。
    //
    // ⚠️ 与浏览器回调**共用同一份解析**（`parseTraeCallback`），只差「URL 从哪来」。
    // 分叉出第二份解析是本仓库反复踩过的缺陷（「同一个 bug 只修一半」）。
    if (kind === 'trae') {
      const parsed = parseTraeCallback(callbackUrl)
      if (!parsed.ok) {
        // ⚠️ 失败也写回会话（与浏览器回调一致）：否则面板只会一直等到超时，
        // 而真实原因是「粘错了链接 / 上游换了流程」。
        await pool.saveLoginSession(state, { ...saved.payload, failed: parsed.reason }, expiresAt)
        return json({ ok: false, status: 'failed', message: `回调无法解析：${parsed.reason}` }, 400)
      }
      await pool.saveLoginSession(
        state,
        { ...saved.payload, callback: parsed.info, callbackAt: Date.now() },
        expiresAt,
      )
      return json({ ok: true, status: 'accepted', message: '已收到回调材料，正在换取凭据…' })
    }

    // ── codearts（新版 IAM OAuth：授权码 + PKCE + DPoP）──
    //
    // 回调形态：`http://127.0.0.1:<port>/oauth/callback?code=…`
    // （浏览器打不开是正常的；地址栏里保留完整 code URL）。
    //
    // ⚠️ 与旧 ticket 的 `kind === 'codearts'` **不是同一套协议**：
    // 新版用授权码 + 服务端保存的 PKCE verifier / DPoP 私钥换 STS 凭据。
    // 授权码一次性，故这里立刻换；换到的凭据写回会话，由 poll 统一落盘
    //（与其它供应商「提交材料 → 轮询落盘」同一条路，避免两个写入口）。
    if (kind === 'codearts-oauth') {
      const port = sessionNumber(saved.payload, 'port')
      const codeVerifier = sessionString(saved.payload, 'codeVerifier')
      const dpopPrivateKeyJwk = sessionString(saved.payload, 'dpopPrivateKeyJwk')
      if (port === undefined || codeVerifier === '' || dpopPrivateKeyJwk === '') {
        return json(
          { ok: false, status: 'failed', message: '登录会话缺少 PKCE/DPoP 材料，请重新发起浏览器登录' },
          400,
        )
      }
      let code: string
      try {
        code = extractCodeArtsAuthorizationCode(callbackUrl)
      } catch (error) {
        return json(
          { ok: false, status: 'failed', message: error instanceof Error ? error.message : String(error) },
          400,
        )
      }
      try {
        const credential = await exchangeCodeArtsAuthorizationCode({
          code,
          codeVerifier,
          dpopPrivateKeyJwk,
          port,
        })
        await pool.saveLoginSession(
          state,
          { ...saved.payload, credential, credentialAt: Date.now() },
          expiresAt,
        )
        return json({ ok: true, status: 'accepted', message: '已收到授权码，正在换取凭据…' })
      } catch (error) {
        return json(
          { ok: false, status: 'failed', message: error instanceof Error ? error.message : String(error) },
          502,
        )
      }
    }

    // ── codearts（旧 ticket 流程，历史协议）──
    //
    // 回调形态：`/login/codearts/callback/<state>?secret=…`（也可能带
    // `fingerprint` 或直接回传 `token`）。
    //
    // ⚠️ 解析**必须复用** `parseCodeArtsCallbackQuery`（回调处理器用的也是它）——
    // 三种完成信号只允许有一份判据。
    if (kind === 'codearts') {
      // ⚠️ 把粘贴进来的 URL 还原成 search：既接受完整 URL，
      // 也接受用户只复制了 `?secret=…` 那一段（手机上手选时常会这样）。
      const marker = callbackUrl.indexOf('?')
      const search = new URLSearchParams(marker >= 0 ? callbackUrl.slice(marker + 1) : callbackUrl)
      const parsed = parseCodeArtsCallbackQuery(search)
      // ⚠️ 回传的 state 必须与会话一致：粘错链接时静默写进别的会话是危险的。
      if (parsed.state !== '' && parsed.state !== state) {
        return json(
          { ok: false, status: 'failed', message: '这条链接属于另一次登录（state 不一致），请重新发起登录' },
          400,
        )
      }
      const secret = parsed.secret !== '' ? parsed.secret : parsed.fingerprintToken
      if (secret === '') {
        return json(
          {
            ok: false,
            status: 'failed',
            message: '这条链接里没有可用的 secret / fingerprint token —— '
              + '它可能只是登录中间页。请等华为侧真正跳转到 127.0.0.1 之后，再复制那一次的地址。',
          },
          400,
        )
      }
      await pool.saveLoginSession(
        state,
        { ...saved.payload, secret, secretAt: Date.now() },
        expiresAt,
      )
      return json({ ok: true, status: 'accepted', message: '已收到回调材料，正在换取凭据…' })
    }

    // ── raccoon（商汤小浣熊）──
    //
    // 回调形态：`http://127.0.0.1:18082/auth/callback?code=…&state=…`
    // ⚠️ 参数名是 **`code`**（不是 `authorization_code`）—— 后者是换码端点的
    // body 字段，两者是两回事。
    if (kind === 'raccoon') {
      const { parseRaccoonCallback } = await import('./providers/raccoon.js')
      const parsed = parseRaccoonCallback(callbackUrl)
      if (parsed.code === '') {
        return json(
          {
            ok: false,
            status: 'failed',
            message: '这条链接里没有 code —— 它可能只是授权页/中间页。'
              + '请等浏览器跳到 127.0.0.1 那个地址（即使页面报「无法访问」）之后，再复制那一次的地址。',
          },
          400,
        )
      }
      // ⚠️ 回传的 state 必须与会话一致（粘错链接时静默写进别的会话是危险的）。
      const expected = sessionString(saved.payload, 'authorizeState')
      if (parsed.state !== '' && expected !== '' && parsed.state !== expected) {
        return json(
          { ok: false, status: 'failed', message: '这条链接属于另一次登录（state 不一致），请重新发起登录' },
          400,
        )
      }
      await pool.saveLoginSession(
        state,
        { ...saved.payload, authorizationCode: parsed.code, codeAt: Date.now() },
        expiresAt,
      )
      return json({ ok: true, status: 'accepted', message: '已收到授权码，正在换取凭据…' })
    }

    // ── gemini（Google Cloud Code Assist）──
    //
    // 回调形态：`http://localhost:8845/oauth-callback?code=4/0A…&state=…`
    //
    // ⚠️ 解析复用 `parseGeminiCallback`（纯函数，一次性实现）。
    if (kind === 'gemini') {
      const { parseGeminiCallback } = await import('./providers/gemini.js')
      const parsed = parseGeminiCallback(callbackUrl)
      // 用户在 Google 页面点了「取消」：如实报错，不要让面板空等。
      if (parsed.error !== '') {
        await pool.saveLoginSession(
          state,
          { ...saved.payload, failed: `Google 侧返回错误：${parsed.error}` },
          expiresAt,
        )
        return json({ ok: false, status: 'failed', message: `Google 授权未完成：${parsed.error}` }, 400)
      }
      if (parsed.code === '') {
        return json(
          {
            ok: false,
            status: 'failed',
            message: '这条链接里没有 code —— 它可能只是登录页/中间页。'
              + '请等浏览器跳到 localhost 那个地址（即使页面报「无法访问」）之后，再复制那一次的地址。',
          },
          400,
        )
      }
      // ⚠️ 回传的 state 必须与会话一致（粘错链接时静默写进别的会话是危险的）。
      if (parsed.state !== '' && parsed.state !== state) {
        return json(
          { ok: false, status: 'failed', message: '这条链接属于另一次登录（state 不一致），请重新发起登录' },
          400,
        )
      }
      await pool.saveLoginSession(state, { ...saved.payload, code: parsed.code, codeAt: Date.now() }, expiresAt)
      return json({ ok: true, status: 'accepted', message: '已收到授权码，正在换取令牌…' })
    }

    // ── lobsterai（有道龙虾）──
    //
    // 回调形态：`http://127.0.0.1:18081/auth/callback?authCode=…`
    // （也可能走 `?code=` 或把参数放在 `#/login?…` 的 hash 段里）。
    if (kind === 'lobsterai') {
      const { parseLobsteraiCallbackCode } = await import('./providers/lobsterai.js')
      const authCode = parseLobsteraiCallbackCode(callbackUrl)
      if (authCode === '') {
        return json(
          {
            ok: false,
            status: 'failed',
            message: '这条链接里没有 authCode —— 它可能只是登录页/中间页。'
              + '请等浏览器跳到 127.0.0.1 那个地址（即使页面报「无法访问」）之后，再复制那一次的地址。',
          },
          400,
        )
      }
      // ⚠️ `authCode` 是**一次性的**：换码会消耗它，故这里只写回会话，
      // 由轮询去调 `exchangeLobsteraiAuthCode`（单出口，避免重复消耗）。
      await pool.saveLoginSession(state, { ...saved.payload, authCode, authCodeAt: Date.now() }, expiresAt)
      return json({ ok: true, status: 'accepted', message: '已收到授权码，正在换取凭据…' })
    }

    return json(
      {
        error: {
          message: '该供应商不支持手动提交回调链接（只有回调落在 127.0.0.1 的家需要它）',
          type: 'unsupported_provider',
        },
      },
      400,
    )
  }

  if (path === '/admin/providers/login/poll' && request.method === 'GET') {
    const state = url.searchParams.get('state') ?? ''
    // ⚠️ 会话按 realm 分片存放（国际版的在 `global`，其余家在 `cn`）。
    // 查找规则见 findLoginSession（**浏览器的回调路径用的是同一个函数**）。
    const saved = await findLoginSession(env, state)
    if (saved === undefined) return json({ done: false, message: '会话不存在或已过期' })

    const now = Date.now()
    try {
      // ── codearts（新版 IAM OAuth）：提交回调后由这里统一落盘 ──
      //
      // `submit-callback` 已经用一次性授权码换到了凭据并写回会话；
      // 这里只负责落盘与清会话 —— 与其它供应商「提交材料 → 轮询落盘」
      // 同一条路，避免两个写入口。
      if (saved.payload['kind'] === 'codearts-oauth') {
        const credential = saved.payload['credential']
        if (credential === undefined || typeof credential !== 'object' || credential === null) {
          return json({
            done: false,
            status: 'waiting_callback',
            message: '请在面板粘贴登录完成后的回调 URL',
          })
        }
        const claimed = await claimLoginSession(saved.pool, state, now)
        if (claimed === undefined) return json({ done: false, message: '会话已被消费，请查看账号列表' })
        try {
          const result = await persistProviderCredential(
            env, (claimed['credential'] ?? credential) as ProviderCredential, now,
          )
          return json(result)
        } catch (error) {
          await restoreLoginSession(saved.pool, state, claimed, now)
          throw error
        }
      }
      if (saved.payload['kind'] === 'buddy') {
        // ── 设备码登录（buddy 国内版 / workbuddy 国际版），与 `/admin/login/poll` 同口径 ──
        const realm = typeof saved.payload['realm'] === 'string' ? saved.payload['realm'] : saved.realm
        const providerId = typeof saved.payload['provider'] === 'string' ? saved.payload['provider'] : DEFAULT_PROVIDER
        const chatBase = providerId === WORKBUDDY_INTL.id ? WORKBUDDY_INTL.chatBase : resolveUpstream(env).chat
        const cred = await pollLogin({ chatBase, realm, state })
        // 还没完成授权：不是错误，继续轮询
        if (cred === undefined) return json({ done: false, message: '等待授权中…' })
        // 安全边界：uid 会被用作 storage key，必须校验
        if (!isValidUid(cred.uid)) {
          return json(
            { error: { message: '上游返回的 uid 含非法字符，已拒绝入库', type: 'invalid_uid' } },
            502,
          )
        }
        const credential = toProviderCredential(providerId, cred)
        const result = await persistProviderCredential(env, credential, now)
        // 只有**落盘成功**后才清会话：失败时保留，让用户能继续轮询重试
        const bound = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
        await bound.removeLoginSession(state)
        return json(result)
      }
      if (saved.payload['kind'] === 'qoder') {
        const { pollQoderLogin } = await import('./providers/qoder.js')
        const credential = await pollQoderLogin(saved.payload['session'] as never, AbortSignal.timeout(20_000))
        if (credential === undefined) return json({ done: false, message: '等待授权中…' })
        return json(await persistProviderCredential(env, credential, now))
      }
      if (saved.payload['kind'] === 'zcode') {
        const { pollZcodeLogin } = await import('./providers/zcode.js')
        const credential = await pollZcodeLogin(saved.payload['flow'] as never, AbortSignal.timeout(20_000))
        if (credential === undefined) return json({ done: false, message: '等待授权中…' })
        return json(await persistProviderCredential(env, credential, now))
      }
      // ── loomy：微信扫码（二维码由本服务渲染；扫完可能还要绑手机号） ──
      //
      // ⚠️ 与 raccoon 的**关键差异**：微信授权成功后还要看讯飞侧是否已绑手机号
      //（`bindLoomyThirdAccount` 返回的 `bind`）：
      //   · `bind === 1` ⇒ 直接 `bindLoomySkip` 换 session，**一次轮询就完成**；
      //   · `bind === 0` ⇒ 需要用户补手机号：先把 `rcode` 存回会话，
      //     返回 `need_phone`，由面板收集手机号后再调 `/login/loomy/bind`。
      //
      // ⚠️ `rcode` 必须**持久化**（Workers 无跨请求内存），
      // 且微信 `code` 只用一次 ⇒ 拿到 `rcode` 后立刻替换掉会话里的 `uuid`，
      // 避免重复用同一个 code 去换（第二次必然失败）。
      if (saved.payload['kind'] === 'loomy-wechat') {
        const { pollLoomyWechatOnce, bindLoomyThirdAccount, bindLoomySkip } =
          await import('./providers/loomy.js')
        // 已经拿到 rcode 却还在轮询 ⇒ 说明在等用户补手机号，不该再扫一次
        const existingRcode = saved.payload['rcode']
        if (typeof existingRcode === 'string' && existingRcode !== '') {
          return json({ done: false, status: 'need_phone', message: '请补填手机号完成绑定' })
        }
        const uuid = saved.payload['uuid']
        if (typeof uuid !== 'string' || uuid === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 uuid，请重新发起' })
        }
        const lastErrcode = typeof saved.payload['lastErrcode'] === 'string'
          ? saved.payload['lastErrcode'] : ''
        const polled = await pollLoomyWechatOnce(uuid, lastErrcode, AbortSignal.timeout(20_000))

        // ⚠️ 把本次 errcode 写回会话：长轮询的 `last` 参数依赖它，
        // 丢了会让服务端每次都当「新会话」返回 waiting。
        const bound = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(saved.realm))
        const base = { ...saved.payload, lastErrcode: polled.errcode }
        await bound.saveLoginSession(
          state, base, Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        ).catch(() => {})

        if (polled.status === 'cancelled') {
          return json({ done: false, status: 'canceled', message: '用户已取消授权，请重新发起' })
        }
        if (polled.status === 'expired') {
          return json({ done: false, status: 'expired', message: '二维码已失效，请重新发起' })
        }
        if (polled.status === 'error') {
          // ⚠️ 网络抖动不当作失败：如实回 waiting，让面板继续轮询
          return json({ done: false, status: 'waiting', message: '等待扫码…' })
        }
        if (polled.status !== 'confirmed' || polled.code === '') {
          return json({ done: false, status: polled.status, message: '等待扫码…' })
        }

        // 已确认 ⇒ 用一次性 code 换 rcode
        const auth = await bindLoomyThirdAccount(polled.code, AbortSignal.timeout(20_000))
        if (auth.bind === 1) {
          // 讯飞侧已绑手机号 ⇒ 直接换 session，登录完成
          const result = await bindLoomySkip(auth.rcode, AbortSignal.timeout(20_000))
          const done = await persistProviderCredential(env, result.credential, now)
          await bound.removeLoginSession(state)
          return json(done)
        }
        // 需要补手机号：把 rcode 写回会话，等面板提交手机号
        await bound.saveLoginSession(
          state,
          { ...base, rcode: auth.rcode, ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }) },
          Date.now() + LOOMY_LOGIN_STATE_TTL_MS,
        )
        return json({
          done: false,
          status: 'need_phone',
          message: '该微信号还没绑手机号，请填写手机号完成绑定',
          ...(auth.nickname === undefined ? {} : { nickname: auth.nickname }),
        })
      }
      // ── raccoon：微信扫码（二维码由本服务渲染，用户扫完即完成） ──
      // ── raccoon：手动回调 → 用授权码换凭据（2026-11-21 改；扫码链已死）──
      //
      // ⚠️ 旧的扫码分支**已删除**（不是注释掉）：`/login/mp` 实测 404，
      // 留着它只会让轮询永远「耐心等待」一个不可能完成的授权。
      if (saved.payload['kind'] === 'raccoon') {
        const code = sessionString(saved.payload, 'authorizationCode')
        if (code === '') {
          return json({
            done: false,
            status: 'awaiting_browser',
            message: '等待你粘贴回调链接…（在浏览器完成商汤授权后，'
              + '把地址栏里 127.0.0.1 那一整段链接复制到下方输入框提交）',
          })
        }
        // ⚠️ 授权码是**一次性**的：已换过就只落盘，不再打上游。
        const existing = saved.payload['credential']
        if (existing !== undefined) {
          // 原子 claim 后落盘：并发双轮询只有一个能消费这份材料。
          const claimed = await claimLoginSession(saved.pool, state, now)
          if (claimed === undefined) return json({ done: false, message: '会话已被消费，请查看账号列表' })
          try {
            const result = await persistProviderCredential(
              env, (claimed['credential'] ?? existing) as ProviderCredential, now,
            )
            return json(result)
          } catch (error) {
            await restoreLoginSession(saved.pool, state, claimed, now)
            throw error
          }
        }
        const { exchangeRaccoonAuthorizationCode } = await import('./providers/raccoon.js')
        let credential: ProviderCredential
        try {
          credential = await exchangeRaccoonAuthorizationCode(code, AbortSignal.timeout(30_000))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable
          if (retryable) return json({ done: false, status: 'pending', message })
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, failed: message },
            sessionNumber(saved.payload, 'expiresAt') ?? now + RACCOON_LOGIN_STATE_TTL_MS,
          )
          return json({ done: false, status: 'failed', message: `Raccoon 登录失败：${message}` })
        }
        const result = await persistProviderCredential(env, credential, now)
        await saved.pool.removeLoginSession(state)
        return json(result)
      }
      // ── cline：WorkOS 设备码（单次轮询 + 会话内持久化节流） ──
      //
      // ⚠️ **必须无状态友好**：面板每 3 秒发一个**独立** HTTP 请求，Workers
      // 没有跨请求内存 —— 设备码的 `interval` / `slow_down` 退避状态只能存在
      // 会话载荷里（start 时写入，这里每轮更新）。放在模块变量里会在 isolate
      // 回收后丢失，退避**静默失效**。
      //
      // ⚠️ 三段状态机（判据逐条对齐 `src/cline-oauth.ts:266-291`）：
      // - `authorization_pending` → 继续等（**不是错误**）；
      // - `slow_down` → 间隔 **+1 秒累积**后继续；
      // - 终态错误 → `{done:false, status:'failed'}`，面板据此停止轮询。
      //
      // ⚠️ 未到下次轮询时刻时**直接返回 pending**，不打上游：
      // 面板 3 秒一次而设备码间隔可能已退避到 8 秒，不做节流会持续被限流。
      if (saved.payload['kind'] === 'cline') {
        const {
          pollClineDeviceTokenOnce,
          registerClineTokens,
          clineCredentialFromRegisterResponse,
        } = await import('./providers/cline.js')

        const deviceCode = sessionString(saved.payload, 'deviceCode')
        if (deviceCode === '') {
          return json({ done: false, status: 'failed', message: '登录会话缺少 device_code，请重新发起登录' })
        }
        const deadline = sessionNumber(saved.payload, 'deadline') ?? now
        if (now > deadline) {
          // 设备码本身已过期：再轮询只会得到 `expired_token`，如实收尾。
          // ⚠️ 这条分支**依赖发起时给会话多留了宽限**（CLINE_LOGIN_SESSION_GRACE_MS）
          // —— 会话 TTL 若恰好等于 deadline，`readLoginSession` 会先一步删掉会话，
          // 我们只能回一条**没有 `status`** 的「会话不存在」，面板会当成继续等。
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: '设备码已过期，请重新发起登录' })
        }

        const intervalMs = sessionNumber(saved.payload, 'intervalMs') ?? CLINE_DEVICE_MIN_INTERVAL_MS
        const nextPollAt = sessionNumber(saved.payload, 'nextPollAt') ?? now
        if (now < nextPollAt) {
          // 还没到下一次轮询时刻（面板的 3 秒节奏快于设备码要求）
          return json({ done: false, status: 'authorization_pending', message: '等待授权中…' })
        }

        const outcome = await pollClineDeviceTokenOnce(
          { deviceCode, intervalMs },
          { signal: AbortSignal.timeout(20_000) },
        )

        if (outcome.kind === 'pending') {
          // ⚠️ 每轮都把新间隔写回会话：`slow_down` 的累积退避必须跨请求保留。
          // ⚠️ TTL 也必须带上同一个宽限值（见 CLINE_LOGIN_SESSION_GRACE_MS）——
          // 用 `deadline` 当 TTL 会把宽限窗口在第一轮就抹掉。
          await saved.pool.saveLoginSession(
            state,
            {
              ...saved.payload,
              intervalMs: outcome.intervalMs,
              nextPollAt: Date.now() + outcome.intervalMs,
              lastStatus: outcome.status,
            },
            deadline + CLINE_LOGIN_SESSION_GRACE_MS,
          )
          return json({
            done: false,
            // ⚠️ 原样回传上游状态（`authorization_pending` / `slow_down`），
            // 不糊成一句「等待中」—— 面板与排查都需要看到真实原因
            status: outcome.status,
            message: outcome.status === 'slow_down' ? '服务端要求降速，继续等待授权…' : '等待授权中…',
          })
        }

        if (outcome.kind === 'failed') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: outcome.message })
        }

        // 第二步成功 → 第三步：注册成 Cline 自己的 token
        try {
          const registered = await registerClineTokens(outcome, { signal: AbortSignal.timeout(30_000) })
          const credential = clineCredentialFromRegisterResponse(registered, saved.realm)
          const result = await persistProviderCredential(env, credential, now)
          // ⚠️ 只有**落盘成功**后才清会话（与 buddy 分支同口径）：
          // 失败时保留，让用户能继续轮询重试。
          await saved.pool.removeLoginSession(state)
          return json(result)
        } catch (error) {
          await saved.pool.removeLoginSession(state)
          return json({
            done: false,
            status: 'failed',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // ── minimax：设备码 + PKCE 轮询（与 cline 同型，判据不同） ──
      if (saved.payload['kind'] === 'minimax') {
        const { pollMinimaxLoginOnce, minimaxSiteFor } = await import('./providers/minimax.js')

        const deviceCode = sessionString(saved.payload, 'deviceCode')
        const codeVerifier = sessionString(saved.payload, 'codeVerifier')
        if (deviceCode === '' || codeVerifier === '') {
          // ⚠️ `codeVerifier` 也要查：丢了它轮询**必然换不到 token**
          //（服务端拿它的 S256 与申请时的 challenge 比对），
          // 而错误会显示成「授权失败」，完全看不出是会话缺字段。
          return json({ done: false, status: 'failed', message: '登录会话缺少设备码或 PKCE verifier，请重新发起登录' })
        }
        const deadline = sessionNumber(saved.payload, 'deadline') ?? now
        if (now > deadline) {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: '设备码已过期，请重新发起登录' })
        }

        // ⚠️ 面板 3 秒一轮，而上游要求 5 秒起（`slow_down` 后更长）。
        // 未到点就**直接回 pending，不打上游** —— 省配额也避免被限流。
        const intervalSec = sessionNumber(saved.payload, 'intervalSec') ?? 5
        const nextPollAt = sessionNumber(saved.payload, 'nextPollAt') ?? now
        if (now < nextPollAt) {
          return json({
            done: false,
            status: sessionString(saved.payload, 'lastStatus') || 'pending',
            message: `等待授权中…（${Math.ceil((nextPollAt - now) / 1000)} 秒后重试）`,
          })
        }

        const auth = {
          deviceCode,
          codeVerifier,
          userCode: sessionString(saved.payload, 'userCode'),
          verificationUri: sessionString(saved.payload, 'verificationUri'),
          verificationUriComplete: sessionString(saved.payload, 'verificationUriComplete'),
          expiresInSec: Math.max(1, Math.round((deadline - now) / 1000)),
          intervalSec,
        }
        // ⚠️ 站点跟着**会话**记的 provider 走（不信客户端在轮询阶段的任何输入）。
        const site = minimaxSiteFor(
          typeof saved.payload['provider'] === 'string' ? saved.payload['provider'] : 'minimax',
        )
        const outcome = await pollMinimaxLoginOnce(auth, AbortSignal.timeout(20_000), fetch, site)

        if (outcome.kind === 'pending') {
          // ⚠️ 每轮都把新间隔写回会话：`slow_down` 的 **+5 秒累积退避**
          // 必须跨请求保留（Workers 无跨请求内存，放模块变量会静默失效）。
          // ⚠️ TTL 也要带同一个宽限值 —— 用 `deadline` 当 TTL 会把宽限在第一轮抹掉。
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, intervalSec: outcome.intervalSec, nextPollAt: Date.now() + outcome.intervalSec * 1000, lastStatus: outcome.kind },
            deadline + CLINE_LOGIN_SESSION_GRACE_MS,
          )
          return json({ done: false, status: 'pending', message: '等待授权中…' })
        }
        if (outcome.kind === 'failed') {
          await saved.pool.removeLoginSession(state)
          return json({ done: false, status: 'failed', message: outcome.message })
        }
        return json(await persistProviderCredential(env, outcome.credential, now))
      }
      // ── gemini：手动回调 → 用授权码换令牌 ──
      if (saved.payload['kind'] === 'gemini') {
        const code = sessionString(saved.payload, 'code')
        if (code === '') {
          return json({
            done: false,
            status: 'awaiting_browser',
            message: '等待你粘贴回调链接…（在浏览器完成 Google 授权后，'
              + '把地址栏里 localhost 那一整段链接复制到下方输入框提交）',
          })
        }
        // ⚠️ 授权码是**一次性**的：已换过就只落盘，不再打上游。
        const existing = saved.payload['credential']
        if (existing !== undefined) {
          // 原子 claim 后落盘：并发双轮询只有一个能消费这份材料。
          const claimed = await claimLoginSession(saved.pool, state, now)
          if (claimed === undefined) return json({ done: false, message: '会话已被消费，请查看账号列表' })
          try {
            const result = await persistProviderCredential(
              env, (claimed['credential'] ?? existing) as ProviderCredential, now,
            )
            return json(result)
          } catch (error) {
            await restoreLoginSession(saved.pool, state, claimed, now)
            throw error
          }
        }
        const { exchangeGeminiAuthCode } = await import('./providers/gemini.js')
        let credential: ProviderCredential
        try {
          // ⚠️ `redirect_uri` 必须与授权时**逐个字符相同**（Google 会比对，
          // 不一致就是 `redirect_uri_mismatch`）。
          credential = await exchangeGeminiAuthCode(
            code,
            `http://localhost:${sessionString(saved.payload, 'port') || '8845'}/oauth-callback`,
            AbortSignal.timeout(30_000),
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable
          if (retryable) return json({ done: false, status: 'pending', message })
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, failed: message },
            sessionNumber(saved.payload, 'expiresAt') ?? now + GEMINI_LOGIN_STATE_TTL_MS,
          )
          return json({ done: false, status: 'failed', message: `Gemini 登录失败：${message}` })
        }
        const result = await persistProviderCredential(env, credential, now)
        await saved.pool.removeLoginSession(state)
        return json(result)
      }
      // ── lobsterai：手动回调 → 用 authCode 换凭据 ──
      //
      // ⚠️ 状态形状与 codearts 一致（awaiting_browser / pending / failed / done），
      // 面板据此区分「还没粘链接」与「正在换」。
      if (saved.payload['kind'] === 'lobsterai') {
        const authCode = sessionString(saved.payload, 'authCode')
        if (authCode === '') {
          return json({
            done: false,
            status: 'awaiting_browser',
            message: '等待你粘贴回调链接…（在浏览器完成登录后，'
              + '把地址栏里 127.0.0.1 那一整段链接复制到下方输入框提交）',
          })
        }
        // 已换过码：直接落盘（`authCode` 是一次性的，重复换码必然失败）
        const existing = saved.payload['credential']
        if (existing !== undefined) {
          // 原子 claim 后落盘：并发双轮询只有一个能消费这份材料。
          const claimed = await claimLoginSession(saved.pool, state, now)
          if (claimed === undefined) return json({ done: false, message: '会话已被消费，请查看账号列表' })
          try {
            const result = await persistProviderCredential(
              env, (claimed['credential'] ?? existing) as ProviderCredential, now,
            )
            return json(result)
          } catch (error) {
            await restoreLoginSession(saved.pool, state, claimed, now)
            throw error
          }
        }
        const { exchangeLobsteraiAuthCode, resolveClientVersion } = await import('./providers/lobsterai.js')
        let credential: ProviderCredential
        try {
          const clientVersion = await resolveClientVersion(AbortSignal.timeout(20_000))
          credential = await exchangeLobsteraiAuthCode(
            authCode,
            {
              uuid: sessionString(saved.payload, 'uuid'),
              firstKeyfrom: sessionString(saved.payload, 'firstKeyfrom'),
            },
            clientVersion,
            AbortSignal.timeout(30_000),
          )
        } catch (error) {
          // ⚠️ 只有**明确被拒**才写终态；网络类失败留给下一轮重试
          //（`authCode` 一旦被服务端接受就不能再用，故这里只在非重试错误时落 failed）。
          const message = error instanceof Error ? error.message : String(error)
          const retryable = error instanceof ProviderError && error.retryable
          if (retryable) return json({ done: false, status: 'pending', message })
          await saved.pool.saveLoginSession(
            state,
            { ...saved.payload, failed: message },
            sessionNumber(saved.payload, 'expiresAt') ?? now + LOBSTERAI_LOGIN_STATE_TTL_MS,
          )
          return json({ done: false, status: 'failed', message: `LobsterAI 登录失败：${message}` })
        }
        const result = await persistProviderCredential(env, credential, now)
        await saved.pool.removeLoginSession(state)
        return json(result)
      }
      // ── codearts：浏览器回跳 + ticket 换取凭据 ──
      // `{done:false, status}` 是**约定形状**：面板据此区分「等浏览器」
      //（awaiting_browser）/「已收到回调正在换」（pending）/「终态失败」（failed），
      // 而不是把三种状态都糊成一句「等待中」。
      if (saved.payload['kind'] === 'codearts') {
        return await pollCodeArtsLogin(env, saved, state, now)
      }
      // ── trae：浏览器回跳 + ExchangeToken（**只有这里调交换**） ──
      // 状态形状与 codearts 一致（awaiting_browser / pending / failed / done）。
      if (saved.payload['kind'] === 'trae') {
        return await pollTraeLogin(env, saved, state, now)
      }
    } catch (error) {
      return json({ done: false, message: error instanceof Error ? error.message : String(error) })
    }
    return json({ done: false, message: '未知的会话类型' })
  }

  // ── 全部供应商一键签到 ──
  //
  // ⚠️ 逐账号**串行**（不是 Promise.all）：同时出站连接上限是 6，
  // 且并行打上游更容易触发风控。
  //
  // 只对**声明了 checkin: true** 的供应商执行 —— 其余家显式跳过并说明原因，
  // 不静默忽略（用户需要知道「为什么这家没签」）。
  if (path === '/admin/checkin/all' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string; provider?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const only = body.provider ?? ''
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const results: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      const providerId = account.provider ?? LEGACY_PROVIDER
      if (only !== '' && providerId !== only) continue
      if (account.disabled) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号已禁用' })
        continue
      }
      const provider = findProvider(providerId)
      if (provider === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '未知供应商' })
        continue
      }
      if (!provider.capabilities.checkin || provider.checkin === undefined) {
        // ⚠️ 显式说明原因，不静默跳过
        results.push({
          uid: account.uid,
          provider: providerId,
          ok: false,
          skipped: true,
          detail: provider.capabilities.checkinBlockedReason ?? '该供应商不支持签到',
        })
        continue
      }
      const credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      if (credential === undefined) {
        results.push({ uid: account.uid, provider: providerId, ok: false, detail: '账号缺少凭据' })
        continue
      }
      const bound = providerForCall(providerId, provider, () => bindBuddy(env))
      try {
        const r = await bound.checkin!(credential, AbortSignal.timeout(30_000))
        // ⚠️ inactive 是第三态（无领取资格）：不计成功、不记签到日。
        // 原判据 `alreadyDone || gained >= 0` 恒真（gained 从不为负），
        // inactive 也会被记成「今天已签」—— 假成功比失败更糟。
        const inactive = r.inactive === true
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: !inactive, ...(inactive ? { skipped: true, inactive: true } : {}),
          alreadyDone: r.alreadyDone, gained: r.gained, detail: r.detail,
        })
        // ⚠️ 记录**签到日**（面板「签到 YYYY-MM-DD」标签的数据源）。
        //
        // 原实现只调 `noteSuccess`，而它**不写** `lastCheckinDay` —— 于是那句
        // 「记录签到日」的注释从来没有兑现，面板标签永远为空（实测
        // `/admin/accounts` 上两个 buddy 账号的 `lastCheckinDay` 都是 `""`）。
        // Go 侧对应的 `Pool.NoteCheckinDone`（`internal/panel/panel.go:494,499`）
        // 与清熔断是两个独立动作，故这里也分两次调用。
        if (!inactive && (r.alreadyDone || r.gained >= 0)) {
          const at = Date.now()
          await pool.noteCheckinDone(account.uid, at).catch(() => {})
          await pool.noteSuccess(account.uid, at).catch(() => {})
        }
      } catch (error) {
        results.push({
          uid: account.uid, provider: providerId, nickname: account.nickname,
          ok: false, detail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({
      realm,
      total: results.length,
      ok: results.filter((r) => r.ok === true).length,
      skipped: results.filter((r) => r.skipped === true).length,
      failed: results.filter((r) => r.ok !== true && r.skipped !== true).length,
      results,
    })
  }

  // ── buddy 每日任务（签到 + 全部成长任务 + 真实对话任务 + 领奖） ──
  //
  // ⚠️ 刻意**不暴露 plan 选项**：用户要的是「一键做完」，不是「先想清楚要跑哪个计划」。
  //
  // ⚠️ **包含真实对话任务**（`includeRealChat: true`）——
  // 那些是真正**给积分**的任务（expert_5 / Expert_team_use_3 / skill_1 /
  // Expert_lighthouse / black_cat）。用户明确要求把它们一并做掉。
  //
  // 代价：每次执行会消耗极少量配额（每次都是 fast-model 的极短对话，
  // 且**先查进度**，已达标就跳过、不重复消耗）。故只在**用户手动点按钮**时
  // 走这条路径 —— 挂 cron 的自动计划仍然不含它们（见 plans.ts 的注释）。
  if (path === '/admin/tasks/daily-all' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const started: Array<Record<string, unknown>> = []

    for (const account of accounts) {
      // ⚠️ 「成长任务」是 **WorkBuddy 独有**的体系（`startRun` 发的是腾讯
      // `/v2/report` 协议）。判据必须是「这一家是不是 buddy」，**不是**
      // 「是不是默认供应商」—— 默认值改成 Trae 之后，后者会让这段代码
      // 去拿 Trae 账号跑腾讯任务（必然全失败）。
      if ((account.provider ?? LEGACY_PROVIDER) !== ENV_BOUND_PROVIDER) continue
      if (account.disabled) continue
      const credential = (await pool.getCredential(account.uid)) as LoginCredential | undefined
      if (credential === undefined) continue
      try {
        const result = await startRun(env, {
          uid: account.uid,
          nickname: account.nickname,
          realm: account.realm,
          plan: 'growth',
          // ⚠️ 关键：带上真实对话任务（它们才给积分）。
          // 漏了这个参数，用户点了按钮却拿不到那几个任务的积分。
          includeRealChat: true,
        })
        started.push({ uid: account.uid, nickname: account.nickname, queued: result.queued })
      } catch (error) {
        started.push({
          uid: account.uid, nickname: account.nickname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ realm, started })
  }

  // ── 模型开关（面板用：打开/关闭某供应商下的模型） ──
  //
  // ⚠️ 与「模型级冷却」是**两个独立概念**，不共用一个字段：
  // - 冷却 = 上游限流，自动恢复；
  // - 停用 = 用户手动选择，只能手动恢复。
  // 混用会导致「手动停用的模型自动复活」这类难查的行为。
  if (path === '/admin/providers/models/toggle' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      realm?: string; provider?: string; model?: string; enabled?: boolean
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const providerId = body.provider ?? ''
    const model = body.model ?? ''
    // ⚠️ 用「该供应商账号实际所在的分片」，否则国际版的开关会写错分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (providerId === '' || model === '') {
      return jsonError(400, 'provider 与 model 必填', 'invalid_request')
    }
    await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) current.add(model)
      else current.delete(model)
    })
    return json({ ok: true, provider: providerId, model, enabled: body.enabled !== false })
  }

  // ── 批量设置（一键关闭 / 一键开启全部） ──
  //
  // ⚠️ 必须服务端批量，不能让前端循环调 N 次 toggle ——
  // 那会产生 N 次 DO 往返，且中途失败会留下「关了一半」的不一致状态。
  if (path === '/admin/providers/models/bulk' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      realm?: string; provider?: string; models?: unknown; enabled?: boolean
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const providerId = body.provider ?? ''
    if (providerId === '') return jsonError(400, 'provider 必填', 'invalid_request')
    // ⚠️ 同上：国际版在 global 分片
    const realm = await realmForProvider(env, providerId, body.realm)
    if (!Array.isArray(body.models)) return jsonError(400, 'models 必须是数组', 'invalid_request')

    const ids = body.models.filter((m): m is string => typeof m === 'string' && m !== '')
    const size = await writeDisabledModels(env, providerId, realm, (current) => {
      if (body.enabled === false) for (const id of ids) current.add(id)
      else for (const id of ids) current.delete(id)
    })
    return json({ ok: true, provider: providerId, changed: ids.length, disabledCount: size })
  }

  // ── 清除模型级冷却（「解冻」） ──
  // ⚠️ 必须有的运维入口：模型级退避 6h 起步，而有些失败其实是**我方**问题
  // （如模型名带前缀被上游判为「没有这个模型」），修好代码后不该再等 6 小时。
  if (path === '/admin/cooldowns/clear' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string; uid?: string; model?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const cleared = await pool.clearModelCooldowns(realm, body.uid, body.model)
    // 同时清账号级熔断/冷却（排查「明明健康却选不到号」时用）
    const resetCount = await pool.clearCooldowns(realm, body.uid)
    return json({ ok: true, realm, cleared, resetCount })
  }

  // ── 供应商目录（面板用：显示每家的能力与登录阻塞原因） ──
  if (path === '/admin/providers' && request.method === 'GET') {
    // ⚠️ 带上**面板设置**（顺序 + 已关闭的家）—— 面板据此渲染
    //   「供应商」卡片与排序。「关闭」是**服务端**状态（会真的影响
    //   `/v1/models` 与路由），不是浏览器 localStorage。
    //
    // ⚠️ 设置存在 `cn` 分片的 DO 里当全局值用（见 `getProviderSettings` 的说明）。
    // 读失败**不能让整个端点失败** —— 设置只是展示偏好，缺了就用默认顺序。
    let settings: { order: string[]; disabled: string[] } = { order: [], disabled: [] }
    try {
      const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      settings = await cnPool.getProviderSettings()
    } catch {
      // 用默认值（空顺序 = 注册表原顺序；无关闭）
    }
    return json({
      default: DEFAULT_PROVIDER,
      providers: providerCatalog(),
      order: settings.order,
      disabled: settings.disabled,
    })
  }

  // ── 改供应商面板设置（顺序 / 启用开关） ──
  //
  // ⚠️ 语义（用户明确）：
  // · **关闭 = 彻底关掉** ⇒ 该家的模型从 `/v1/models` 消失、也拒绝路由到它；
  // · **排序只影响面板展示**，**不**改默认供应商
  //  （裸模型名仍回落到 `DEFAULT_PROVIDER` —— 悄悄改掉既有请求的路由不可接受）。
  if (path === '/admin/providers/settings' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ order?: unknown; disabled?: unknown }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const known = new Set(providerIds())
    const toIds = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && known.has(x)) : []
    // ⚠️ 未知 id 一律丢弃：否则一个笔误就会在存储里留下永远匹配不上的条目。
    const order = toIds(body.order)
    const disabled = toIds(body.disabled)
    const cnPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    await cnPool.setProviderSettings({ order, disabled })
    return json({ ok: true, order, disabled })
  }

  // ═══════════════════ 自定义 API Key（子密钥） ═══════════════════
  //
  // ## 为什么子密钥必须只有主密钥能管
  //
  // 这几个端点全部在下面的「先过 admin 鉴权」段落之后，故天然只认主密钥 ——
  // 子密钥连**列列表**都不行。否则一把泄漏的子密钥可以自己给自己扩容。
  //
  // ## 明文只在两个地方出现
  //
  // ① 创建响应；② 重置响应。之后**永不回显**（库里只有哈希）。
  // 这是刻意的：若列表能回显明文，那么任何一次面板 XSS / 屏幕截图
  // 就等于密钥泄漏 —— 而用户本来只需保存一次。

  if (path === '/admin/apikeys' && request.method === 'GET') {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const records = await pool.listApiKeys()
    const usages = await pool.listApiKeyUsages()
    const now = Date.now()
    const keys = records.map((r) => {
      let u = usages[r.id] ?? emptyApiKeyUsage()
      // ⚠️ 面板展示要反映**当前窗口**：窗口已过期就展示归零后的值，
      // 否则用户会看到「上一窗口用满了」而实际新窗口是空的（误判成超额）。
      if (isWindowExpired(u, r.limits, now)) u = resetUsageWindow(u, now)
      return toApiKeyView(r, u)
    })
    // 最近创建的在前（新加的更容易找到）
    keys.sort((a, b) => b.createdAt - a.createdAt)
    return json({ keys, now })
  }

  if (path === '/admin/apikeys' && request.method === 'POST') {
    const bodyResult = await readAdminBody<Record<string, unknown>>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim().slice(0, 60) : '未命名'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    // ⚠️ 生成→哈希→存库；明文只在本次响应里返回。
    const plaintext = generateApiKey()
    const record = await pool.addApiKey({
      name,
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    // 创建时就可以带上限制（面板的「新建」表单支持一次填完）
    const limits = normalizeApiKeyLimits(body.limits)
    const saved = await pool.updateApiKey(record.id, { limits })
    if (saved === undefined) return jsonError(500, '创建后回读失败', 'internal_error')
    return json({
      // ⚠️ **只在这里出现一次**（面板必须提示用户立即复制）
      key: plaintext,
      record: toApiKeyView(saved, emptyApiKeyUsage()),
    })
  }

  if (path === '/admin/apikeys/update' && request.method === 'POST') {
    const bodyResult = await readAdminBody<Record<string, unknown>>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const patch: { name?: string; enabled?: boolean; limits?: ReturnType<typeof normalizeApiKeyLimits> } = {}
    if (typeof body.name === 'string' && body.name.trim() !== '') patch.name = body.name.trim().slice(0, 60)
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
    if (body.limits !== undefined) patch.limits = normalizeApiKeyLimits(body.limits)
    const updated = await pool.updateApiKey(id, patch)
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    const usage = await pool.getApiKeyUsage(id)
    return json({ ok: true, record: toApiKeyView(updated, usage) })
  }

  // ⚠️ 重命名端点路径带 `reset` + POST：语义上「生成新的密钥材料」
  // 是**不可逆**的操作（旧 Key 立刻失效），不能是 GET。
  if (path === '/admin/apikeys/reset' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ id?: unknown }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const plaintext = generateApiKey()
    const updated = await pool.updateApiKey(id, {
      hash: await hashApiKey(plaintext),
      prefix: keyPrefix(plaintext),
    })
    if (updated === undefined) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    // ⚠️ 重置后同时**清空用量**：新密钥不该继承旧密钥的配额消耗
    //（否则用户「重置一下」发现还是超限，会以为重置没生效）。
    await pool.resetApiKeyUsage(id)
    const usage = await pool.getApiKeyUsage(id)
    return json({ key: plaintext, record: toApiKeyView(updated, usage) })
  }

  if (path === '/admin/apikeys/remove' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ id?: unknown }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const removed = await pool.removeApiKey(id)
    // ⚠️ 删除不存在的条目返回 404（而不是静默 ok）——
    // 静默成功会让用户以为删掉了，刷新后它又回来了。
    if (!removed) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  if (path === '/admin/apikeys/reset-usage' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ id?: unknown }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const id = typeof body.id === 'string' ? body.id : ''
    if (id === '') return jsonError(400, 'id 必填', 'invalid_request_error')
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    const okReset = await pool.resetApiKeyUsage(id)
    if (!okReset) return jsonError(404, `找不到 id 为「${id}」的 API Key`, 'not_found')
    return json({ ok: true })
  }

  // ── 按供应商列模特（面板用） ──
  if (path === '/admin/providers/models' && request.method === 'GET') {
    const providerId = url.searchParams.get('provider') ?? DEFAULT_PROVIDER
    const provider = findProvider(providerId)
    if (provider === undefined) return jsonError(404, `未知供应商「${providerId}」`, 'unknown_provider')
    if (!provider.capabilities.listModels) {
      return json({ provider: providerId, models: [], note: '该供应商不支持列出模型' })
    }
    // ⚠️ **必须同时查 cn 与 global 两个 realm**。
    // 账号按凭据里的 realm 分片存（如 WorkBuddy 国际版的凭据 realm 就是 global），
    // 只查 cn 会让国际版账号「看起来不存在」—— 实测踩到：
    // 面板显示「没有该供应商的账号」，而账号其实好好地存在 global 里。
    let pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
    // ⚠️ **逐个账号尝试，而不是取第一个**（实测缺陷，用户报「商汤账号又不行了」）。
    //
    // 原实现是 `accounts.find(...)` —— 拿**第一个**该供应商的账号就去拉目录。
    // 但池里可能有多个账号（实测商汤有 2 个），**第一个恰好是坏号**
    //（refresh_token 已失效）时，整个目录请求就失败了 —— 而另一个好号
    // 明明能正常拉取、也正是 `chat`（走 `pick()`，会自动跳过坏号）在用的那个。
    //
    // 表现极具误导性：**同一个账号 chat 完全正常，模型列表却报
    // 「登录态已过期」** —— 用户会以为整个账号废了，实际只是选号策略不一致。
    //
    // ⇒ 与 chat 对齐：**健康的账号优先，坏的跳过**。
    // 只有全部账号都失败时，才回报（并带上最后一个错误供排查）。
    const candidates: Array<{ pool: DurableObjectStub<AccountPoolDO>; realm: string; uid: string }> = []
    for (const realm of ['cn', 'global']) {
      const candidatePool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
      const accounts = await candidatePool.listAccounts(realm, Date.now())
      for (const a of accounts) {
        if ((a.provider ?? LEGACY_PROVIDER) !== providerId) continue
        // ⚠️ 跳过明确不可用的账号：它们大概率还是失败，白打上游一次
        //（也避免在 refresh_token 已失效时反复尝试续期 —— 那是**终态**，
        // 重试只会浪费一次请求）。判据与 `pick()` 的健康检查保持一致。
        if (a.disabled === true) continue
        if (a.until > Date.now() || a.breakerUntil > Date.now()) continue
        candidates.push({ pool: candidatePool, realm, uid: a.uid })
      }
    }
    if (candidates.length === 0) {
      return json({ provider: providerId, models: [], note: '没有该供应商的可用账号，无法拉取模型目录' })
    }
    // ⚠️ 只有国内版（buddy）需要绑定 env —— 它允许用 env 覆盖域名便于调试；
    // 国际版恒用官方域名。
    const bound = providerForCall(providerId, provider, () => bindBuddy(env))
    let models: ProviderModel[] | undefined
    let lastError: unknown
    for (const cand of candidates) {
      const credential = (await cand.pool.getCredential(cand.uid)) as ProviderCredential | undefined
      if (credential === undefined) continue
      try {
        // ⚠️ 走续期重试：过期令牌不该让用户看到「凭据坏了」
        const got = await withRefreshRetry(env, cand.pool, cand.realm, providerId, credential, (c) =>
          bound.listModels(c, AbortSignal.timeout(20_000)),
        )
        models = got.value
        pool = cand.pool
        break
      } catch (error) {
        // ⚠️ **单个账号失败不终止**：换下一个继续试。
        // 全部失败时把**最后一个**错误如实回报（不静默、不编造）。
        lastError = error
      }
    }
    if (models === undefined) {
      return jsonError(
        502,
        lastError instanceof Error ? lastError.message : String(lastError ?? '模型目录拉取失败'),
        'list_models_failed',
      )
    }
    {
      // 带上「是否被用户停用」标记，供面板渲染开关
      // ⚠️ 合并**两个分片**的停用列表：停用记录是按供应商存在各自分片里的，
      // 只看当前分片会让「在另一个分片关掉的模型」重新显示为启用。
      const set = new Set<string>()
      for (const p of ['cn', 'global']) {
        const other = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(p))
        for (const id of await other.getDisabledModels(providerId)) set.add(id)
      }
      return json({
        provider: providerId,
        models: models.map((m) => ({ ...m, disabled: set.has(m.id) })),
        disabledCount: set.size,
      })
    }
  }

  // ── 用量统计 ──
  if (path === '/admin/usage' && request.method === 'GET') {
    const realm = resolveRealm(url)
    // ⚠️ 时间窗：`days` 参数（1 = 今日 / 7 / 30 / 0 = 全部）。
    //
    // ## 🔴 为什么必须有这个参数（用户报「用量始终是 500 不动」）
    //
    // 那不是 HTTP 500 —— 是旧实现的 `total` **撞上了明细环形缓冲的上限**
    //（`USAGE_RING_SIZE = 500`），且**完全没有时间窗概念**：无论用多久、
    // 用多少，概览永远显示 500，且答不出「今天/本周用了多少」。
    //
    // ⇒ 现在汇总走**按天聚合**（跨天保留 90 天），窗口内的数量不再被封顶。
    //
    // ⚠️ 非法值一律回退「全部」（= 0），**不猜**用户意图：
    // 传 `days=abc` 时报错还是给全部？给全部更安全（不会让页面空白）。
    const rawDays = url.searchParams.get('days')
    const parsedDays = rawDays === null ? 0 : Number(rawDays)
    const days = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.floor(parsedDays) : 0
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const summary = await pool.usageSummary(days)
    return json({ realm, ...summary })
  }
  if (path === '/admin/usage/clear' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearUsage()
    return json({ ok: true, realm })
  }

  // ── 请求日志 ──
  if (path === '/admin/logs' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const limit = Number.parseInt(url.searchParams.get('limit') ?? '100', 10)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const logs = await pool.readLogs(Number.isFinite(limit) ? limit : 100)
    return json({ realm, logs })
  }
  if (path === '/admin/logs/clear' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearLogs()
    return json({ ok: true, realm })
  }

  // ── 积分包（逐账号余额明细，实时查上游） ──
  if (path === '/admin/packages' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const now = Date.now()
    const out: Array<Record<string, unknown>> = []
    // ⚠️ 串行查询：同时出站连接上限是 6，且并行打上游更容易触发风控
    for (const a of accounts) {
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) continue
      try {
        // ⚠️ **按供应商调它自己的余额接口**，不能一律用 WorkBuddy 的
        // `fetchBalance` —— 那会让所有非 buddy 账号拿到 401
        //（实测：cline/trae/qoder 等的余额全报 auth_error，
        //  而它们的模型目录明明拉得到 485/38/17 个，证明凭据是好的）。
        const pid = a.provider ?? LEGACY_PROVIDER
        const provider = findProvider(pid)
        if (provider === undefined || !provider.capabilities.balance || provider.balance === undefined) {
          out.push({
            uid: a.uid, provider: pid, nickname: a.nickname,
            skipped: true, reason: '该供应商不支持查余额',
          })
          continue
        }
        const boundProvider = providerForCall(pid, provider, () => bindBuddy(env))
        // ⚠️ 先把方法取出来再调：TS 无法透过三元表达式收窄 `boundProvider.balance`
        // 的可选性（上面已判过 `provider.balance !== undefined`）。
        const balanceFn = boundProvider.balance
        if (balanceFn === undefined) continue
        // ⚠️ 经 `unknown` 中转：存储里放的是 ProviderCredential（各供应商形态不同），
        // 而 `getCredential` 的返回类型被标注成 LoginCredential（历史原因）。
        // 边界处断言一次，符合本项目「跨存储边界断言一次」的纪律。
        const b = await balanceFn(credential as unknown as ProviderCredential, AbortSignal.timeout(30_000))
        // PR6 credits 接线：余额快照写回账号状态供选号加权。
        await pool.noteCredits(a.uid, b.total, b.expiring, b.earliestExpiry, Date.now()).catch(() => {})
        out.push({
          uid: a.uid,
          // ⚠️ 必须回传 provider：面板按供应商卡片汇总积分，
          // 不回传会让所有账号的积分都算到默认供应商头上（静默算错）。
          provider: a.provider ?? LEGACY_PROVIDER,
          nickname: a.nickname,
          total: b.total,
          expiring: b.expiring,
          earliestExpiry: b.earliestExpiry,
          packages: b.packages,
        })
      } catch (error) {
        out.push({
          uid: a.uid,
          provider: a.provider ?? LEGACY_PROVIDER,
          nickname: a.nickname,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json({ realm, accounts: out })
  }

  // ── 任务总览（扫描全部账号的待办，只读） ──
  if (path === '/admin/tasks/scan' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, Date.now())
    const out: Array<Record<string, unknown>> = []
    // ⚠️ **只扫腾讯系账号**（黑盒排查实测，2026-11-27）
    //
    // `listTasks` 打的是**腾讯** `/v2/report` 协议（成长任务是 WorkBuddy 独有
    // 体系）。此前这里遍历**所有**账号，于是 14 个账号**全部**报
    // `任务列表拉取失败（auth_error）：upstream 401` —— 而其中多数账号
    // 对话完全正常，那个 401 是「用 Trae 的凭据打腾讯端点」必然的结果。
    //
    // ⚠️ 这种输出是**误导性**的：用户看到「全部账号任务拉取失败」，会以为
    // 账号全坏了，而真实原因是扫描范围错了。
    //
    // ⇒ 判据与 `daily-all` 一致：只处理 `ENV_BOUND_PROVIDER`（buddy）的账号。
    //   其它家**不入结果**（不是「失败」，而是「不适用」）。
    for (const a of accounts) {
      // ⚠️ 判据是「这一家是不是 buddy」，**不是**「是不是默认供应商」——
      // 默认值已改成 Trae，按默认值过滤会让 Trae 账号被错当腾讯系。
      if ((a.provider ?? LEGACY_PROVIDER) !== ENV_BOUND_PROVIDER) continue
      const credential = (await pool.getCredential(a.uid)) as LoginCredential | undefined
      if (credential === undefined) { out.push({ uid: a.uid, error: '无凭据' }); continue }
      try {
        const tasks = await listTasks({ uid: a.uid, accessToken: credential.accessToken, realm }, env)
        const pending = tasks.filter((t) => !t.claimed)
        out.push({
          uid: a.uid,
          nickname: a.nickname,
          total: tasks.length,
          pendingCount: pending.length,
          claimable: tasks.filter((t) => t.claimable).map((t) => t.taskCode),
          pending: pending.map((t) => `${t.taskCode}(${t.current}/${t.target})`),
        })
      } catch (error) {
        out.push({ uid: a.uid, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return json({ realm, accounts: out })
  }

  // ── IP 级 WAF 护栏状态（面板要能看出「是不是 IP 被拦了」） ──
  if (path === '/admin/waf' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const status = await pool.wafGateStatus(Date.now())
    return json({ realm, ...status, windowMs: 60_000, threshold: 2 })
  }

  // ── 人工解除 IP 级拦截 ──
  // ⚠️ gate 是**保守的推测**（也可能是账号级问题被误判）。必须留人工纠正入口，
  // 否则用户只能干等 60 秒（或误以为服务坏了）。
  if (path === '/admin/waf/clear' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{ realm?: string }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    await pool.clearWafGate()
    return json({ ok: true, realm, note: '已解除 IP 级拦截（若实际是账号级问题，相关账号仍处于各自的冷却中）' })
  }

  // ── 账号导入（兼容 Go 的 auths/*.json 双形态） ──
  if (path === '/admin/import' && request.method === 'POST') {
    /*
     * 🔴 **导入是最需要体积上限的端点**（安全缺陷，2026-12-13）。
     *
     * 它本来就设计成「一次导入多个账号的凭据 JSON」，请求体天然偏大；
     * 而裸 `request.json()` 完全没有上限 ⇒ 一个超大 body 会先把整个
     * 请求读进 128 MB 内存再解析，直接打爆 isolate（1101/1102），
     * 而不是一个可读的 413。
     *
     * ⚠️ 与其它 admin 端点不同，这里**不能**把解析失败宽容成空对象 ——
     *   导入空对象等于「什么都没导入」，必须让调用方知道。
     */
    const capped = await readJsonCapped(request, resolveMaxRequestBytes(env))
    if (!capped.ok) return capped.response
    const payload: unknown = capped.value

    // 允许显式声明供应商（`{"provider":"cline","accounts":[...]}`）；
    // 未声明时按特征自动识别（见 parseCredentialAnywhere 的顺序说明）。
    let declaredProvider: string | undefined
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      const p = (payload as Record<string, unknown>).provider
      if (typeof p === 'string' && p !== '') declaredProvider = p
    }

    let entries: Array<{ raw: unknown; source?: string }>
    try {
      entries = parseAuthPayload(payload)
    } catch (error) {
      return json(
        { error: { message: error instanceof Error ? error.message : String(error), type: 'invalid_payload' } },
        400,
      )
    }

    const now = Date.now()
    const imported: Array<{ uid: string; provider: string; nickname: string; realm: string; expiresAt: number }> = []
    const skipped: Array<{ reason: string; source?: string }> = []

    for (const entry of entries) {
      // 逐条独立：单条坏文件不应影响其他条
      //
      // ⚠️ 多供应商后不再直接调 WorkBuddy 的 `parseAuthDocument` ——
      // 那会把 cline 等供应商的凭据也当成 WorkBuddy 存下来，
      // 表现为「导入成功但一用就 401」。
      let providerId: string
      let credential: ProviderCredential
      try {
        const found = parseCredentialAnywhere(entry.raw, declaredProvider)
        providerId = found.provider.id
        credential = found.credential
      } catch (error) {
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      const realmOf = credential.extras['realm'] ?? 'cn'

      // 安全边界：uid 会被用作 storage key
      if (!isValidUid(credential.uid)) {
        skipped.push({
          reason: `uid 含非法字符，已拒绝：${credential.uid.slice(0, 32)}`,
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      // ⚠️ 存储 key 加供应商前缀。
      // 不同供应商的 uid 空间互相独立，可能出现同 uid 不同家的情况；
      // 不加前缀会互相覆盖凭据（表现为「导入 B 家后 A 家坏了」）。
      const storageUid = storageUidFor(providerId, credential.uid)

      const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realmOf))
      try {
        await pool.createAccount(
          { uid: storageUid, nickname: credential.nickname, realm: realmOf, provider: providerId },
          now,
        )
        await pool.revive(storageUid, now, undefined, true)
        await pool.putCredential(storageUid, credential, now)
      } catch (error) {
        // 典型：未配置 CREDENTIAL_KEY → 明确报错而不是静默明文落盘
        skipped.push({
          reason: error instanceof Error ? error.message : String(error),
          ...(entry.source === undefined ? {} : { source: entry.source }),
        })
        continue
      }

      // ## ⚠️ 导入的账号也要尝试补真实昵称（真实缺陷，2026-12-07）
      //
      // `parseCredential` 是**同步**的，拿不到需要联网查的账号名
      //（如 CodeArts 的 `/v5/caller-identity`）⇒ 导入路径此前只能落到
      // 写死的兜底值（线上两个华为账号昵称都是 `'CodeArts'`）。
      //
      // ⇒ 这里有 `provider.resolveNickname` 就**异步**补一次，用 `ctx.waitUntil`
      //   托住、不阻塞导入响应。失败静默（昵称只影响展示）。
      const provider = findProvider(providerId)
      if (provider?.resolveNickname !== undefined) {
        const nicknameTask = (async () => {
          const real = await provider.resolveNickname!(credential, AbortSignal.timeout(15_000))
            .catch(() => undefined)
          if (real === undefined || real === credential.nickname) return
          // ⚠️ **不能只靠 `createAccount` 的昵称补全**（我第一版就是这样，没生效）
          //
          // `createAccount` 内部用 `nicknameWorthUpdating` 判定，而那套判据是
          // 为「导入一个可能更差的昵称」设计的保守规则：它只认「空串 / 等于 uid /
          // uuid 形状」。而这里有问题的现值是 `'CodeArts'` 这种**写死的兜底名** ——
          // 它有「信息量」（是个词），于是判据认为不该替换 ⇒ **补了等于没补**。
          //
          // ⇒ `resolveNickname` 拿到的是**上游权威值**，优先级高于任何本地推测，
          //   直接覆盖（它只在「查到了真名」时才到这里，已排除 undefined/相同值）。
          await pool.setNickname(storageUid, real, Date.now())
        })().catch(() => {})
        ctx.waitUntil(nicknameTask)
      }

      imported.push({
        uid: storageUid,
        provider: providerId,
        nickname: credential.nickname,
        realm: realmOf,
        expiresAt: credential.expiresAt,
      })
    }

    // ⚠️ 只回 uid/nickname 等非敏感字段，**绝不回 token**
    return json({ ok: imported.length > 0, imported, skipped })
  }

  // ── 凭据状态（**不回 token**，只回是否已存 + 脱敏提示） ──
  if (path === '/admin/credentials' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const uids = await pool.listCredentialUids()
    return json({ realm, count: uids.length, uids })
  }

  // ── 账号池状态 ──
  if (path === '/admin/pool' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const counts = await stub.counts(realm, Date.now())
    return json({ realm, counts })
  }

  /*
   * ── 回填昵称（一次性修复动作，可重复执行）──
   *
   * 用户反馈「商汤和 qodercn 的用户名不行」的**存量**数据修复。
   *
   * 根因见 `persistProviderCredential`：补全函数存在但从未被调用，
   * 于是历史账号的 `nickname` 停留在 uid。上面的修复只对**新登录**生效，
   * 已存在的账号要主动回填一次。
   *
   * ⚠️ 逐个账号走一次上游 `userinfo` —— 那是唯一能拿到真名的来源。
   * 失败**不阻断**其余账号（用 allSettled 语义逐个 try）。
   */
  if (path === '/admin/accounts/refill-nicknames' && request.method === 'POST') {
    const realm = resolveRealm(url)
    const refillPool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const refillAccounts = await refillPool.listAccounts(realm, Date.now())
    const results: Array<{ uid: string, from: string, to: string, ok: boolean }> = []
    for (const account of refillAccounts) {
      const pid = account.provider ?? ''
      /*
       * ⚠️ 名单必须覆盖**所有**能读到真名的供应商（真实缺陷，2026-12-13）。
       *
       * 原先只有 qoder / qodercn / raccoon / minimax / minimaxintl ——
       * `zcode` 与 `codearts` 根本不在范围内，所以点「回填」对它们的
       * `vahkgvl6` / `hw096607406603087` 这类名字**毫无作用**。
       *
       * ⚠️ 与 `persistProviderCredential` 里的补全分支**必须同步**：
       * 两处名单分叉会产生「新登录能补、老账号补不了」这种半修状态。
       */
      const REFILLABLE = [
        'qoder', 'qodercn', 'raccoon', 'minimax', 'minimaxintl', 'zcode', 'codearts',
      ]
      if (!REFILLABLE.includes(pid)) continue
      try {
        const cred = (await (refillPool.getCredential(account.uid) as Promise<unknown>)) as
          | ProviderCredential
          | undefined
        if (cred === undefined) continue
        let name: string | undefined
        if (pid === 'qoder' || pid === 'qodercn') {
          const { fetchQoderUserNickname } = await import('./providers/qoder.js')
          name = await fetchQoderUserNickname(pid, cred, AbortSignal.timeout(10_000))
        } else if (pid === 'raccoon') {
          const { enrichRaccoonCredential } = await import('./providers/raccoon.js')
          const enriched = await enrichRaccoonCredential(cred, AbortSignal.timeout(10_000))
          if (enriched.nickname !== cred.nickname) name = enriched.nickname
        } else if (pid === 'codearts') {
          // ⚠️ 纯本地解析 refresh_token（JWT），不发网络请求
          const { fetchCodeartsNickname } = await import('./providers/codearts.js')
          name = fetchCodeartsNickname(cred)
        } else {
          const { fetchMinimaxIdentity } = await import('./providers/minimax.js')
          name = await fetchMinimaxIdentity(pid, cred, AbortSignal.timeout(10_000))
        }
        const target = (name ?? '').trim()
        if (target === '' || target === account.nickname) {
          results.push({ uid: account.uid, from: account.nickname, to: account.nickname, ok: false })
          continue
        }
        await refillPool.createAccount(
          { uid: account.uid, nickname: target, realm, provider: pid },
          Date.now(),
        )
        results.push({ uid: account.uid, from: account.nickname, to: target, ok: true })
      } catch (error) {
        results.push({
          uid: account.uid,
          from: account.nickname,
          to: error instanceof Error ? error.message.slice(0, 80) : 'error',
          ok: false,
        })
      }
    }
    return json({ realm, updated: results.filter((r) => r.ok).length, results })
  }

  // ── 账号列表 ──
  if (path === '/admin/accounts' && request.method === 'GET') {
    const realm = resolveRealm(url)
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await stub.listAccounts(realm, Date.now())
    // ⚠️ **凭据过期时刻**（epoch ms）—— 用户报「动不动就掉登录」时，
    // 这是**唯一**能回答「是凭据过期了还是账号被限流了」的观测口。
    // 不暴露它就只能靠猜，而这两者的处置完全不同：
    // 前者等自动续期（cron 每小时扫一次），后者要重新登录。
    //
    // ⚠️ 走**一次**批量 RPC（不是逐账号 `getCredential`）—— 后者是 N 次
    // DO 往返 + N 次 AES 解密，账号一多就很贵。
    // ⚠️ 取不到不该让整个列表 500（凭据读不到只是少一列信息）。
    const expiry = await stub.listCredentialExpiry(Date.now()).catch(
      () => ({}) as Record<string, number | null>,
    )
    // ⚠️ 只回可展示字段，**绝不回凭据**
    return json({
      realm,
      accounts: accounts.map((a) => ({
        uid: a.uid,
        // ⚠️ 必须回传 provider：面板靠它把账号分到各家卡片下。
        // 不回传时面板的 `.filter(a => a.provider === id)` 恒为空，
        // 表现为「点开供应商看不到自己的账号」（实测踩到）。
        provider: a.provider ?? LEGACY_PROVIDER,
        nickname: a.nickname,
        disabled: a.disabled,
        /**
         * ⚠️ **`reason` 必须按「当前是否真的被惩罚」过滤后再回** ——
         * 它是一个**自由文本附注**，历史上不会在成功时被清
         *（`noteSuccess` / `clearCooldowns` 都漏了，已修，但**存量数据仍是脏的**）。
         *
         * 线上实例（2026-11-27）：一个 buddy 账号 `coolKind:''` `until:0`
         * `fails:0`，完全健康，`reason` 却挂着 **10-17 的**
         * `waf_blocked: Illegal API invocation from an unapproved channel`。
         *
         * ⇒ 直接回原值等于把一条六周前的失败原因当成**当前状态**展示，
         * 而这会把排查引向完全错误的方向（我据此差点去改一个没坏的指纹）。
         *
         * 判据只用**带时间语义**的字段：`disabled` / `coolKind` / `until` /
         * `breakerUntil` / `degradeUntil` / `fails`。任一为「当前仍在生效」
         * 才回 `reason`；否则它必然是陈旧残留，回空串。
         *
         * ⚠️ 这里**不改存储**，只改呈现 —— 清理存量是写入侧的事，
         * 而读侧必须自证，否则「已修但旧数据还在」这种状态会一直误导人。
         */
        reason: (a.disabled
          || isActive(a.until, Date.now())
          || isActive(a.breakerUntil, Date.now())
          || isActive(a.degradeUntil, Date.now()))
          ? a.reason
          : '',
        credits: a.credits,
        // PR6：hard/soft 冷却到期即自动解冻，面板不再显示过期冷却种类。
        coolKind: isActive(a.until, Date.now()) ? a.coolKind : '',
        until: a.until,
        lastCheckinDay: a.lastCheckinDay,
        // ⚠️ 这几个字段是**验证记账是否发生**的唯一观测口。
        // 不暴露它们就无法确认「网关成功/失败后有没有真的更新池状态」——
        // 而记账失效是静默的（冷却/熔断形同虚设，但表面一切正常）。
        successCount: a.successCount,
        errTotal: a.errTotal,
        // ⚠️ 凭据过期时刻（null = 未知/读不到，**不是**「已过期」）。
        expiresAt: expiry[a.uid] ?? null,
        lastSuccess: a.lastSuccess,
        lastErr: a.lastErr,
        fails: a.fails,
        breakerUntil: a.breakerUntil,
        softStreak: a.softStreak,
        // ⚠️ 不只给模型名，还要给**到期时间与原因** ——
        // 面板的「模型限流」弹窗要显示「还剩多久 / 为什么被限」，
        // 只给名字无法回答用户最关心的那两个问题。
        modelCooldowns: Object.entries(a.modelCooldowns).map(([model, info]) => ({
          model,
          until: info?.until ?? 0,
          reason: info?.reason ?? '',
          hits: info?.hits ?? 0,
        })),
      })),
    })
  }

  // ── 手动触发某账号的任务（调试/面板用） ──
  if (path === '/admin/tasks/run' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      uid?: string
      realm?: string
      plan?: 'daily' | 'growth'
      includeRealChat?: boolean
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const planName = body.plan ?? 'daily'

    // 取账号 + **解密凭据**（任务动作需要 accessToken，否则必然 401）
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }

    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先通过 /admin/login/start 登录`, type: 'no_credential' } },
        409,
      )
    }

    const result = await startRun(env, {
      uid: account.uid,
      nickname: account.nickname,
      realm: account.realm,
      plan: planName,
      ...(body.includeRealChat === undefined ? {} : { includeRealChat: body.includeRealChat }),
    })
    return json(result)
  }

  // ── 任务运行状态查询 ──
  if (path === '/admin/tasks/status' && request.method === 'GET') {
    const uid = url.searchParams.get('uid')
    if (uid === null || uid === '') return json({ error: { message: 'uid 必填' } }, 400)
    const stub = env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(uid))
    const status = await stub.status(uid)
    return json({ uid, status: status ?? null })
  }

  // ── 把任务步骤入队并唤起 alarm（**Worker 只转发，不执行**） ──
  if (path === '/admin/tasks/start' && request.method === 'POST') {
    const bodyResult = await readAdminBody<{
      uid?: string
      realm?: string
      plan?: 'daily' | 'growth'
      includeRealChat?: boolean
    }>(request, env)
    if (!bodyResult.ok) return bodyResult.response
    const body = bodyResult.body
    if (typeof body.uid !== 'string' || body.uid === '') {
      return json({ error: { message: 'uid 必填' } }, 400)
    }
    const realm = body.realm ?? 'cn'
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const account = await pool.getAccount(body.uid)
    if (account === undefined) {
      return json({ error: { message: `账号不存在：${body.uid}` } }, 404)
    }
    const credential = (await pool.getCredential(body.uid)) as LoginCredential | undefined
    if (credential === undefined) {
      return json(
        { error: { message: `账号 ${body.uid} 没有凭据，请先登录`, type: 'no_credential' } },
        409,
      )
    }
    const result = await startRun(env, {
      uid: body.uid,
      nickname: account.nickname,
      realm: account.realm,
      plan: body.plan ?? 'daily',
      ...(body.includeRealChat === undefined ? {} : { includeRealChat: body.includeRealChat }),
    })
    return json(result)
  }

  // ── OpenAI 兼容：模型列表 ──
  if (path === '/v1/models' && request.method === 'GET') {
    // ⚠️ **必须遍历两个 realm**（实测踩到：WorkBuddy 国际版在目录里完全消失）。
    //
    // 账号按凭据的 `extras.realm` 分片存放（国际版在 `global`），
    // 而这里原先只看 `?realm=`（缺省 `cn`）—— 于是国际版**永远不会出现**，
    // 表现为「账号登录好了、别处也能用，但 /v1/models 里没有它」，
    // 客户端根本选不到。
    //
    // ⚠️ 每个账号要**连它的 realm 一起记**：取凭据必须回到**同一个分片**的
    // DO stub（跨分片拿不到）。丢掉 realm 会让国际版账号在取凭据时丢失，
    // 或者更糟 —— 拿 cn 分片的同名 uid 去取到别人的凭据。
    //
    // 客户端仍可用 `?realm=` 限定只看某一个分片（保留原有语义）。
    /*
     * ⚠️ 必须走 `resolveRealm` 白名单（安全缺陷，2026-12-13）：
     * 原实现把查询参数**原样**喂给 `idFromName`，而它会对任意字符串
     * 实例化一个新 DO 并跑建表迁移 ⇒ 一个有效子密钥就能无上限地制造
     * DO 实例、吃掉全账户共享的存储/请求配额。
     */
    const requestedRealm = url.searchParams.get('realm')
    const realms: Array<'cn' | 'global'> = requestedRealm === null || requestedRealm === ''
      ? ['cn', 'global']
      : [resolveRealm(url)]

    const pools = new Map<string, ReturnType<typeof env.ACCOUNT_POOL.get>>()
    for (const r of realms) pools.set(r, env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(r)))

    // ⚠️ **只列「有账号」的供应商的模型**（用户要求）。
    //
    // 没有账号的供应商，其模型选了也只会报「没有可用账号」——
    // 列出来只会让客户端挑到一个必然失败的模型。
    // 这也让「登录后再显示」自然成立：登录后账号数变化，模型即出现。
    //
    // 只对声明 `listModels` 的家拉目录；逐家**串行**（同时出站连接上限 6，
    // 且并行打上游更容易触发风控）。
    // 账号 + 它所在的分片（取凭据/停用列表都要回到同一分片）
    type Sourced = { account: AccountState; realm: string }
    const byProvider = new Map<string, Sourced[]>()
    for (const r of realms) {
      const pool = pools.get(r)
      if (pool === undefined) continue
      for (const a of await pool.listAccounts(r, Date.now())) {
        const pid = a.provider ?? LEGACY_PROVIDER
        const list = byProvider.get(pid) ?? []
        list.push({ account: a, realm: r })
        byProvider.set(pid, list)
      }
    }

    const data: Array<Record<string, unknown>> = []
    const errors: Array<{ provider: string; error: string }> = []
    let disabledTotal = 0

    // ⚠️ 读一次「已被用户关闭的供应商」——关闭 = **彻底关掉**：
    // 它们的模型**不出现在目录里**（也不允许路由到，见 handleChatCompletions
    // 的同类判据）。设置是全局的，故只需读 cn 分片一次。
    const userDisabledProviders = new Set<string>()
    try {
      const cnPool = pools.get('cn') ?? env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName('cn'))
      for (const id of (await cnPool.getProviderSettings()).disabled) userDisabledProviders.add(id)
    } catch {
      // 读不到设置就按「都没关」处理 —— 目录功能不该因为偏好读取失败而整体失败
    }

    for (const [providerId, list] of byProvider) {
      // ⚠️ 用户关闭的家直接跳过（不入 errors：那不是**故障**，是用户的**选择**）
      if (userDisabledProviders.has(providerId)) continue
      const provider = findProvider(providerId)
      if (provider === undefined || !provider.capabilities.listModels) continue
      const picked = list.find((x) => !x.account.disabled)
      if (picked === undefined) continue
      // ⚠️ 用**该账号自己分片**的 stub 取凭据与停用列表
      const pool = pools.get(picked.realm)
      if (pool === undefined) continue
      const credential = (await pool.getCredential(picked.account.uid)) as ProviderCredential | undefined
      if (credential === undefined) continue

      // ⚠️ 停用列表是**按供应商**存的，但存在各自 realm 的分片里。
      // 合并两边，否则「国际版关掉的模型」在国内分片里查不到、会重新冒出来。
      const disabled = new Set<string>()
      for (const p of pools.values()) {
        for (const id of await p.getDisabledModels(providerId)) disabled.add(id)
      }
      disabledTotal += disabled.size

      try {
        const bound = providerForCall(providerId, provider, () => bindBuddy(env))
        // ⚠️ 走**续期重试**：过期的令牌不该让整家从目录里消失。
        // 实测踩到：raccoon 的 access token 过期后，/v1/models 直接把它
        // 归到 errors 里，客户端看到的是「这家没有模型」——
        // 而它其实只需要续期一次就恢复。
        const { value: models } = await withRefreshRetry(env, pool, picked.realm, providerId, credential, (c) =>
          bound.listModels(c, AbortSignal.timeout(20_000)),
        )
        for (const m of models) {
          if (disabled.has(m.id)) continue
          const base = m as unknown as Record<string, unknown>
          // ⚠️ **目录里一律带 `provider/` 前缀**（用户要求「加上前缀，方便区分」）。
          //
          // 早先还给默认供应商额外暴露一份**裸名**，结果是同一个模型在目录里
          // 出现两次（`buddy/glm-5.3-flash` 与 `glm-5.3-flash`），
          // 而多家又有同名模型（`buddy/`、`codearts/`、`trae/` 都有
          // `deepseek-v4.1-flash`）—— 用户看到裸名根本分不清是哪一家。
          //
          // ⚠️ **请求侧仍然接受裸名**（回退到默认供应商，见 `splitModelName`）：
          // 已有的客户端配置不会因为这个改动而失效，只是目录里不再列它。
          // 兼容与无歧义两件事分开处理 —— 目录负责「说清楚」，路由负责「不breaking」。
          // ⚠️ 补三个面板要展示的字段（用户要求「加计费倍率和所属提供商」）：
          //   · `priceFactor` —— 从模型名后缀（`· x0.05`）解析的计费倍率；
          //     `Infinity` 表示「没标倍率」（不等于免费），`0` 才是免费。
          //   · `providerName` —— 该家的展示名（`Buddy（国内版）`），
          //     面板要显示「所属提供商」；光给 id 用户认不出中文别名。
          //   · `realm` —— `cn` / `global`。同名模型跨 realm 也存在，
          //     展示它才能解释「为什么同一个名字出现两次」。
          //
          // ⚠️ 只在这里补一次：`/v1/models` 的**所有供应商条目**都经过这一行，
          // 逐家各写一遍必然漏（本项目已多次吃过「只改一半」的教训）。
          // ⚠️ **必须补 OpenAI 规范的三个必填字段**（黑盒排查实测）
          //
          // 单家条目此前只有 `...base`（`ProviderModel`，不含这三个字段）
          // ⇒ 13/15 的条目缺 `object`、`owned_by`，**全部**缺 `created`。
          //
          // ⚠️ 为什么必须补：客户端（Cherry Studio / Open WebUI / OpenAI SDK 等）
          //   按 OpenAI 规范读 `object` 与 `owned_by`。缺失时各客户端表现不一：
          //   有的直接跳过该条目（模型列表莫名变短），有的把归属显示成空。
          //   而这些条目**功能完全正常** —— 属「规范不合规导致的假故障」。
          //
          // `created` 用 0（与 `gateway/models.ts` 的既有口径一致）：
          // 我们无从得知上游模型的真实创建时刻，**编造一个具体时间**
          // 比如实给 0 更糟（那是在伪造数据）。
          data.push({
            ...base,
            id: `${providerId}/${m.id}`,
            object: 'model',
            created: 0,
            // ⚠️ 归属是**该供应商**，不是默认供应商 —— 默认值已改成 Trae，
            // 写错会把腾讯的模型标成「属于 Trae」。
            owned_by: providerId,
            // ⚠️ **优先用 provider 解析出的真实倍率**（buddy 的 `credits` 字段）。
            // 只有该家没提供时才退回「从模型名抠」—— 名字里通常不写倍率，
            // 抠出来 39/46 都是空（我第一版就是这么错的）。
            priceFactor: m.priceFactor ?? priceFactorFromName(m.name || m.id),
            providerName: provider.name,
            // ⚠️ 用 `picked.realm`（该账号**实际所在**的分片），
            // 不按 providerId 猜 —— realm 是记在凭据的 `extras.realm` 上的，
            // 同一家理论上可以有跨分片的账号。
            realm: picked.realm,
          })
        }
      } catch (error) {
        // ⚠️ 逐家兜错：一家失败不该让整个目录 500（用户可能只想用另一家）
        errors.push({
          provider: providerId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // ── 聚合 provider 的虚拟模型（用户要求「同步聚合模型功能」）──
    //
    // ⚠️ 它**不是注册表里的 Provider**（见 `gateway/aggregate.ts` 文件头），
    // 故不会被上面那个 `byProvider` 循环列出来 —— 必须在这里显式追加，
    // 否则用户看不到 `aggregate/auto` 与各规范名。
    //
    // ⚠️ 单家失败只跳过它（`loadAggregateCatalogForModels` 内部逐家兜错）：
    // 聚合目录缺席不该让**整个** `/v1/models` 失败。
    try {
      // ⚠️ 读齐**每家的停用模型**（与主目录同源：都存在各自 realm 的分片里）。
      // 两个 realm 都要读，否则「国际版关掉的模型」在国内分片里查不到、会冒出来。
      const disabledModels = new Map<string, Set<string>>()
      for (const providerId of providerIds()) {
        const set = new Set<string>()
        for (const p of pools.values()) {
          for (const id of await p.getDisabledModels(providerId)) set.add(id)
        }
        if (set.size > 0) disabledModels.set(providerId, set)
      }
      const virtuals = await loadAggregateCatalogForModels(
        env, realms, userDisabledProviders, disabledModels,
      )
      // `auto` 放最前（它是「不指定模型」的入口）
      // ⚠️ `name` **必须给**：面板「模型」页有「名称」列，
      // 缺了就是**整列空白**（实测反馈：19 个 aggregate 条目名称列全空，
      // 看起来像渲染失败）。`VirtualModel` 本来就有 `name` 字段，只是没往外发。
      // ⚠️ 聚合条目也要补 `priceFactor` / `providerName` / `realm`，
      // 否则面板那几列对聚合行**全是空白**（与普通条目不一致，看着像坏了）。
      //   · `priceFactor`：聚合条目不按倍率排序（它按**临期**排），
      //     但「这个规范名底下最低倍率是多少」对用户仍有信息量 ——
      //     取所有候选里**最小**的那个（即最便宜渠道）。
      //   · `providerName`：显示「聚合」而不是留空。
      //   · `realm`：聚合跨分片汇总，故标 `'*'`（面板据此显示「全部」）。
      const cheapestOf = (cands: ReadonlyArray<{ price: number }>): number => {
        const vals = cands.map((c) => c.price).filter((n) => Number.isFinite(n))
        return vals.length === 0 ? Number.POSITIVE_INFINITY : Math.min(...vals)
      }
      data.push({
        id: `${AGGREGATE_PROVIDER_ID}/${AGGREGATE_AUTO}`,
        object: 'model',
        // ⚠️ OpenAI 规范必填。聚合是虚拟条目、没有真实创建时刻，
        // 用 0（与单家条目、`gateway/models.ts` 同口径）——
        // 编造一个具体时间比如实给 0 更糟。
        created: 0,
        owned_by: AGGREGATE_PROVIDER_ID,
        name: '自动选择（临期优先）',
        priceFactor: cheapestOf(
          virtuals.flatMap((v) => v.candidates),
        ),
        // ## 🔴 自动模型必须暴露图片能力（用户报「自动 DeepSeek 不支持图像识别」）
        //
        // ⚠️ 根因是**我们没往外发这个字段**，不是能力缺失：
        // 聚合条目此前只有 id/name/price，客户端读不到 `supportsImage`
        // 就按 OpenAI 惯例默认「不支持」⇒ 面板和客户端都显示不能传图。
        // 而底层渠道（实测 trae / qoder 的 DeepSeek）**是支持的**。
        //
        // ⚠️ `auto` 越多个规范名，口径越保守（`every`）——
        // 与 `imageCapableOf` 不同：后者是「同一规范名的多个渠道」，
        // 而 auto 是「**跨规范名**」，候选池大得多，放松会更容易踩到不支持的。
        // 路由侧仍会按实际请求再过滤一次（见 `requestHasImage`），故这里是双保险。
        supportsImage: virtuals.length > 0
          && virtuals.every((v) => v.supportsImage),
        providerName: '聚合（跨渠道）',
        realm: '*',
      })
      for (const v of virtuals) {
        data.push({
          id: `${AGGREGATE_PROVIDER_ID}/${v.key}`,
          object: 'model',
          created: 0,
          owned_by: AGGREGATE_PROVIDER_ID,
          // ⚠️ 兜底到 key：万一某条目 name 为空，也不该给一个空单元格
          name: v.name || v.key,
          priceFactor: cheapestOf(v.candidates),
          // ⚠️ 用 `VirtualModel.supportsImage`（已按「全部候选都支持」的
          // 保守口径算好），不要在这里再各算一遍 —— 两处判据分叉必然
          // 出现「目录说支持、实际却随机失败」。
          supportsImage: v.supportsImage,
          providerName: '聚合（跨渠道）',
          realm: '*',
        })
      }
    } catch (error) {
      errors.push({
        provider: AGGREGATE_PROVIDER_ID,
        error: error instanceof Error ? error.message : String(error),
      })
    }

    if (data.length === 0 && errors.length === 0) {
      return jsonError(
        503,
        '没有任何可用账号（请先在面板登录或导入凭据）',
        'no_available_account',
      )
    }
    // ⚠️ 子密钥要**过滤模型目录**：只留它被允许的。
    // 不过滤的话用户能看到 100 个模型、挑一个、然后被 403 ——
    // 「看得见但用不了」比「看不见」更让人困惑。
    // 主密钥（`v1Auth.kind === 'admin'`）不过滤。
    const visible = v1Auth?.kind === 'subkey'
      ? data.filter((m) => modelAllowed(String(m.id), v1Auth.record.limits.models))
      : data
    return json({
      object: 'list',
      data: visible,
      ...(errors.length === 0 ? {} : { errors }),
      disabledCount: disabledTotal,
    })
  }

  // ── OpenAI 兼容：对话（**流式 SSE 透传**） ──
  if (path === '/v1/chat/completions' && request.method === 'POST') {
    const realm = resolveRealm(url)
    // ⚠️ 子密钥必须在**这里**鉴权：模型白名单要从请求体读 model，
    // 而请求体只能读一次（读两遍会报 Body already used）。
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleChatCompletions(request, env, realm, ctx, guard.key)
    // ⚠️ 流式响应必须**原样返回** —— 不要在这里包装或缓冲，
    // 那会破坏逐字输出并可能超出 CPU 预算。
    return result.response
  }

  // ── OpenAI **Responses API**（新一代客户端：Codex CLI 等） ──
  //
  // ⚠️ **与 `/v1/chat/completions` 并存**，不做「格式开关」：
  // 客户端用哪套协议由它自己请求的 URL 决定。做成互斥开关只会让
  // 「另一个协议的客户端在切换后突然失效」，而网关这边没有任何互斥的理由 ——
  // 两者共用同一份 provider 路由、账号池与图片入站。
  // 依据：参考实现 `openai-gateway/responses.ts:12-16`。
  if (path === '/v1/responses' && request.method === 'POST') {
    const realm = resolveRealm(url)
    // 同 Chat 路径：子密钥鉴权与模型白名单都在 `guardV1` 里收口。
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleResponses(request, env, realm, ctx, guard.key)
    // 同 Chat 路径：流式响应**原样返回**，不在这里包装或缓冲。
    return result.response
  }

  // ── Anthropic **Messages API**（Claude Code / Anthropic SDK 原生协议） ──
  //
  // 与 `/v1/responses` 同一条思路：**并存而不是二选一** —— 客户端用哪套协议
  // 由它请求的 URL 决定，三者共用同一份 provider 路由、账号池与子密钥记账。
  //
  // ⚠️ 鉴权已支持 `x-api-key`（见 `authz.ts` 的 `clientKeyOf`）——
  // Claude Code 发的正是这个头，不是 `Authorization`。
  if ((path === '/v1/messages' || path === '/messages') && request.method === 'POST') {
    const realm = resolveRealm(url)
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleMessages(request, env, realm, ctx, guard.key)
    // 流式响应**原样返回**（不包装、不缓冲）
    return result.response
  }

  // `count_tokens` 是 Claude Code 启动时会调的**估算**端点。
  //
  // ⚠️ 它**不碰上游**（纯本地估算，见 `handleCountTokens` 的说明）——
  // 故不需要 realm，也不消耗任何配额。但仍要走子密钥的模型白名单，
  // 否则一把受限的子密钥能借它探测「哪些模型存在」。
  if ((path === '/v1/messages/count_tokens' || path === '/messages/count_tokens')
    && request.method === 'POST') {
    const guard = await guardV1(request, env, v1Auth)
    if (guard.denied !== undefined) return guard.denied
    const result = await handleCountTokens(request, env, guard.key)
    return result.response
  }

  return json({ error: { message: 'not found', path } }, 404)
}

/**
 * 把一次运行入队并唤起 alarm。
 *
 * ⚠️ 这里**不等待任务完成** —— 只做入队 + 排 alarm，立刻返回。
 * 实际执行发生在 TaskRunnerDO 的 `alarm()` 里（每次一步）。
 */
async function startRun(
  env: Env,
  input: {
    uid: string
    nickname: string
    realm: string
    plan: 'daily' | 'growth'
    /** ⚠️ 显式开启才会跑「需要真实对话」的任务（会消耗配额）。 */
    includeRealChat?: boolean
  },
): Promise<{ ok: boolean; queued: number; note?: string }> {
  const steps: TaskStep[] = planByName(input.plan, {
    ...(input.includeRealChat === undefined ? {} : { includeRealChat: input.includeRealChat }),
  })
  // ⚠️ 上下文不带令牌：TaskRunnerDO 每步向账号池现取（明文 bearer 不落盘）。
  const context: RunContext = {
    uid: input.uid,
    nickname: input.nickname,
    realm: input.realm,
  }
  const stub = env.TASK_RUNNER.get(env.TASK_RUNNER.idFromName(input.uid))
  await stub.start(input.uid, steps, context, Date.now())
  return { ok: true, queued: steps.length }
}

/**
 * 任务时点表（UTC+8）。
 *
 * ⚠️ **为什么时点在代码里而不是 cron 表达式里**：账户 Free 计划的 cron 配额只有
 * **5 个**，实测已被其他 Worker 占去 4 个，本项目只能用 **1 个**（每小时触发）。
 * 因此用「每小时唤醒 + 按 UTC+8 小时分发」的形态。
 *
 * 时点沿用 Go 侧默认（`scheduler.go`）：签到 9/21、活跃上报 10。
 * 改时点只改这张表，**不需要重新部署 wrangler 配置**。
 */
const SCHEDULE_UTC8: Record<number, 'daily' | 'growth'> = {
  9: 'daily', // 签到
  10: 'growth', // 活跃上报 / 任务扫描
  21: 'daily', // 签到（第二趟）
}

/** 取当前 UTC+8 小时。用固定偏移，不依赖 `Intl`/本机时区（Workers 恒 UTC）。 */
function hourUtc8(now: number): number {
  const CST_OFFSET = 8 * 60 * 60 * 1000
  return new Date(now + CST_OFFSET).getUTCHours()
}

/**
 * Cron 扇出：**只唤起，不执行**。
 *
 * ⚠️ Free 计划 Cron CPU 只有 10ms（AGENTS.md §8.2.1），故这里只做：
 * 判断时点 → 列账号 → 对每个账号调一次 `start()`（入队 + 排 alarm）→ 立即返回。
 * **任何实际的上游请求都发生在 DO 的 alarm 里。**
 */
/**
 * 提前量：凭据距过期**不足**这个时长就主动续期（1 小时）。
 *
 * ⚠️ 取值对齐参考实现（`src/refresh.ts:1-2` 的 `REFRESH_LEAD_MS = 3_600_000`，
 * 注释写明「对齐真实插件的 `36e5`」）。
 *
 * 为什么是 1 小时而不是更短：本服务的续期载体是**每小时一条 cron**。
 * 若提前量 < 1 小时，就可能出现「这次 cron 看过还没到期、下次 cron 时已过期」
 * 的空档 —— 那正是「动不动就掉登录」。取 1 小时可保证**至少被扫到一次**。
 */
const REFRESH_LEAD_MS = 3_600_000

/**
 * **保活**提前量：距上次续期满这个时长就主动续一次（7 天）。
 *
 * ## 🔴 为什么光有「距过期不足 1 小时」不够（真实缺陷）
 *
 * 腾讯系（`buddy` / `workbuddy`）的 access_token 有效期**以天计** ——
 * 参考实现实测到 60 / 30 / 28 天三批（上游在持续收缩）。而 lead-time 判据
 * 只在「距过期不足 1 小时」时才放行 ⇒ 调度器每小时都跑，但**每轮都被跳过**
 * ⇒ `refresh_token` 闲置 28 天后被服务端**作废**：
 *
 * ```
 * POST /v2/plugin/auth/token/refresh
 * → 401 {"code":12153,"msg":"12153:refresh token is invalid"}
 * ```
 *
 * 用户看到的是「凭据过期」，而真实原因是**我们让它闲置太久**。
 * 且按原实现，这个缺陷在 28 天后**必然复发**。
 *
 * ## ⚠️ 三条取舍（别按直觉改）
 *
 * 1. **判据是「距上次续期多久」，不是「TTL 的百分比」**：TTL 在
 *    60/30/28 天之间变过，按比例算（60×20%=12 天）会贴到闲置红线；
 * 2. **`REFRESH_LEAD_MS` 一个字都不改**：它是**所有家共用**的。改大等于让
 *    codearts / gemini 这类 TTL≈1h、且 refresh_token **一次性**的家每轮都续期
 *    —— 那会把它们的 refresh_token 全烧光（本项目已因此丢过账号）；
 * 3. **只对「TTL 以天计」的家生效**（见 {@link KEEPALIVE_PROVIDERS}）：
 *    这是**可选**的保活腿，不是全局策略。
 *
 * ⚠️ 「上次续期时刻」怎么取：续期会重签 access_token，
 * 而 JWT 的 `iat` **天然就是**那个时刻 ⇒ 不需要新字段。
 * 解不出 `iat` 时**退化成旧行为**（不保活），而不是每轮都续
 * —— 后者会把所有解不出 JWT 的凭据白白刷新一遍。
 */
const KEEPALIVE_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 适用**保活**的供应商（TTL 以天计、且 refresh_token 会因闲置而失效）。
 *
 * ⚠️ 只放这两家。**不要**把 TTL≈1h 的家加进来 —— 见
 * {@link KEEPALIVE_MAX_IDLE_MS} 的取舍第 2 条。
 */
const KEEPALIVE_PROVIDERS: ReadonlySet<string> = new Set(['buddy', 'workbuddy'])

/**
 * 从 JWT 的 `iat`（秒）解出「上次续期时刻」（毫秒）。
 *
 * @returns `0` = 解不出（**不是**「从未续期」—— 调用方据此退化成旧行为）
 */
function credentialIssuedAtMs(accessToken: string): number {
  const parts = accessToken.split('.')
  if (parts.length < 2) return 0
  try {
    const json = atob((parts[1] ?? '').replaceAll('-', '+').replaceAll('_', '/'))
    const payload = JSON.parse(json) as Record<string, unknown>
    const iat = payload.iat
    return typeof iat === 'number' && Number.isFinite(iat) && iat > 0 ? iat * 1000 : 0
  } catch {
    return 0
  }
}

/**
 * 扫一遍所有账号，把**快过期**的凭据提前续掉。
 *
 * 这是「动不动就掉登录」的根治手段：把「撞到 401 才续期」变成
 * 「过期前就换好」。
 *
 * ⚠️ **只对有 `refresh` 能力的家动手**（`provider.refresh !== undefined`）——
 * 其余家（zcode 静态凭据、opencode 匿名通道、loomy 无端点）**没有可续期的
 * 东西**，硬试只会是「不实承诺」并白打上游。
 *
 * ⚠️ 逐账号 try：单条失败不影响其他账号（一个坏凭据不该让全场不续期）。
 *
 * ⚠️ `expiresAt` 为 0 表示**未知**（不是「已过期」）—— 那是导入凭据时
 * 上游没给过期时间的情形。**不拿它去续期**（无从判断该不该续），
 * 留待请求路径的 401 兜底。
 */
async function refreshExpiringCredentials(env: Env, now: number): Promise<void> {
  // PR6：先收集全部到期候选并按过期时刻排序（最紧急优先），再分批
  // 有限并发处理。旧实现逐账号串行无预算，账号一多就长时间阻塞 cron
  // 并串行拖住任务扇出。超预算/超批次的剩余下轮继续，并如实记日志。
  interface Candidate {
    realm: string
    pool: ReturnType<Env['ACCOUNT_POOL']['get']>
    account: { uid: string }
    providerId: string
    provider: NonNullable<ReturnType<typeof findProvider>>
    credential: ProviderCredential
    expiresAt: number
    dueByExpiry: boolean
  }
  const candidates: Candidate[] = []
  for (const realm of ['cn', 'global']) {
    const pool = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await pool.listAccounts(realm, now)
    for (const account of accounts) {
      if (account.disabled) continue
      const providerId = account.provider ?? LEGACY_PROVIDER
      const provider = findProvider(providerId)
      if (provider?.refresh === undefined) continue
      let credential: ProviderCredential | undefined
      try {
        credential = (await pool.getCredential(account.uid)) as ProviderCredential | undefined
      } catch {
        continue
      }
      if (credential === undefined) continue
      const expiresAt = credential.expiresAt
      if (!Number.isFinite(expiresAt) || expiresAt <= 0) continue
      const dueByExpiry = expiresAt - now <= REFRESH_LEAD_MS
      const dueByKeepAlive = KEEPALIVE_PROVIDERS.has(providerId)
        && (() => {
          const issuedAt = credentialIssuedAtMs(credential.accessToken)
          if (issuedAt <= 0) return false
          return now - issuedAt >= KEEPALIVE_MAX_IDLE_MS
        })()
      if (!dueByExpiry && !dueByKeepAlive) continue
      candidates.push({ realm, pool, account, providerId, provider, credential, expiresAt, dueByExpiry })
    }
  }
  candidates.sort((a, b) => a.expiresAt - b.expiresAt)
  const result = await runBatchedWithBudget(
    candidates,
    // 并发 3（同时出站连接上限 6，留余量）；单轮最多 50 个、预算 50 秒。
    { concurrency: 3, maxItems: 50, deadlineAt: now + 50_000 },
    async (candidate) => {
      const { realm, pool, account, providerId, provider, credential, expiresAt, dueByExpiry } = candidate
      try {
        await refreshAndPersist({
          pool, realm, providerId, credential,
          refresh: (c) => provider.refresh!(c, AbortSignal.timeout(30_000)),
        })
        console.log(
          `[cron] ${providerId} ${account.uid} 主动续期成功`
            + `（${dueByExpiry ? '临近过期' : '保活'}，原过期于 ${new Date(expiresAt).toISOString()}）`,
        )
      } catch (error) {
        console.error(
          `[cron] ${providerId} ${account.uid} 主动续期失败：`,
          error instanceof Error ? error.message : String(error),
        )
      }
    },
  )
  if (result.deferred > 0) {
    console.warn(`[cron] 续期预算已满，本轮处理 ${result.processed} 个，剩余 ${result.deferred} 个下轮继续`)
  }
}

async function scheduled(event: ScheduledController, env: Env): Promise<void> {
  const now = Date.now()
  const hour = hourUtc8(now)
  const plan = SCHEDULE_UTC8[hour]

  // PR6：任务扇出先行，续期扫描不再串行阻塞扇出。任务步每步现取凭据，
  // 扇出后立刻续期不影响任务拿到新令牌；续期本身有批次/预算上限。
  if (plan !== undefined) {
    const realm = 'cn'
    const stub = env.ACCOUNT_POOL.get(env.ACCOUNT_POOL.idFromName(realm))
    const accounts = await stub.listAccounts(realm, now)
    const eligible = accounts.filter(
      (account) => (account.provider ?? LEGACY_PROVIDER) === ENV_BOUND_PROVIDER && !account.disabled,
    )
    console.log(`[cron] ${event.cron} UTC+8 ${hour} 时点 → plan=${plan}，扇出 ${eligible.length} 个账号`)
    for (const account of eligible) {
      try {
        await startRun(env, {
          uid: account.uid,
          nickname: account.nickname,
          realm: account.realm,
          plan,
        })
      } catch (error) {
        console.error(`[cron] 账号 ${account.uid} 入队失败：`, error instanceof Error ? error.message : String(error))
      }
    }
  } else {
    console.log(`[cron] ${event.cron} UTC+8 ${hour} 时点无任务，只做续期扫描`)
  }

  try {
    await refreshExpiringCredentials(env, now)
  } catch (error) {
    console.error('[cron] 主动续期整体失败：', error instanceof Error ? error.message : String(error))
  }
}

export default {
  fetch: handle,
  scheduled,
}

// 未被使用的导出保留给后续步骤（第 6 步的网关需要），避免 tree-shaking 误删注释里的说明。
export { cliChatHeaders, resolveUpstream }
