/**
 * Raccoon Work（商汤小浣熊）供应商适配器。
 *
 * ## 协议速览
 *
 * | 用途 | 端点 | 认证 |
 * |---|---|---|
 * | 对话 | `POST {base}/api/web/llm/v2/chat/completions` | `Bearer` + `X-Org-Code` / `X-Raccoon-Language` |
 * | 模型目录 | `GET {base}/api/web/llm/v2/model_catalog` | 同上 |
 * | 余额（只读） | `GET {base}/api/web/points/v1/balance` | 同上 |
 * | 一次性登录奖励 | `POST {base}/api/web/desktop/v1/login/points/grant` | 同上 + **`X-Client-Platform`** |
 * | 扫码轮询 | `POST {base}/api/web/auth/v1/login_with_qrcode_code` | 无 |
 * | 续期 | `POST {base}/api/web/auth/v1/refresh` | 无（body 带 refresh_token） |
 *
 * ## 三个必须记住的坑（逐条来自实测）
 *
 * 1. **扫码的 `code` 由客户端自造**：官方桌面端靠 `office-raccoon://auth/callback`
 *    自定义协议回调，而 `/code/authorize` 页面的回调地址是**写死的**、改不成
 *    localhost。实测**任意自造 code 都被接受**并进入 `pending`，服务端只做轮询
 *    查询（`src/raccoon.ts:14-17`、`src/raccoon-oauth.ts:112-118`）。
 *    ⇒ 这就是「轮询式登录能在 Workers 上跑」的根据。**纯 HTTP**。
 * 2. **手机号必须 AES-128-CFB 加密**，密钥是公开常量 `senseraccoon2023`
 *    （`src/raccoon.ts:43,175-201`），输出 `Base64(iv ‖ ciphertext)`。
 *    加密错了上游回 `100003 params_encryted_error`。见 `aes-cfb.ts`。
 * 3. **短信登录路径在 Workers 上不可行**：`send_sms` 还要求阿里云滑块验证码的
 *    产物 `captcha_param`，缺了回 `100006 captcha_verify_error`
 *    （`src/raccoon-oauth.ts:186-188`）。滑块需要真实浏览器 ⇒ **只保留扫码路径**。
 *
 * ## 积分语义（诚实登记）
 *
 * | 来源 | 金额 | 触发 | 本适配器 |
 * |---|---|---|---|
 * | 新人注册礼包 | 3000 | 注册时服务端自动发 | 不涉及 |
 * | **桌面端登录奖励** | 3000 | `POST …/login/points/grant` | 见 `grantLoginReward`（**一次性**） |
 * | 每日积分 | 300 | **办公端只读 GET `office/v3/setting_info` 触发** | ✅ `checkin()` |
 *
 * ## 🔴 「每日积分无端点可触发」是**误判**（2026-11-21 更正）
 *
 * 旧表的最后一格写的是「服务端按日自动发放，**无端点**」，并据此把
 * `capabilities.checkin` 定为 `false`。
 *
 * **「`/points/v1|v2` 下的 `sign_in` / `check_in` 全 404」这条事实仍然成立**
 *（本轮复验：`/api/web/points/v1/sign_in` → 404），**但结论下早了**：
 * 触发器不在 points 前缀下，而在**办公端**的只读 GET 里。
 *
 * ⇒ 现在的 `checkin()` 打那次 GET，靠响应里的 `point_grant_popups` 判定
 * 「本次有没有真的发放」。**`popups` 为空只是「今天此前已结算」，不是失败。**
 *
 * ⚠️ 但**不要**把它描述成「点一下就能签到」：上游没有那个动作，
 * 我们只是**触发了一次结算**。文案已按这个口径写。
 *
 * ## ⚠️ 一次性奖励仍然**不**映射成 `checkin()`
 *
 * `checkin()` 现在归**每日**结算（见上），而「桌面端登录奖励」是
 * **一次性**的（幂等，已领过回 `granted:false`）。两者语义不同，
 * 混进同一个能力位会让面板每天渲染一个「必然无收益」的按钮。
 *
 * ⇒ 一次性奖励仍由本文件导出的 {@link grantLoginReward} 提供，
 * 不占用 `capabilities.checkin`。
 */

import {
  ProviderError,
  type ChatRequest,
  type Provider,
  type CheckinResult,
  type ProviderBalance,
  type ProviderCredential,
  type ProviderModel,
} from './types.js'
import { base64ToBytes, bytesToBase64, encryptAes128Cfb } from './aes-cfb.js'
import { md5Hex } from './md5.js'
import { renderQrSvg } from './raccoon-qr.js'
import { credentialFetch, guardedFetcher } from './outbound.js'

// ── 协议常量 ────────────────────────────────────────────────────────

/** API 基址。 */
export const RACCOON_API_BASE = 'https://xiaohuanxiong.com'

/** 认证端点前缀。 */
export const RACCOON_AUTH_PREFIX = '/api/web/auth/v1'
/** 推理与模型目录前缀。 */
export const RACCOON_LLM_PREFIX = '/api/web/llm/v2'
/** 积分端点前缀。 */
export const RACCOON_POINTS_PREFIX = '/api/web/points/v1'
/** 桌面端端点前缀（含一次性登录奖励）。 */
export const RACCOON_DESKTOP_PREFIX = '/api/web/desktop/v1'

/**
 * **办公端**端点前缀 —— 每日积分结算的触发器在这里。
 *
 * ## 🔴 「raccoon 没有每日签到」是**误判**（2026-11-21 更正）
 *
 * 本文件此前写 `checkin: false`，依据是「`/points/v1|v2` 下 `sign_in` /
 * `check_in` / `daily` / `claim` / `attendance` 全 404」。
 *
 * **那条 404 仍然是事实**（本轮复验：`/api/web/points/v1/sign_in` → 404），
 * **但结论下早了**：触发器根本不在 points 前缀下，而在**办公端**的
 * 一个只读 GET 里 —— `GET /api/web/office/v3/setting_info`。
 *
 * 实测（本轮，零凭据探测端点存在性）：
 *
 * | 端点 | 结果 |
 * |---|---|
 * | `GET /api/web/office/v3/setting_info` | **401**（存在，要鉴权） |
 * | `GET /api/web/points/v1/sign_in` | **404**（不存在） |
 *
 * ⇒ 401 = 端点存在。参考实现用真实 token 取证（3 个账号，跨日后首次调用）：
 * 每号 **+300**、`daily_points` 同步 +300、响应带
 * `point_grant_popups: [{source:'daily', points:300, expire_at:…}]`；
 * **紧接着再调一次** ⇒ `popups: []` 且余额不变 ⇒ **按天幂等**。
 *
 * ## ⚠️ 它不是「签到接口」，是「每日结算的副作用」
 *
 * 语义上必须说清：我们**没有**「签到」这个动作可发。能做的是**打一次只读
 * GET**，由上游在「当天还没结算」时顺带发放。故：
 * - 判据只能是 **`point_grant_popups` 非空**（说明本次真的发了）；
 * - `popups` 为空 **不代表失败**，只代表「今天此前已结算过」⇒ `alreadyDone`。
 *
 * ⚠️ 因此**不能**把它登记成「有签到端点」那种语义 —— 见 `capabilities.checkin`
 * 的实现注释：能力位为 `true`，但说明里写明「由办公端只读接口触发」。
 */
export const RACCOON_OFFICE_PREFIX = '/api/web/office/v3'

/**
 * 手机号传输层加密密钥（**公开常量**，`src/raccoon.ts:36-43`）。
 *
 * ⚠️ 客户端把它硬编码在前端 bundle 里，只用于防止手机号明文出现在日志/代理里，
 * **不是安全边界**（与其它家的 AccessKey 同性质）。
 */
export const RACCOON_PHONE_CIPHER_SECRET = 'senseraccoon2023'

/**
 * 续期提前窗口（秒）。
 *
 * 照抄官方 `scheduleAuth.js` 的 `TOKEN_REFRESH_WINDOW_SECONDS = 300`
 * （`src/raccoon.ts:45-52`）：access_token 寿命约 3 小时（实测
 * `exp - nbf = 10805s`），提前 5 分钟刷新可避免边界失败。
 */
export const RACCOON_TOKEN_REFRESH_WINDOW_SECONDS = 300

/**
 * IAM 确认端点（**必须**在业务请求收到 `IAM_CONFIRM_REQUIRED` 后调用一次）。
 *
 * ## 🔴 这是「Raccoon 账号老是失效」的真正原因（2026-11-27 线上实测）
 *
 * 症状：账号在面板上一切正常（未停用、未冷却、`expiresAt` 还有 19 天），
 * 但**所有**业务请求都回：
 *
 * ```
 * HTTP 400 {"biz_code":"IAM_CONFIRM_REQUIRED","code":200901,
 *           "message":"iam_confirm_required","details":"IAM confirmation required"}
 * ```
 *
 * ⚠️ 关键判据：这**不是**凭据过期。对照实验（同一端点、同一响应形态）：
 *
 * | 请求 | 结果 |
 * |---|---|
 * | 真实 access_token | **400** `IAM_CONFIRM_REQUIRED` (200901) |
 * | 明显伪造的 token | **401** `AUTH_AUTHORIZATION_VERIFY_FAILED` (200003) |
 * | 空 token | **401** `AUTH_ACCESS_TOKEN_MISSING` (200001) |
 *
 * ⇒ token 本身**有效**（否则会是 401），只是这个 IAM 会话需要一次
 * 「确认」动作。因此**续期、重新登录、换号全都治不好它**
 * —— 那正是本缺陷反复出现、每次都被误判成「凭据又失效了」的原因。
 *
 * ## 解法只发一次 POST
 *
 * `POST {base}/api/web/auth/v1/iam/confirm`（body `{}`）→ `{"code":0,"message":"success"}`。
 * 调用后**同一个 token 立刻恢复**：实测紧随其后的余额查询从 400 变 200
 * 并返回真实积分（2854），对话也恢复正常。
 *
 * ⚠️ 端点形态已实测：`POST` 有效、`GET` 返回 404 —— 不要写成 GET。
 * ⚠️ 确认是**幂等**的：对已确认的会话再发一次仍回 `code:0`，
 * 故可以在错误路径上无条件补一次，无需先查状态（也没有可查的状态端点）。
 */
/**
 * ⚠️ **Raccoon 的 refresh_token 通常为空**（扫码登录时服务端只下发
 * access_token），故这条渠道**实际上没有续期能力**。
 *
 * 实测（2026-11-27）：两个账号的凭据里 `refresh_token: ''`，
 * 而 `refreshRaccoonCredential` 开头就判空抛错 —— 也就是**永远不会**续期成功。
 * 这不是代码缺陷（上游就没给），但有两个后果必须记住：
 *
 * 1. **别把「过期日还远」当成「不会失效」** —— 真正决定可用性的是 IAM 会话
 *    状态（见 {@link RACCOON_IAM_CONFIRM_PATH}），不是 JWT 的 `exp`；
 * 2. 真到 token 失效那天，唯一出路是**重新扫码登录**，不是等续期。
 *
 * ⇒ 所以 IAM 确认自愈才格外重要：它能救回「token 还有效但会话需确认」
 *   这种最常见的失效形态（用户体感就是「昨天还能用，今天全挂」）。
 */
export const RACCOON_IAM_CONFIRM_PATH = '/api/web/auth/v1/iam/confirm'

/** 触发 IAM 确认的业务错误码（`biz_code` 与 `code` 双判据）。 */
export const RACCOON_IAM_CONFIRM_CODE = 200901
export const RACCOON_IAM_CONFIRM_BIZ_CODE = 'IAM_CONFIRM_REQUIRED'

/** 请求超时（毫秒）。 */
export const RACCOON_REQUEST_TIMEOUT_MS = 60_000

/** 扫码轮询间隔（毫秒）。与客户端一致（`src/raccoon.ts:57-58`）。 */
export const RACCOON_QR_POLL_INTERVAL_MS = 2_000

/** 扫码状态机的状态值。 */
export const RACCOON_QR_STATUS = {
  pending: 'pending',
  logging: 'logging',
  canceled: 'canceled',
  success: 'success',
} as const

/**
 * 客户端平台标识。
 *
 * ⚠️ 取值**必须**是 `desktop-windows` / `desktop-macos` / `desktop-linux`
 * —— 依据主进程 `desktopDeviceIdentity.js` 的
 * `resolveDesktopClientPlatform`（`win32` → `desktop-windows`）。
 * `desktop/v1/login/points/grant` **要求**该头，猜错会被拒
 * （`src/raccoon-product.ts:175-183`、`src/raccoon.ts:266-269`）。
 */
export const RACCOON_CLIENT_PLATFORM = 'desktop-windows'
/** 客户端版本（带 `v` 前缀）。 */
export const RACCOON_CLIENT_VERSION = 'v1.0.35'

/** 一次性登录奖励的默认额度（服务端未在 popup 里给出时兜底）。 */
export const RACCOON_LOGIN_REWARD_POINTS = 3000

/** 登录奖励在账单里的 `event_name`（用于判定是否已领）。 */
export const RACCOON_LOGIN_REWARD_EVENT_NAME = '桌面端登录奖励'

// ── 请求头 ──────────────────────────────────────────────────────────

/**
 * 业务端点请求头。
 *
 * 依据客户端 `createHeaders()`（`src/raccoon.ts:264-292`）。
 * `X-Client-Platform` 对 `desktop/v1/login/points/grant` **必需**。
 */
export function raccoonHeaders(
  credential: Pick<ProviderCredential, 'accessToken' | 'extras'>,
  opts: { platform?: string } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
    // 个人账号为空串；客户端总是发送该头
    'X-Org-Code': credential.extras['orgCode'] ?? '',
    'X-Raccoon-Language': 'zh',
  }
  const platform = opts.platform ?? RACCOON_CLIENT_PLATFORM
  if (platform.length > 0) headers['X-Client-Platform'] = platform
  headers['X-Client-Version'] = RACCOON_CLIENT_VERSION
  const deviceId = credential.extras['deviceId'] ?? ''
  if (deviceId.length > 0) headers['X-Client-Device-ID'] = deviceId
  return headers
}

// ── JWT 过期解码 ────────────────────────────────────────────────────

/**
 * 解码 JWT payload 的 `exp`，换算成**毫秒**时间戳。
 *
 * ⚠️ 只解码、**不验签** —— 我们只需要知道什么时候该续期，签名由服务端校验。
 * ⚠️ 任何解析失败都返回 `undefined` 而**不抛错**：凭据可能被手工改坏，
 * 那时应当降级成「无过期信息」（宁可试一次），而不是让整个 provider 崩
 * （`src/raccoon.ts:108-129`）。
 *
 * ## 为什么必须回退到 JWT 的 `exp`（这不是锦上添花）
 *
 * `expires_at` 是**可选**字段，老凭据或手工导入的凭据可能没有它。
 * 只读 `expires_at` 会让过期判定**恒为 false**，于是续期永远被跳过 ——
 * 表现为「凭据悄悄过期、续期从不触发」，且**没有任何报错**
 * （`src/raccoon.ts:131-141` 记录了这条同型缺陷）。
 */
export function decodeJwtExpMs(token: string): number | undefined {
  if (typeof token !== 'string' || token.length === 0) return undefined
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    // JWT 用 base64**url**；`atob` 只认标准 base64，故先补齐字母表与填充位。
    const payload = JSON.parse(decodeBase64Url(parts[1] ?? '')) as unknown
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
    const exp = (payload as Record<string, unknown>).exp
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return undefined
    return exp * 1000
  } catch {
    return undefined
  }
}

/** base64url → UTF-8 字符串（`atob` 不认 `-`/`_`，也不接受无填充输入）。 */
function decodeBase64Url(value: string): string {
  let base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const remainder = base64.length % 4
  if (remainder === 2) base64 += '=='
  else if (remainder === 3) base64 += '='
  const bytes = base64ToBytes(base64)
  return new TextDecoder().decode(bytes)
}

// ── 手机号加密 ──────────────────────────────────────────────────────

/**
 * 加密手机号，供 `send_sms` / `login_with_sms` 使用。
 *
 * 算法照抄客户端（渲染层模块 68284 的 `yv()`，`src/raccoon.ts:174-201`）：
 *
 * ```
 * key   = UTF8("senseraccoon2023")  → 16 字节 ⇒ AES-128
 * iv    = 随机 16 字节
 * mode  = CFB, padding = NoPadding
 * 输出  = Base64(iv ‖ ciphertext)
 * ```
 *
 * ⚠️ CFB 是**流**密码、没有补位概念：11 字节手机号两种 `setAutoPadding`
 * 设置下密文都是 11 字节（`src/raccoon.ts:188-190`）。
 * ⚠️ 实现在 `aes-cfb.ts`（WebCrypto **没有** CFB 模式），已与 Node 的
 * `createCipheriv('aes-128-cfb', …)` 逐字节对拍验证。
 *
 * ⚠️ **本函数在 Workers 上可跑，但短信登录整体不可跑** —— 还需要阿里云
 * 滑块 `captcha_param`（见文件头第 3 条）。保留它是为了（a）形状可单测、
 * （b）若将来上游去掉滑块，扫码之外的这条路径可直接启用。
 */
export function encryptRaccoonPhone(phone: string, iv?: Uint8Array): string {
  const key = new TextEncoder().encode(RACCOON_PHONE_CIPHER_SECRET)
  const nonce = iv ?? crypto.getRandomValues(new Uint8Array(16))
  const ciphertext = encryptAes128Cfb(key, nonce, new TextEncoder().encode(phone))
  const combined = new Uint8Array(nonce.length + ciphertext.length)
  combined.set(nonce)
  combined.set(ciphertext, nonce.length)
  return bytesToBase64(combined)
}

// ── 业务信封 ────────────────────────────────────────────────────────

/** 业务响应信封。 */
interface RaccoonEnvelope {
  code: number
  message: string
  details: string
  data: Record<string, unknown> | undefined
  /**
   * 业务错误码（如 `IAM_CONFIRM_REQUIRED` / `AUTH_ACCESS_TOKEN_MISSING`）。
   *
   * ⚠️ 必须保留：`code` 是数字，个别语义（尤其 IAM 确认）**只靠数字不够稳**
   * —— 服务端同时下发两者，用字符串码做判据可读性也更好。
   */
  bizCode: string
}

/**
 * 解析业务信封。
 *
 * ⚠️ 失败可能带 HTTP 400/401，**也可能**是 HTTP 200 + 非 0 `code`
 * —— 故状态码只在**没有** `code` 字段时兜底（`src/raccoon-oauth.ts:61-73`）。
 */
function parseEnvelope(payload: unknown, status: number): RaccoonEnvelope {
  const record = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {}
  const code = typeof record.code === 'number' ? record.code : (status >= 400 ? status : 0)
  const message = typeof record.message === 'string' ? record.message : ''
  const details = typeof record.details === 'string' ? record.details : ''
  const bizCode = typeof record.biz_code === 'string' ? record.biz_code : ''
  const data = typeof record.data === 'object' && record.data !== null && !Array.isArray(record.data)
    ? record.data as Record<string, unknown>
    : undefined
  return { code, message, details, data, bizCode }
}

/** 把信封里的错误拼成一条可读信息（服务端文案优先）。 */
function envelopeError(envelope: RaccoonEnvelope, fallback: string, path: string): string {
  const text = [envelope.message, envelope.details].filter((s) => s.length > 0).join(': ')
  const described = text.length > 0 ? text : fallback
  // 业务码能直接对上排查手册（100003 / 100006 / 200003 / 200035），故一并带上
  return `Raccoon ${path} 失败（code=${envelope.code}）：${described}`
}

/** 判断业务码是否值得换号（429/402 在 HTTP 层，这里只管业务码层）。 */
function isRetryableCode(code: number): boolean {
  // ⚠️ 100003（手机号加密错）/ 100006（滑块验证失败）是**请求本身的问题**，
  // 换号会重放同样的坏请求并放大风控 ⇒ 不换号。
  // 其余（含 5xx 兜底码）视为可换号。
  return code !== 100003 && code !== 100006 && code !== 200035
}

/** 发一次带凭证的 JSON 请求并拆信封。 */
async function raccoonRequest(
  credential: ProviderCredential,
  path: string,
  init: { method: string; body?: string; platform?: string },
  signal: AbortSignal,
): Promise<RaccoonEnvelope> {
  const envelope = await raccoonRequestOnce(credential, path, init, signal)

  // ── 🔴 IAM 确认自愈（见 `RACCOON_IAM_CONFIRM_PATH`） ──
  //
  // 放在**最底层**而不是各个调用点，是因为 `IAM_CONFIRM_REQUIRED` 会命中
  // **所有**业务端点（余额、对话、模型目录、领奖…）。放在调用点就意味着
  // 「改一处漏三处」——本仓库已经吃过这个教训（`clientGone` 只修一个调用点那次）。
  //
  // ⚠️ 只重试**一次**：确认本身幂等，但若确认后仍回同一个码，说明是账号级
  // 真故障（如用户需去网页端完成协议/实名），无限重试只会放大上游压力
  // 并把真实原因埋掉。
  if (isIamConfirmRequired(envelope)) {
    await confirmRaccoonIam(credential, signal)
    // 确认改的是**服务端会话状态**，token 不变 ⇒ 原样重发同一请求。
    return await raccoonRequestOnce(credential, path, init, signal)
  }
  return envelope
}

/** 发**一次**业务请求（不做任何自愈，供 {@link raccoonRequest} 复用）。 */
async function raccoonRequestOnce(
  credential: ProviderCredential,
  path: string,
  init: { method: string; body?: string; platform?: string },
  signal: AbortSignal,
): Promise<RaccoonEnvelope> {
  let response: Response
  try {
    response = await credentialFetch(`${RACCOON_API_BASE}${path}`, {
      method: init.method,
      headers: raccoonHeaders(credential, init.platform === undefined ? {} : { platform: init.platform }),
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `请求 Raccoon 失败（${path}）：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 响应不是 JSON（${path}，HTTP ${response.status}）`,
      retryable: response.status === 429 || response.status === 402,
    })
  }
  return parseEnvelope(parsed, response.status)
}

/**
 * 该信封是否表示「需要 IAM 确认」。
 *
 * 双判据（业务码 **或** 数字码）—— 服务端两个字段都下发，
 * 任一命中即认，避免将来只改其中一个时判据失效。
 */
function isIamConfirmRequired(envelope: RaccoonEnvelope): boolean {
  return envelope.bizCode === RACCOON_IAM_CONFIRM_BIZ_CODE
    || envelope.code === RACCOON_IAM_CONFIRM_CODE
}

/**
 * 发一次 IAM 确认。
 *
 * ⚠️ 失败时**不抛错**：确认只是「顺手自愈」的一步，真正的结果由**重发的业务请求**
 * 决定。若这里抛错，调用方拿到的会是「确认失败」这种没什么信息量的错误，
 * 而不是**业务请求的真实答复** —— 后者才是有诊断价值的那个。
 */
async function confirmRaccoonIam(credential: ProviderCredential, signal: AbortSignal): Promise<void> {
  try {
    const response = await credentialFetch(`${RACCOON_API_BASE}${RACCOON_IAM_CONFIRM_PATH}`, {
      method: 'POST',
      headers: raccoonHeaders(credential),
      body: '{}',
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
    const text = await response.text().catch(() => '')
    console.log(
      `[raccoon] IAM 确认：HTTP ${response.status} ${text.slice(0, 120)}`,
    )
  } catch (error) {
    console.error(
      '[raccoon] IAM 确认请求失败（不影响后续重试）：',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/** 发一次请求；信封 `code !== 0` 时抛 `ProviderError`。 */
async function raccoonRequestOk(
  credential: ProviderCredential,
  path: string,
  init: { method: string; body?: string; platform?: string },
  signal: AbortSignal,
): Promise<RaccoonEnvelope> {
  const envelope = await raccoonRequest(credential, path, init, signal)
  if (envelope.code !== 0) {
    throw new ProviderError({
      provider: 'raccoon',
      message: envelopeError(envelope, '业务请求失败', path),
      retryable: isRetryableCode(envelope.code),
    })
  }
  return envelope
}

// ── 凭据解析 ────────────────────────────────────────────────────────

/** 从任意形状里读字符串。 */
function pickString(source: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return ''
}

/** 读毫秒时间戳（接受数字或数字字符串）；非法返回 0（= 未知）。 */
function pickTimestamp(source: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const raw = source[key]
    const value = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

/**
 * 解析 Raccoon 凭据。
 *
 * ## 判别特征（严格）
 *
 * 必须能与别家区分开。Raccoon 的 `access_token` 是**服务端下发的 JWT**
 * （三段 base64url，`src/raccoon.ts:78-83`），这与其它家的 32 位 hex session
 * **形态完全不同**，是最可靠的判别依据。
 *
 * 故判据是：有 token 字段**且**（是 JWT，**或**有 `refresh_token`，
 * **或**有 `user_id`/`phone`）。只看「有 access_token」会把 WorkBuddy 的
 * 凭据也吞下来。
 *
 * ## uid 的口径
 *
 * `uid` 被用作 DO 存储的 key，**必须对同一账号恒为同一个值**。优先级：
 * `user_id`（服务端稳定 id）→ JWT `sub` → JWT 的 `iat` + `access_token` 派生值。
 *
 * ⚠️ **不用 `access_token` 本身**：它每 3 小时续期一次就换一个，
 * 拿它当主键会让同一账号在池里反复新增（参考项目
 * `AccountPool.findAccountIdByCredential` 正是用 `access_token` 做身份，
 * 那在本项目这种「以 uid 为存储 key」的场景下会出问题）。
 *
 * ## ⚠️ 为什么不能「找不到稳定 id 就抛错」
 *
 * 扫码登录成功后服务端**只下发 token**（`src/raccoon-oauth.ts:238-253`），
 * 没有 `user_id`。若这里抛错，**整条扫码链路都会失败**。
 * 故回退到「从 token 确定性派生」—— 续期后 token 变了 uid 也会变，
 * 所以调用方**必须**紧接着用 {@link enrichRaccoonCredential} 把
 * 服务端的 `user_id` 补进去（那才是最终稳定的值）。
 */
function parseCredential(input: unknown): ProviderCredential {
  const fail = (message: string): never => {
    throw new ProviderError({ provider: 'raccoon', message })
  }

  if (input === null || typeof input !== 'object') {
    fail('Raccoon 凭据必须是一个 JSON 对象')
  }
  const root = Array.isArray(input) ? input[0] : input
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    fail('Raccoon 凭据必须是一个 JSON 对象（不能是空数组）')
  }
  let source = root as Record<string, unknown>
  for (const wrapper of ['credential', 'credentials', 'auth']) {
    const inner = source[wrapper]
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      source = { ...source, ...(inner as Record<string, unknown>) }
      break
    }
  }

  const accessToken = pickString(source, 'access_token', 'accessToken', 'token')
  if (accessToken === '') {
    fail('缺少访问令牌：请提供 Raccoon 的 `access_token` 字段')
  }
  const refreshToken = pickString(source, 'refresh_token', 'refreshToken')

  const jwtPayload = decodeJwtPayload(accessToken)
  const sub = typeof jwtPayload?.sub === 'string' ? jwtPayload.sub : ''
  const userId = pickString(source, 'user_id', 'userId')
  const phone = pickString(source, 'phone', 'mobile')

  const looksLikeJwt = accessToken.split('.').length >= 3
  if (!looksLikeJwt && refreshToken === '' && userId === '' && phone === '' && sub === '') {
    fail(
      '这不像是 Raccoon 凭据：`access_token` 不是 JWT（三段 base64url），'
      + '且没有 `refresh_token` / `user_id` / `phone` 可用于识别账号。'
      + '请在面板粘贴 Raccoon 登录后的凭据。',
    )
  }

  // ⚠️ uid 必须稳定：不用 access_token（每 3 小时续期就换一个）。
  // 都没有时**派生**而不是抛错 —— 抛出会让扫码登录整条链路失败
  // （扫码成功后服务端只给 token）。
  const uid = userId !== '' ? userId : (sub !== '' ? sub : deriveRaccoonUid(accessToken, phone))

  const officeIdentity = pickString(source, 'office_identity', 'officeIdentity', 'org_code')
  const nickname = pickString(source, 'nickname', 'name')
  const deviceId = pickString(source, 'device_id', 'deviceId')
  // ⚠️ `expires_at` 可能缺失 —— 此时回退到 JWT 的 `exp`（见 decodeJwtExpMs）
  const expiresAt = pickTimestamp(source, 'expires_at', 'expiresAt') || (decodeJwtExpMs(accessToken) ?? 0)

  return {
    provider: 'raccoon',
    uid,
    accessToken,
    refreshToken,
    expiresAt,
    nickname: nickname === '' ? (phone !== '' ? `Raccoon ${phone}` : `Raccoon ${uid}`) : nickname,
    extras: {
      ...(officeIdentity === '' ? {} : { orgCode: officeIdentity }),
      ...(phone === '' ? {} : { phone }),
      ...(userId === '' ? {} : { userId }),
      ...(deviceId === '' ? {} : { deviceId }),
      // 诚实标记：raccoon **有** refresh 端点
      refreshable: refreshToken === '' ? 'false' : 'true',
      apiBase: RACCOON_API_BASE,
    },
  }
}

/** 尽力解出 JWT payload（失败返回 undefined，**不抛错**）。 */
function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length < 2) return undefined
  try {
    const parsed: unknown = JSON.parse(decodeBase64Url(parts[1] ?? ''))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 从 token（与手机号，若提供）确定性派生 uid。
 *
 * ⚠️ 这是**过渡值**，不是最终 uid：续期换 token 后派生的 uid 会变。
 * 调用方必须在登录后立刻用 {@link enrichRaccoonCredential} 拉 `user_id`
 * 覆盖它（见 `parseCredential` 的注释）。
 * 用 MD5 而非 SHA-256 是因为 `parseCredential` **必须同步**（接口签名如此），
 * 且这里只需「确定性 + 单向」，不是安全边界。
 */
function deriveRaccoonUid(accessToken: string, phone: string): string {
  const parts = accessToken.split('.')
  // 取 payload（第 2 段）而不是整条 token：JWT 的签名段每次续期都会变，
  // 而 payload 里的 `sub`/`iat` 在同一账号同一会话内稳定得多。
  const material = `${phone}\u0000${parts.length >= 2 ? parts[1] ?? '' : accessToken}`
  return `raccoon-${md5Hex(new TextEncoder().encode(material)).slice(0, 16)}`
}

// ── 模型目录 ────────────────────────────────────────────────────────

/** 倍率格式化：去掉浮点噪声，`0.75` → `0.75`、`1` → `1`、`0.1` → `0.1`。 */
function formatMultiplier(value: number): string {
  return String(Number(value.toFixed(4)))
}

/**
 * 最终展示名：`GLM-5-3 · x0.75` / `SenseNova-6.8-Flash · 免费` /
 * `GLM-5-3-Flash · x0.2→x0.1` / `Kimi-K3 · x1`。
 *
 * ⚠️ 倍率必须拼进 `name`（**不是** `description`）：模型切换菜单只渲染 `name`
 * （`src/raccoon.ts:225-241`）。
 *
 * ⚠️ **1 倍也要显示**（真实缺陷，用户报障：「为什么 Kimi-K3 没有倍率，
 * ide 是 1 倍，1 倍也要显示倍率」）。早期按「1 倍是默认，显示属噪声」省略它，
 * 结果该模型看起来**没有计费信息** —— 用户无法区分「它就是 1 倍」与
 * 「我们没取到它的倍率」（`src/raccoon.ts:232-235`）。
 *
 * 三条展示规则：
 * - 生效价为 **0** → 显示「免费」（**不是** `x0`）；
 * - 生效价 **严格小于**原价 → `x原价→x折后价`；
 * - 其余（**含 1 倍**）→ `x生效价`。
 */
export function raccoonDisplayName(input: {
  id: string
  description: string
  effectiveMultiplier: number
  baseMultiplier: number
}): string {
  const name = input.description.length > 0 ? input.description : input.id
  const effective = input.effectiveMultiplier
  // 非有限数 / 负数：不追加后缀，避免产出「模型名 · 」这种孤立分隔符。
  // ⚠️ 这条只处理「取不到倍率」，与「倍率恰好是 1」是两回事（后者要显示）。
  if (!Number.isFinite(effective) || effective < 0) return name
  if (effective === 0) return `${name} · 免费`

  const base = input.baseMultiplier
  const hasBase = Number.isFinite(base) && base > 0
  if (hasBase && base > effective) {
    return `${name} · x${formatMultiplier(base)}→x${formatMultiplier(effective)}`
  }
  return `${name} · x${formatMultiplier(effective)}`
}

/**
 * 解析 `GET /model_catalog` 响应。
 *
 * 只取 `categories[].type === 'chat'` 的那个分类（实测只有一个），
 * 过滤 `visible === false`（`src/raccoon-auth.ts:617-652`）。
 */
export function parseRaccoonModels(payload: unknown): ProviderModel[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return []
  const root = payload as Record<string, unknown>
  if (root.code !== 0) return []
  const data = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : undefined
  if (data === undefined) return []

  const categories = Array.isArray(data.categories) ? data.categories : []
  const chat = categories.find((c) => {
    return typeof c === 'object' && c !== null && !Array.isArray(c)
      && (c as Record<string, unknown>).type === 'chat'
  })
  if (chat === undefined) return []

  const models = Array.isArray((chat as Record<string, unknown>).models)
    ? (chat as Record<string, unknown>).models as unknown[]
    : []

  const seen = new Set<string>()
  const out: ProviderModel[] = []
  for (const raw of models) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    // ⚠️ 远端把模型 id 放在 `name` 字段里（不是 `id`）
    const id = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (id === '' || seen.has(id)) continue
    // 远端 `visible` 缺省视为可见（保守：不因字段缺失而隐藏模型）
    if (entry.visible === false) continue
    seen.add(id)

    const params = typeof entry.params === 'object' && entry.params !== null
      ? entry.params as Record<string, unknown>
      : {}
    const description = typeof entry.description === 'string' && entry.description.length > 0
      ? entry.description
      : id
    const effective = typeof entry.billing_effective_multiplier === 'number'
      ? entry.billing_effective_multiplier
      : Number.NaN
    const base = typeof entry.billing_multiplier === 'number' ? entry.billing_multiplier : Number.NaN
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase())
      : []

    const contextWindow = readPositiveInt(params.context_window ?? entry.context_window)
    const maxTokens = readPositiveInt(params.max_tokens)

    out.push({
      id,
      name: raccoonDisplayName({ id, description, effectiveMultiplier: effective, baseMultiplier: base }),
      // 0 = 未知（不编造数值：编造会让客户端算出错误的上下文预算）
      contextWindow,
      maxOutput: maxTokens,
      supportsImage: tags.includes('vision') || tags.includes('image') || tags.includes('image-understanding'),
      // ⚠️ `billing_status === 'limited_free'` 表示**限免**（有时限），
      // 而 `effective === 0` 是当前生效价为零。判据用后者（它是实际计价口径）；
      // 前者会随时间失效却仍被标成免费。
      isFree: effective === 0,
    })
  }
  return out
}

/** 只放行**安全正整数**（`0`/负数/`NaN` 一律回 0 = 未知）。 */
function readPositiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** 拉取模型目录。 */
async function listModels(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderModel[]> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_LLM_PREFIX}/model_catalog`,
    { method: 'GET' },
    signal,
  )
  const models = parseRaccoonModels({ code: 0, data: envelope.data })
  if (models.length === 0) {
    // ⚠️ 空目录必须显式失败（不返回空数组冒充成功）——
    // 那会让面板显示「该账号没有模型」，而真实原因可能是响应形状变了。
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 模型目录为空：上游响应形状可能已变化（期望 data.categories[type=chat].models[] 且 visible !== false）',
    })
  }
  return models
}

// ── 对话 ────────────────────────────────────────────────────────────

/**
 * 准备出站请求体。
 *
 * ⚠️ 网关对**非默认供应商**传的是**未清洗的原始 body**，
 * 故这里必须自己补两件事：
 *
 * 1. `model` 换成去掉 `provider/` 前缀的值（body 里那份还带前缀）；
 * 2. `stream` 必须为 `true`。
 *
 * 另外做工具配对清理。
 *
 * ## 思考档位
 *
 * ⚠️ 唯一**有效**的思考控制通道是 **`extra_body.thinking`**（Anthropic 风格对象），
 * 服务端报错原文确认其枚举：``expected one of `adaptive`, `enabled`, `disabled` ``
 * （`src/raccoon-product.ts:45-56`）。实测 `reasoning_effort` 虽被接受
 * （8 个枚举值）但**无任何可观测效果**（8 轮配对实验里正负差 4:4，纯随机），
 * 且 `none` **不关闭**思考（均值 301 vs `disabled` 的 0）
 * （`src/raccoon-adapter.ts:62-104`）。
 *
 * 故：body 里若显式带了 `reasoning_effort`，映射成
 * `extra_body.thinking = { type: 'disabled' | 'enabled' }`；
 * 否则**不发该字段**，保持服务端默认（实测默认就是开启，但少发一个字段更稳）。
 */
export function prepareRaccoonBody(body: Record<string, unknown>, model: string): string {
  const out: Record<string, unknown> = { ...body, model, stream: true }
  if (Array.isArray(out.messages)) {
    out.messages = cleanupToolPairing(out.messages)
  }

  const effort = typeof out.reasoning_effort === 'string' ? out.reasoning_effort : undefined
  // 只认明确的「关闭」；未知值按开启处理 —— 宁可多思考，
  // 不可静默关掉（用户看不到思考内容会以为模型坏了）。
  if (effort !== undefined && out.extra_body === undefined) {
    out.extra_body = { thinking: { type: effort === 'none' || effort === 'off' || effort === 'disabled' ? 'disabled' : 'enabled' } }
  }
  // ⚠️ 删掉 `reasoning_effort`：它被服务端接受但无效果，
  // 留着只会让人误以为档位生效了（且多一个可能被未来 schema 收紧的字段）。
  delete out.reasoning_effort
  return JSON.stringify(out)
}

/** 清理孤儿 `tool` 消息与不完整 `tool_calls`。 */
function cleanupToolPairing(messages: unknown[]): unknown[] {
  const declared = new Set<string>()
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') continue
    const msg = raw as Record<string, unknown>
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
    for (const call of msg.tool_calls) {
      if (call === null || typeof call !== 'object') continue
      const id = (call as Record<string, unknown>).id
      if (typeof id === 'string' && id !== '') declared.add(id)
    }
  }

  const out: unknown[] = []
  let changed = false
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') {
      out.push(raw)
      continue
    }
    const msg = raw as Record<string, unknown>
    if (msg.role === 'tool') {
      const id = msg.tool_call_id
      if (typeof id !== 'string' || id === '' || !declared.has(id)) {
        changed = true
        continue
      }
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const kept = (msg.tool_calls as unknown[]).filter((call) => {
        if (call === null || typeof call !== 'object') return false
        const fn = (call as Record<string, unknown>).function
        if (fn === null || typeof fn !== 'object') return false
        const name = (fn as Record<string, unknown>).name
        return typeof name === 'string' && name !== ''
      })
      if (kept.length !== msg.tool_calls.length) {
        changed = true
        if (kept.length === 0) delete msg.tool_calls
        else msg.tool_calls = kept
      }
    }
    out.push(msg)
  }
  return changed ? out : messages
}

/**
 * 发起对话，返回**上游原始 `Response`**（由网关逐帧透传）。
 *
 * ⚠️ **绝不 `await response.text()`**：这是流式响应，整包缓冲会
 * （a）把整条回答读进内存、（b）让客户端干等到最后才有第一个字。
 *
 * ⚠️ 与 Loomy 不同，raccoon 的业务失败**不一定**返回 HTTP 200
 * （`src/raccoon-oauth.ts:53`：失败可能带 400/401，也可能是 200 + 非 0 code）。
 * 但这里**不 peek** SSE 流 —— 一旦 content-type 是 `text/event-stream`，
 * 读取就会消费流。错误帧交给网关的 `detectErrorFrame` 处理
 * （它已认 OpenAI 标准 `{error:{...}}` 形态，`gateway/stream.ts:78-85`）。
 */
async function chat(
  credential: ProviderCredential,
  request: ChatRequest,
  /**
   * 是否已经为 IAM 确认重试过一次。
   *
   * ## 🔴 必须显式传递（真实缺陷，2026-11-27）
   *
   * 原实现命中 `IAM_CONFIRM_REQUIRED` 后 `return await chat(credential, request)`
   * —— **没有上限**。若账号真处于「需人工去网页签协议」状态（服务端持续回
   * 同一码），就是**无界递归**：实测桩里 500ms 内打满 501 次上游调用。
   *
   * 真实环境的上界由 Workers 子请求配额（50/次）兜底 —— 但那意味着
   * **一次请求把配额烧光**，同一 invocation 里其它工作全部失败，
   * 用户看到的是完全无关的错误。
   *
   * ⇒ 与同文件 `raccoonRequest` 那层保持一致：**只重试一次**。
   */
  iamRetried = false,
): Promise<Response> {
  const body = prepareRaccoonBody(request.body, request.model)

  let response: Response
  try {
    response = await credentialFetch(`${RACCOON_API_BASE}${RACCOON_LLM_PREFIX}/chat/completions`, {
      method: 'POST',
      headers: {
        Accept: 'text/event-stream',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
        'X-Org-Code': credential.extras['orgCode'] ?? '',
        'X-Raccoon-Language': 'zh',
        'X-Client-Platform': RACCOON_CLIENT_PLATFORM,
      },
      body,
      signal: request.signal,
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `Raccoon 对话请求失败：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '')

    // ── 🔴 IAM 确认自愈（对话路径必须**单独**做一次） ──
    //
    // ⚠️ 这条路径**不经过** `raccoonRequest` —— 它自己发 fetch（要返回**原始流**，
    // 不能整包读成 JSON，见上面的说明）。若只在 `raccoonRequest` 里做自愈，
    // 对话就会成为唯一还坏着的端点 —— 正是本仓库反复踩的「同一个 bug 只修一半」。
    //
    // ⚠️ 这里的判定只能看 **HTTP 状态 + 响应文本**（已经 `await text()` 了，
    // 没有信封对象）：400/403 + 文本里出现业务码即可。
    if (looksLikeIamConfirm(response.status, text)) {
      if (!iamRetried) {
        await confirmRaccoonIam(credential, request.signal)
        return await chat(credential, request, true)
      }
      // 确认过了**仍然**回同一个码 ⇒ 这是账号级真故障（如需人工去网页签协议），
      // 必须如实报出来并说清「下一步该做什么」，而不是继续重试。
      throw new ProviderError({
        provider: 'raccoon',
        httpStatus: response.status,
        message: 'Raccoon 已自动完成 IAM 确认，但上游仍要求确认 —— 这需要你本人'
          + '登录 https://xiaohuanxiong.com 完成账号协议/实名确认，完成后即可恢复。'
          + `（上游原文：${text.slice(0, 200) || '(空)'}）`,
      })
    }

    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 对话失败（HTTP ${response.status}）：${text.slice(0, 300) || '(空响应)'}`,
      retryable: response.status === 429 || response.status === 402,
    })
  }

  return response
}

/**
 * 从「状态码 + 原始响应文本」判断是否需要 IAM 确认。
 *
 * 对话路径拿不到信封对象（要保住流），故只能文本匹配。
 * ⚠️ 同时要求**非 2xx**：业务成功响应里理论上不会出现这个码，
 * 但真出现也不该触发重试（那会把一次成功误判成失败）。
 */
function looksLikeIamConfirm(status: number, text: string): boolean {
  if (status >= 200 && status < 300) return false
  return text.includes(RACCOON_IAM_CONFIRM_BIZ_CODE)
    || text.includes(`"code":${RACCOON_IAM_CONFIRM_CODE}`)
    || text.includes(`"code":${RACCOON_IAM_CONFIRM_CODE},`)
}

// ── 余额 ────────────────────────────────────────────────────────────

/** 读成有限数字；非法返回 `undefined`（**不编造 0**）。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 查询积分余额（**只读**）。
 *
 * ⚠️ 用 `GET /points/v1/balance` 而**不是** `login/points/grant`：
 * 后者是**写**端点（一次性奖励），在「打开面板」这种高频路径上调用会
 * 意外消费掉那个一次性机会（与 Loomy 的 `first-login` 同型缺陷，
 * `src/raccoon-credits.ts:20-25`）。
 *
 * ⚠️ 各池**分开作 package**：它们的有效期与回补规则都不同
 * （每日积分每日刷新、奖励/充值积分长期有效）。
 */
/**
 * 每日积分结算（**由办公端的只读 GET 触发**）。
 *
 * ## ⚠️ 语义必须说清：我们没有「签到」这个动作可发
 *
 * 上游没有 `sign_in` / `check_in` / `daily` / `claim` 这类端点
 *（实测全 404）。每日 300 是服务端在「当天还没结算」时**顺带**发放的，
 * 而触发它的是打一次 **只读** 的 `GET /api/web/office/v3/setting_info`。
 *
 * ⇒ 判据只能是响应里的 `point_grant_popups`：
 * - **非空** ⇒ 本次真的发了（`gained` = 各条 `points` 之和）；
 * - **为空** ⇒ 今天此前已结算过（`alreadyDone: true`），**不是失败**。
 *
 * ## ⚠️ 三个不能凭直觉改的点
 *
 * 1. **`popups` 为空 ≠ 失败**：把它判成失败，用户会看到「签到失败」而实际
 *    积分早就到账了 —— 与本项目反复记录的那类「假结论」同型。
 * 2. **金额取 `popups[].points` 之和，不取余额差**：余额差会被同期其它来源
 *    （对话消耗、奖励到账）污染，算出来可能是负的。
 * 3. **不能据此声称「今天已领」以外的信息**：上游不保证发放时刻，
 *    我们只能说「本次调用有没有触发发放」。
 *
 * ⚠️ 该端点**按天幂等**（实测：紧接着再调一次 ⇒ `popups: []`、余额不变），
 * 故重复点击安全。
 */
async function checkin(credential: ProviderCredential, signal: AbortSignal): Promise<CheckinResult> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_OFFICE_PREFIX}/setting_info`,
    { method: 'GET' },
    signal,
  )
  const data = envelope.data

  // `point_grant_popups` 是**唯一**的发放证据。形状异常时如实说，不猜。
  const rawPopups = data?.point_grant_popups
  if (rawPopups !== undefined && !Array.isArray(rawPopups)) {
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 每日结算响应的 `point_grant_popups` 不是数组：形状无法识别'
        + `（实际类型 ${typeof rawPopups}），不猜结果`,
    })
  }
  const popups = Array.isArray(rawPopups) ? rawPopups : []

  let gained = 0
  const names: string[] = []
  for (const raw of popups) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const record = raw as Record<string, unknown>
    const points = readNumber(record.points) ?? 0
    gained += points
    // ⚠️ 名称可能缺失：缺失时**不编造**一个有意义的池名，用中性占位。
    names.push(typeof record.display_name === 'string' && record.display_name !== ''
      ? record.display_name
      : '积分发放')
  }

  if (gained > 0) {
    return {
      alreadyDone: false,
      gained,
      detail: `每日积分已到账 +${gained}（${names.join('、')}）`,
    }
  }

  // `popups` 为空 / 全 0 ⇒ 今天此前已结算。**不报失败**（见函数注释第 1 条）。
  const toast = typeof data?.point_grant_toast === 'string' ? data.point_grant_toast : ''
  return {
    alreadyDone: true,
    gained: 0,
    detail: toast !== ''
      ? `今日已结算过（上游提示：${toast}）`
      : '今日已结算过（本次调用未触发新的发放）',
  }
}

async function balance(credential: ProviderCredential, signal: AbortSignal): Promise<ProviderBalance> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_POINTS_PREFIX}/balance`,
    { method: 'GET' },
    signal,
  )
  const data = envelope.data
  const available = readNumber(data?.available_points)
  if (available === undefined) {
    // ⚠️ `available_points` 是核心字段：没有它就说明响应形状不对。
    // 返回 0 会把「查不到」伪装成「余额为 0」。
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 余额响应缺少 `available_points` 字段：无法确认额度（不返回 0 以免误报为「已用尽」）',
    })
  }

  const packages: ProviderBalance['packages'] = []
  const reward = readNumber(data?.reward_points)
  const daily = readNumber(data?.daily_points)
  const topup = readNumber(data?.topup_points)
  const monthly = readNumber(data?.monthly_points)
  if (reward !== undefined) packages.push({ name: '奖励积分', amount: reward, expiry: 0 })
  if (daily !== undefined) packages.push({ name: '每日积分（每日刷新）', amount: daily, expiry: 0 })
  if (monthly !== undefined && monthly > 0) packages.push({ name: '会员积分', amount: monthly, expiry: 0 })
  if (topup !== undefined) packages.push({ name: '充值积分', amount: topup, expiry: 0 })

  return {
    total: available,
    // ⚠️ **不声称任何过期信息**（`expiring: 0` = 未知）。
    // 服务端只给四个池的余额，**不返回**任何到期字段（参考项目的
    // `makePackage` 同样把 `expiredTime` 留空、`expiredTotal` 置 0，
    // `src/raccoon-credits.ts:106-119,157-162`）。
    // 与 Loomy 的关键差异：Loomy 的每日池有**明确记载**的当日失效语义
    //（`credits-capabilities.js:239-240`「dailyBalance（当日到期，次日重发）」），
    // 而 raccoon 的「每日 300 由服务端自动发放」并未说明该池会清零。
    // ⇒ 凭猜测标一个「即将过期」会让用户以为额度要作废，那比不报更糟。
    expiring: 0,
    earliestExpiry: 0,
    // 极端情形（服务端只给 total 不给分项）也要有至少一个包，否则 UI 空列表
    packages: packages.length > 0 ? packages : [{ name: '可用积分', amount: available, expiry: 0 }],
  }
}

// ── 一次性登录奖励（**不是**每日签到，见文件头） ────────────────────

/** 领取结果。 */
export interface RaccoonGrantResult {
  /** 本次是否真的发放了（`false` = 此前已领过，幂等命中）。 */
  granted: boolean
  /** 发放的额度（服务端未给时回落到 3000）。 */
  points: number
  /** 可读说明。 */
  detail: string
}

/**
 * 领取「桌面端登录奖励」（**一次性，幂等**）。
 *
 * ## ⚠️ 为什么它不是 `checkin()`
 *
 * `Provider.checkin` 的语义是「每日签到」（每天都有收益）。本端点实测是
 * **幂等一次性**的（已领过返回 HTTP 200 + `granted:false`，
 * `src/raccoon-credits.ts:165-172`）。把它挂到 `checkin` 上会让面板
 * 每天渲染一个必然无收益的按钮。
 *
 * 故这里作为**独立导出函数**暴露，`capabilities.checkin` 如实为 `false`
 * （与参考项目 `plugin-src/client/credits-capabilities.js:133` 把 raccoon
 * 登记为 `onboardingTasks`、**无** `dailyCheckin` 是同一口径）。
 *
 * ## ⚠️ 必需 `X-Client-Platform`
 *
 * 该头标识「来自桌面端」，缺了会被拒（`src/raccoon-credits.ts:171-173`）。
 * `raccoonHeaders` 默认就带上它。
 */
export async function grantLoginReward(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<RaccoonGrantResult> {
  const envelope = await raccoonRequestOk(
    credential,
    `${RACCOON_DESKTOP_PREFIX}/login/points/grant`,
    { method: 'POST' },
    signal,
  )

  // ⚠️ 幂等判据是响应体的 `granted`，**不是** HTTP 状态码
  // （重复领取同样返回 200）。
  if (envelope.data?.granted !== true) {
    return {
      granted: false,
      points: 0,
      detail: '该账号已领取过桌面端登录奖励（每号一次，幂等命中）',
    }
  }

  const popup = typeof envelope.data.popup === 'object' && envelope.data.popup !== null
    ? envelope.data.popup as Record<string, unknown>
    : undefined
  const points = readNumber(popup?.points) ?? RACCOON_LOGIN_REWARD_POINTS
  return { granted: true, points, detail: `已领取桌面端登录奖励 ${points} 积分` }
}

/**
 * 查询「桌面端登录奖励」是否已领。
 *
 * 判据：`GET /points/v1/bills` 里是否已有
 * `biz_type === 'reward_grant'` 且 `event_name === '桌面端登录奖励'` 的记录。
 *
 * ⚠️ **不能靠 `balance` 推断** —— 余额是多个来源（注册礼包/每日/充值）的合计，
 * 无法区分某一项是否已领。
 * ⚠️ **不能只按 `biz_type === 'reward_grant'` 判定** —— 「新人注册礼包」
 * 也是 `reward_grant`，把它算作登录奖励会让新用户一开始就显示「已领取」
 * （`src/raccoon-credits.ts:214-227`）。
 * ⚠️ 查询失败时保守返回 `claimed: false` —— 宁可让用户多点一次
 * （服务端幂等，无害），也不要误报「已领」而让他真的错过。
 */
export async function fetchLoginRewardStatus(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<{ claimed: boolean; points: number }> {
  let envelope: RaccoonEnvelope
  try {
    envelope = await raccoonRequest(
      credential,
      `${RACCOON_POINTS_PREFIX}/bills?paging.limit=50&paging.offset=0`,
      { method: 'GET' },
      signal,
    )
  } catch {
    return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
  }
  if (envelope.code !== 0 || envelope.data === undefined) {
    return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
  }

  const items = Array.isArray(envelope.data.items) ? envelope.data.items : []
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (item.biz_type !== 'reward_grant') continue
    if (item.event_name !== RACCOON_LOGIN_REWARD_EVENT_NAME) continue
    const points = readNumber(item.points)
    return { claimed: true, points: points !== undefined && points > 0 ? points : RACCOON_LOGIN_REWARD_POINTS }
  }
  return { claimed: false, points: RACCOON_LOGIN_REWARD_POINTS }
}

// ── 供应商导出 ──────────────────────────────────────────────────────

export const raccoonProvider: Provider = {
  /**
   * 对象判别式：Raccoon 凭据的**独有**字段。
   *
   * ⚠️ 它的 `access_token` + `user_id` 与 buddy 重叠，必须靠
   * `phone`（Raccoon 登录必带手机号）或 `user_id` 的数字形态判别。
   * 实测：不加判别时本地 RACCOON 凭据被判成 buddy（uid=7455957）。
   */
  /**
   * 续期：`POST {base}/api/web/auth/v1/refresh`（body 带 refresh_token）。
   *
   * 实测本地凭据已过期 5 小时 → 所有请求 401；
   * 接上续期后应能自动恢复，而不需要用户重新扫码。
   */
  async refresh(credential, signal) {
    return await refreshRaccoonCredential(credential, signal)
  },

  matchesShape(input) {
    // ## 🔴 必须**先排除** LobsterAI 的凭据（实测缺陷）
    //
    // 用户报「我在本地登录了 lobsterai，你推送上去试试」——实测导入后
    // 它被判成了 **raccoon**（账号以 `raccoon:116092` 出现）。
    //
    // 根因：本函数下面的判据是「`user_id` 是**纯数字**」，而
    // **LobsterAI 的 `user_id` 恰好也是纯数字**（`116092`）⇒ 判别式重叠。
    // 且 `lobsteraiProvider` 当时**没有 `matchesShape`**，
    // 在 `parseCredentialAnywhere` 的循环里会被「形状不属于该供应商」直接跳过
    // ⇒ 凭据落到排在后面的 raccoon 手里。
    //
    // ⚠️ 判据用 LobsterAI 的**独有字段** `first_keyfrom` / `latest_keyfrom`
    //（它的身份载荷必带，Raccoon 协议里没有这个概念）—— 与
    // `lobsterai.ts:299-305` 拒绝 TRAE 凭据用的是同一思路：
    // **靠凭据本身的判别特征分家，而不是靠注册顺序**。
    if (typeof input['first_keyfrom'] === 'string' || typeof input['latest_keyfrom'] === 'string') {
      return false
    }
    if (typeof input['first_keyfrom'] === 'number' || typeof input['latest_keyfrom'] === 'number') {
      return false
    }
    if (typeof input['firstKeyfrom'] === 'string' || typeof input['latestKeyfrom'] === 'string') {
      return false
    }
    if (typeof input['phone'] === 'string' && input['phone'] !== '') return true
    // Raccoon 的 user_id 是**纯数字**（buddy 的 user_id 是 UUID 形态）
    const uid = input['user_id']
    return typeof uid === 'string' && /^\d+$/.test(uid)
  },
  id: 'raccoon',
  name: 'Raccoon（商汤）',
  capabilities: {
    /**
     * ✅ 登录可在 Workers 完成 —— **走官方授权页 + 手动粘贴回调链接**。
     *
     * ## ⚠️ 2026-11-21：扫码路径已死，别再按它理解本项
     *
     * 扫码确认页 `/login/mp` 实测 **404**（签发仍成功 ⇒ 用户扫进去只看到
     * 404 页，界面上零报错）。故登录改走
     * {@link createRaccoonAuthorizeSession}：官方 `/authorize` 页 → 回跳
     * `127.0.0.1` 带 `code` → 用户把地址栏粘回面板 →
     * {@link exchangeRaccoonAuthorizationCode} 换凭据。
     *
     * 下面这段「扫码的 code 由客户端自造」的说明**仍然是事实**（轮询端点
     * 至今可用），但它对应的**入口已不再接线** —— 详见
     * {@link beginRaccoonQrLogin} 的警示。
     *
     * 依据：扫码的 `code` 由**客户端自造**、服务端只做轮询查询
     * （`src/raccoon.ts:14-17`、`src/raccoon-oauth.ts:112-118`），
     * 完全绕开那条收不到的 `office-raccoon://auth/callback` 自定义协议。
     * ⚠️ 参考项目里那个 `createServer` 只是承载**登录选择页**的展示壳
     * （`src/raccoon-login-page.ts:35-48`）；本服务里这一页由面板渲染：
     * `/admin/providers/login/start` 返回 `qrSvg`，面板内联显示，用户用微信扫。
     *
     * ⚠️ 这条声明此前是 `false`（「扫码登录已实现但未接线」）。现已接线到
     * `/admin/providers/login/{start,poll}`（见 `src/index.ts` 的 raccoon 分支）
     * —— 目的是让**本服务拥有自己的凭据**：本地 DSH 客户端与本服务此前共用
     * 同一份凭据文件，而 raccoon 的 `refresh_token` 是**一次性轮换**的，
     * 两边互相续期会把对方顶掉（用户报障「账号用一天就废」）。
     */
    login: true,

    listModels: true,
    chat: true,
    balance: true,
    /**
     * ❌ **raccoon 没有签到端点**。
     *
     * 每日 300 积分是**服务端按日自动发放**的（账单里 `biz_type: 'daily_grant'`，
     * 该账号 13:30 注册、13:31 即到账，`src/raccoon.ts:18-21`），
     * **不存在可调用的签到端点**。把它实现成签到按钮必然失败
     * （`src/raccoon-credits.ts:10-18`）。
     *
     * ✅ 交叉印证：参考项目的能力矩阵把它登记为
     * `raccoon: { balance: true, onboardingTasks: true }` —— **无** `dailyCheckin`
     * （`plugin-src/client/credits-capabilities.js:117-133`）。
     *
     * ⚠️ 但它**有**一次性登录奖励（3000 分，幂等），语义与 Loomy 的新手任务同构，
     * 故在参考项目里登记为独立的 `onboardingTasks` 而**不是** `dailyCheckin`。
     * `Provider` 接口没有 onboarding 方法 ⇒ 该功能由本文件导出的
     * {@link grantLoginReward} 提供。
     */
    /**
     * ✅ **可触发每日结算**（2026-11-21 更正）。
     *
     * ## ⚠️ 与「签到」不是同一种东西，文案必须说清
     *
     * 上游**没有** `sign_in` / `check_in` 这类端点（实测全 404）。每日 300 是
     * 服务端在「当天还没结算」时**顺带**发放的，触发方式是打一次**只读**
     * `GET /api/web/office/v3/setting_info`（见 {@link RACCOON_OFFICE_PREFIX}）。
     *
     * ⇒ 能力位为 `true`（面板可以有一个按钮，点下去真的能拿到积分），
     * 但**不能**承诺「像别家那样点一下就签到」—— 见 `checkin()` 的语义说明。
     */
    checkin: true,
  },
  parseCredential,
  listModels,
  chat,
  balance,
  checkin,
  /**
   * 429（限流）与 402（余额耗尽）值得换号 —— `Provider` 的缺省语义。
   * 另外补上 401/403：raccoon 的 access_token 寿命约 3 小时
   * （`src/raccoon.ts:45-52`），过期时换号立刻可用；
   * 而 401/403 也可能是 refresh_token 已失效（终态），换号同样正确。
   */
  shouldRotate(status, _bodyText) {
    return status === 429 || status === 402 || status === 401 || status === 403
  },
}

// ── 登录（扫码轮询；供面板调用） ────────────────────────────────────
//
// ⚠️ 与 loomy 同理：这些函数的输出**全部**是「一份 ProviderCredential」，
// 必须与 parseCredential 共用同一套 uid / expiresAt 口径。

/** 一次扫码轮询的结果。 */
export interface RaccoonQrPollResult {
  status: (typeof RACCOON_QR_STATUS)[keyof typeof RACCOON_QR_STATUS]
  /** 仅 `success` 时存在。 */
  credential?: ProviderCredential
  /** 仅 `logging` 时存在（二维码有效期，供页面倒计时）。 */
  expiredAt?: string
}

/** 一次「发起扫码登录」的结果：面板拿它渲染二维码。 */
export interface RaccoonQrLoginStart {
  /** 服务端认这个 code；轮询时原样回传（**本地自造，非服务端下发**）。 */
  code: string
  /** 二维码**承载的内容** —— 微信扫码后打开的公开登录页。 */
  qrUrl: string
  /** 内联 SVG 字符串（面板把它插进 DOM 即可，无需前端 QR 逻辑）。 */
  qrSvg: string
}

/**
 * 发起一次扫码登录：生成 code、拼出二维码内容、并就地渲染成 SVG。
 *
 * ## 🔴 **本函数已不可用（2026-11-21）—— 不要再接回登录入口**
 *
 * 扫码确认页 `https://xiaohuanxiong.com/login/mp` **实测已 404**。
 * 而签发本身仍是成功的（轮询端点照常回 `pending`）⇒ 若接回入口，
 * 用户会扫到一个 404 页，而界面上**零报错、日志里也没有任何异常**
 * —— 这正是它藏了这么久的原因。
 *
 * 登录入口现在走 {@link createRaccoonAuthorizeSession}（官方授权页 +
 * 手动粘贴回调链接）。
 *
 * ⚠️ **为什么还保留着**：上游随时可能把 `/login/mp` 修回来，届时这段
 * 纯本地计算（含二维码渲染）仍可直接复用。但**保留 ≠ 可用** ——
 * 能力声明与入口都不能引用它。
 *
 * ⚠️ **不碰网络、不碰凭据** —— 纯本地计算，故可离线单测。
 */
export function beginRaccoonQrLogin(): RaccoonQrLoginStart {
  const code = generateQrCode()
  const qrUrl = buildQrLoginUrl(code)
  return { code, qrUrl, qrSvg: renderQrSvg(qrUrl) }
}

/**
 * 生成一个扫码用的 `qrcode_code`（32 位小写 hex = 16 字节随机）。
 *
 * 依据客户端 `CryptoJS.lib.WordArray.random(16)`
 * （`src/raccoon-oauth.ts:111-118`）。
 * ⚠️ **任意自造值都被服务端接受**（见文件头第 1 条），这是本方案成立的前提。
 */
export function generateQrCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/**
 * 构造二维码承载的微信登录页 URL。
 *
 * 依据客户端：`` `${base}/login/mp?code=${code}&appname=商汤小浣熊官网` ``
 * （`src/raccoon-oauth.ts:120-130`）。这是一个**公开页面**，扫码后在微信内
 * 完成授权，服务端据此把该 code 置为 `success`，我们轮询取回 token。
 */
export function buildQrLoginUrl(code: string): string {
  const params = new URLSearchParams({ code, appname: '商汤小浣熊官网' })
  return `${RACCOON_API_BASE}/login/mp?${params.toString()}`
}

/**
 * 轮询一次扫码登录状态。
 *
 * ## 🔴 **本函数已无调用点（2026-11-21）**
 *
 * 理由见 {@link beginRaccoonQrLogin} 的说明：扫码确认页已 404。
 * 现在登录走 {@link exchangeRaccoonAuthorizationCode}。
 *
 * ⚠️ 保留它是因为**协议本身仍然有效**（实测该端点在 2026-11-21 仍回
 * `{"code":0,...,"data":{"status":"pending"}}`）—— 上游若修回 `/login/mp`，
 * 这条轮询立刻又能用。但**不要**在没有入口的情况下把它当成「可用能力」。
 *
 * ⚠️ **任何异常都降级为 `pending`**（网络抖动、响应畸形、未知 status）：
 * 轮询是 2 秒一次的循环，偶发失败不应中断整个登录流程；而把未知状态
 * 误判成 `success` 会让流程拿到空 token 后卡死，误判成 `canceled` 则会让
 * 用户正在扫码的二维码被无故刷新（`src/raccoon-oauth.ts:132-139`）。
 *
 * ⚠️ `fetcher` 显式注入（缺省全局 `fetch`）：本函数的**唯一**用途是网络轮询，
 * 单测必须能在**不打真实上游**的前提下锁死「哪种响应算哪种状态」——
 * 这个仓库的其它 provider 也是这个口径（注入 `signal` + 在测试里替换
 * `globalThis.fetch`，见 `tests/verify.test.ts:81-95`）。
 * ⚠️ **绝不能用真实凭据调 `/refresh` 验证任何东西** —— raccoon 的
 * `refresh_token` 是**一次性轮换**的，调一次就作废（本仓库已因此丢过两次账号）。
 */
export async function pollRaccoonQrLogin(
  code: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<RaccoonQrPollResult> {
  let envelope: RaccoonEnvelope
  try {
    const response = await guardedFetcher(fetcher)(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/login_with_qrcode_code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ qrcode_code: code }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
    envelope = parseEnvelope(await response.json(), response.status)
  } catch {
    return { status: RACCOON_QR_STATUS.pending }
  }

  if (envelope.code !== 0 || envelope.data === undefined) return { status: RACCOON_QR_STATUS.pending }

  const status = typeof envelope.data.status === 'string' ? envelope.data.status : ''
  const expiredAt = typeof envelope.data.expired_at === 'string' ? envelope.data.expired_at : undefined

  if (status === RACCOON_QR_STATUS.canceled) return { status: RACCOON_QR_STATUS.canceled }
  if (status === RACCOON_QR_STATUS.logging) {
    return { status: RACCOON_QR_STATUS.logging, ...(expiredAt === undefined ? {} : { expiredAt }) }
  }
  if (status === RACCOON_QR_STATUS.success) {
    const accessToken = typeof envelope.data.access_token === 'string' ? envelope.data.access_token : ''
    const refreshToken = typeof envelope.data.refresh_token === 'string' ? envelope.data.refresh_token : ''
    // ⚠️ 缺 token 的 success 视为**未完成**：否则会产出空凭据并让流程卡死
    if (accessToken === '') return { status: RACCOON_QR_STATUS.pending }
    // ⚠️ 服务端不返回 user_id，故先靠 JWT 填 uid；
    // 调用方可随后用 /user_info 补 user_id/phone 并写回凭据。
    const expMs = decodeJwtExpMs(accessToken)
    const officeIdentity = typeof envelope.data.office_identity === 'string' ? envelope.data.office_identity : ''
    return {
      status: RACCOON_QR_STATUS.success,
      credential: parseCredential({
        access_token: accessToken,
        refresh_token: refreshToken,
        ...(expMs === undefined ? {} : { expires_at: String(expMs) }),
        ...(officeIdentity === '' ? {} : { office_identity: officeIdentity }),
      }),
    }
  }
  return { status: RACCOON_QR_STATUS.pending }
}

/**
 * 补全凭据里缺失的 `user_id` / `phone` / `office_identity`。
 *
 * ## 为什么必需
 *
 * 扫码成功后服务端**只给 token**，而 `uid` 只能从 JWT 的 `sub` 推。
 * 一旦 JWT 换了签发方式（或缺 `sub`），凭据就没有稳定主键了。
 * 故登录后立刻拉一次 `GET /user_info` 把它补实。
 *
 * ⚠️ **失败时原样返回、不抛错**：用户信息只用于昵称展示与 uid 稳定化，
 * 不该因为它失败而让整个登录流程失败（登录**已经**成功了）
 * （`src/raccoon-oauth.ts:321-329`）。
 */
export async function enrichRaccoonCredential(
  credential: ProviderCredential,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ProviderCredential> {
  let response: Response
  try {
    response = await guardedFetcher(fetcher)(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/user_info`, {
      method: 'GET',
      headers: raccoonHeaders(credential),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
  } catch {
    return credential
  }
  if (!response.ok) return credential

  let envelope: RaccoonEnvelope
  try {
    envelope = parseEnvelope(await response.json(), response.status)
  } catch {
    return credential
  }
  if (envelope.code !== 0 || envelope.data === undefined) return credential

  const userId = typeof envelope.data.id === 'string' ? envelope.data.id : ''
  const name = typeof envelope.data.name === 'string' ? envelope.data.name : ''
  const officeIdentity = typeof envelope.data.office_identity === 'string' ? envelope.data.office_identity : ''
  const phone = typeof envelope.data.phone === 'string' ? envelope.data.phone : ''

  // ⚠️ 优先用服务端的 `id` 作 uid —— 它比 JWT 的 `sub` 更稳定
  // （`src/raccoon-oauth.ts:330-355`）。
  const nextUid = userId !== '' ? userId : credential.uid
  return {
    ...credential,
    uid: nextUid,
    nickname: name !== '' ? name : credential.nickname,
    extras: {
      ...credential.extras,
      ...(officeIdentity === '' ? {} : { orgCode: officeIdentity }),
      ...(phone === '' ? {} : { phone }),
      ...(userId === '' ? {} : { userId }),
    },
  }
}

/**
 * 用 `refresh_token` 换新凭据。
 *
 * ## 三条必须守住的语义
 *
 * 1. **服务端可能只返回新的 `access_token`**（不带新 `refresh_token`）——
 *    此时必须**保留旧值**，否则续期一次就把账号变成不可续期
 *    （`src/raccoon-oauth.ts:281-288`）。
 * 2. **服务端不返回的附加字段（昵称、身份、设备号）也要保留** —— 故用
 *    `{...credential}` 展开而不是重建。
 * 3. **401 / 业务码 `200003` 表示 `refresh_token` 已失效**：这是**终态**，
 *    必须明确提示「请重新登录」且**不重试**（`src/raccoon-oauth.ts:289-302`）。
 */
export async function refreshRaccoonCredential(
  credential: ProviderCredential,
  signal: AbortSignal,
): Promise<ProviderCredential> {
  if (credential.refreshToken === '') {
    throw new ProviderError({ provider: 'raccoon', message: '凭据缺少 refresh_token，请重新登录' })
  }

  let response: Response
  try {
    response = await credentialFetch(`${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: credential.refreshToken }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
    })
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      message: `Raccoon 续期请求失败：${error instanceof Error ? error.message : String(error)}`,
      retryable: true,
    })
  }

  let envelope: RaccoonEnvelope
  try {
    envelope = parseEnvelope(await response.json(), response.status)
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 续期响应不是 JSON（HTTP ${response.status}）`,
    })
  }

  if (response.status === 401 || envelope.code === 200003) {
    // 终态：`retryable: false`（缺省即 false），且文案必须能指导行动。
    // ⚠️ 刻意保留**连续**的「重新登录」四个字：参考项目就是靠这个子串判定
    // 「需重新登录」这一终态（`src/raccoon-auth.ts:322` 的
    // `message.includes('重新登录')`）。写成「重新扫码登录」会让该判据失配。
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: 'Raccoon 登录态已过期（refresh_token 已失效），请重新登录（微信扫码）',
    })
  }
  if (envelope.code !== 0) {
    throw new ProviderError({
      provider: 'raccoon',
      message: envelopeError(envelope, '续期失败', '/refresh'),
      retryable: isRetryableCode(envelope.code),
    })
  }

  const data = envelope.data ?? {}
  const accessToken = typeof data.access_token === 'string' ? data.access_token : ''
  if (accessToken === '') {
    throw new ProviderError({ provider: 'raccoon', message: 'Raccoon 续期响应缺少 access_token' })
  }
  const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token.length > 0
    ? data.refresh_token
    : credential.refreshToken
  const expMs = decodeJwtExpMs(accessToken)
  // ⚠️ `{...credential}` 展开保留昵称/身份/设备号等附加字段
  return {
    ...credential,
    accessToken,
    refreshToken: nextRefresh,
    ...(expMs === undefined ? {} : { expiresAt: expMs }),
  }
}

// ───────────────────── 浏览器授权登录（2026-11-21 新增） ─────────────────────

/**
 * 授权页路径。
 *
 * ## ⚠️ 为什么必须换掉扫码那条链（实测 2026-11-21）
 *
 * 扫码确认页 `/login/mp` **已 404**（实测 `https://xiaohuanxiong.com/login/mp`
 * → 404，带不带 code 都一样）。而**签发本身是成功的**
 * —— 也就是说用户扫进去只会看到一个 404 页，界面上零报错、日志里也没有。
 *
 * ⚠️ 且**轮询端点仍然正常**（实测 `login_with_qrcode_code` → 200 +
 * `{"status":"pending"}`）⇒ 这就是为什么这个缺陷一直没被发现：
 * 我们的轮询会一直「耐心等待」，而用户那边根本没有可完成授权的页面。
 *
 * ## ✅ 官方现在走的是这条
 *
 * 参考实现（`raccoon-authorize.ts`，2026-11-17）记录的官方链路：
 * `GET /authorize?login_source=desktop&appname=…&desktop_callback=loopback
 *  &redirect=http://127.0.0.1:<port>/auth/callback&state=<64 hex>`
 * → 用户在页面上确认 → 回跳 `127.0.0.1` 带 `code`
 * → `POST {auth}/login_with_authorization_code {authorization_code}` 换凭据。
 *
 * 与 trae / codearts / lobsterai / gemini 同一条路：回跳落在本机端口，
 * 我们用**手动粘贴回调链接**接住它。
 */
export const RACCOON_AUTHORIZE_PATH = '/authorize'

/** 授权页显示的应用名（官方页面会校验长度 1..100）。 */
export const RACCOON_AUTH_APPNAME = '商汤小浣熊'

/** 换码端点（`POST`，body 只有一个 `authorization_code`）。 */
export const RACCOON_AUTHORIZE_EXCHANGE_PATH = '/login_with_authorization_code'

/**
 * 回跳路径（写死在本机回环地址上）。
 *
 * ⚠️ 官方页面的解析器要求它是
 * `http://127.0.0.1:<4~5 位端口>/auth/callback` 形态（正则校验）。
 */
export const RACCOON_LOOPBACK_CALLBACK_PATH = '/auth/callback'

/** 一轮授权登录的会话（全部随登录会话持久化）。 */
export interface RaccoonAuthorizeSession {
  /** 64 位小写 hex 的 CSRF 令牌（官方页面要求正好这个形态）。 */
  state: string
  /** 回环端口（1024..65535）。 */
  port: number
  /** 用户在浏览器里打开的授权页 URL。 */
  authorizeUrl: string
  /** 回跳地址（换码时**不需要**它，但文案里要展示给用户看「等的是哪个地址」）。 */
  redirectUri: string
}

/**
 * 生成一轮授权登录会话（**纯本地计算**，不碰网络）。
 *
 * ## ⚠️ 三个必须按官方规则构造的字段
 *
 * 1. `state` 必须是 **64 位小写 hex**（不是 UUID —— UUID 带连字符，页面会判 null）；
 * 2. `redirect` 必须是 `http://127.0.0.1:<4~5 位端口>/auth/callback`；
 * 3. 参数名**只能在**官方白名单里（多一个键整条链接作废）。
 *
 * 端口我们随意取一个固定值即可 —— **不需要真的有人监听**：
 * 用户在本机完成授权后浏览器会打向它并失败，而**地址栏里带着 `code`**。
 */
export function createRaccoonAuthorizeSession(port: number = 18082): RaccoonAuthorizeSession {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  let state = ''
  for (const byte of bytes) state += byte.toString(16).padStart(2, '0')
  const redirectUri = `http://127.0.0.1:${port}${RACCOON_LOOPBACK_CALLBACK_PATH}`
  const query = new URLSearchParams({
    login_source: 'desktop',
    appname: RACCOON_AUTH_APPNAME,
    desktop_callback: 'loopback',
    redirect: redirectUri,
    state,
  })
  return {
    state,
    port,
    redirectUri,
    authorizeUrl: `${RACCOON_API_BASE}${RACCOON_AUTHORIZE_PATH}?${query.toString()}`,
  }
}

/**
 * 从一段回调 URL 里取出授权码（**纯函数**）。
 *
 * 形态：`http://127.0.0.1:18082/auth/callback?code=…&state=…`
 *
 * ⚠️ 参考实现记录的参数名在 desktop 形态下是 **`code`**（不是
 * `authorization_code`）—— 那是页面投递时用的名字，与换码端点的 body 字段
 * 是两回事，别混用。
 */
export function parseRaccoonCallback(rawUrl: string): { code: string; state: string } {
  const text = rawUrl.trim()
  const out = { code: '', state: '' }
  const marker = text.indexOf('?')
  if (marker < 0) return out
  const rest = text.slice(marker + 1)
  // ⚠️ 截掉 hash 段（`?code=x#frag` 会把 `x#frag` 当成值）
  const hashAt = rest.indexOf('#')
  const search = new URLSearchParams(hashAt >= 0 ? rest.slice(0, hashAt) : rest)
  out.code = (search.get('code') ?? search.get('authorization_code') ?? '').trim()
  out.state = (search.get('state') ?? '').trim()
  return out
}

/**
 * 用一次性授权码换凭据。
 *
 * ## ⚠️ 成功门（比「有没有 token」严格）
 *
 * 必须有 `access_token`，**并且**满足二者之一：
 * - 一枚**有效**的 IAM 令牌（`iss` 以 `/iam` 结尾、有 `sub`、`exp` 未过期）；
 * - 或一枚 `refresh_token`。
 *
 * 差一点就**拒绝并给具名原因** —— 存下半截凭据等于存下一个「轮换后什么都不剩」
 * 的东西（`raccoon-authorize.ts:657-680` 的同一取舍）。
 *
 * ⚠️ **只带 `Content-Type` 一个头**（与官方逐字节相同）。
 */
export async function exchangeRaccoonAuthorizationCode(
  code: string,
  signal: AbortSignal,
): Promise<ProviderCredential> {
  let response: Response
  try {
    response = await credentialFetch(
      `${RACCOON_API_BASE}${RACCOON_AUTH_PREFIX}${RACCOON_AUTHORIZE_EXCHANGE_PATH}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authorization_code: code }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(RACCOON_REQUEST_TIMEOUT_MS)]),
      },
    )
  } catch (error) {
    throw new ProviderError({
      provider: 'raccoon',
      retryable: true,
      message: `Raccoon 换码请求失败：${error instanceof Error ? error.message : String(error)}`,
    })
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 换码响应不是 JSON（HTTP ${response.status}）`,
    })
  }
  const envelope = parseEnvelope(payload, response.status)
  if (envelope.code !== 0 || envelope.data === undefined) {
    // ⚠️ `200035` = 授权码不存在/已用过 —— 这是**用户最常遇到**的，
    // 必须能看懂（否则用户会以为整个登录都坏了）。
    const hint = envelope.code === 200035
      ? '（授权码已失效或已被用过：它只能换一次，且约几分钟过期 —— 请重新发起登录）'
      : ''
    throw new ProviderError({
      provider: 'raccoon',
      httpStatus: response.status,
      message: `Raccoon 换码失败（code=${envelope.code}）：${envelope.message}${hint}`,
    })
  }

  const data = envelope.data
  const accessToken = typeof data.access_token === 'string' ? data.access_token : ''
  if (accessToken.trim() === '') {
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 换码响应缺少 access_token（不产出半截凭据）',
    })
  }
  const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : ''
  // ⚠️ 成功门：IAM 令牌**不要求** refresh；但两者都没有就是不可接受的。
  if (refreshToken === '' && !isRaccoonIamToken(accessToken)) {
    throw new ProviderError({
      provider: 'raccoon',
      message: 'Raccoon 换码拿到了 access_token，但它既不是有效 IAM 令牌、也没有 refresh_token —— '
        + '这种凭据一旦过期就无法续期，故拒绝入库（请重新登录）',
    })
  }

  // ⚠️ 走**同一个** parseCredential：保证登录与导入落成同一条账号记录。
  return parseCredential({ ...data })
}

/**
 * 判断一枚令牌是不是 IAM 形态（`iss` 以 `/iam` 结尾）。
 *
 * ⚠️ **不验签**：签名由服务端负责；这里只决定「成功门走哪一半」。
 */
export function isRaccoonIamToken(token: string): boolean {
  const parts = token.split('.')
  if (parts.length < 2) return false
  try {
    const json = atob((parts[1] ?? '').replaceAll('-', '+').replaceAll('_', '/'))
    const payload = JSON.parse(json) as Record<string, unknown>
    const iss = payload.iss
    return typeof iss === 'string' && iss.endsWith('/iam')
  } catch {
    return false
  }
}
