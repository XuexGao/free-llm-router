/**
 * `/chat` 的**契约与校验**（纯函数，无 I/O）。
 *
 * 这一层是聊天数据的安全边界：所有外部输入在这里被规范化或拒绝，
 * 之后的下游（DO、SQL）只处理**已经合法**的值。
 *
 * ## 为什么校验放在独立文件
 *
 * 聊天接口的输入直接进 SQL 与用户可见的 UI。校验散在路由里必然漏 ——
 * 本项目的既有教训是「同一个判据两处实现 ⇒ 迟早分叉」。故：
 * **一个字段只有一个校验函数**，路由与 DO 都调它。
 */

// ─────────────────────────── 上限常量 ───────────────────────────

/**
 * 单条消息的**字符**上限（10 万）。
 *
 * ⚠️ 用字符而不是字节：中文一个字 3 字节，按字节限会让中文用户
 * 拿到一个「看起来没超但就是不让发」的输入框。字节总量另由
 * {@link MAX_CHAT_BODY_BYTES} 兜住（防 base64 之类）。
 *
 * 10 万字符 ≈ 一本小书的一章，远超正常对话；再长必然是误粘贴（整份日志）。
 */
export const MAX_MESSAGE_CHARS = 100_000

/** 会话标题字符上限（自动标题与用户改名共用）。 */
export const MAX_TITLE_CHARS = 120

/** 单次请求体上限（聊天 API 全部端点共用）。 */
export const MAX_CHAT_BODY_BYTES = 4 * 1024 * 1024

/** 单租户会话数上限（超出后淘汰**最旧的**，不静默丢新的）。 */
export const MAX_CONVERSATIONS = 500

/**
 * 单会话消息数上限。
 *
 * ⚠️ 到顶后**明确拒绝**而不是静默截断旧消息：静默截断会让用户
 * 在不知情的情况下丢失上下文，且下次请求的模型行为会莫名改变。
 */
export const MAX_MESSAGES_PER_CONVERSATION = 5000

/**
 * 单个租户分区的**消息数据总字节**上限。
 *
 * ## 🔴 为什么必须有（2026-12-14 要求 P2）
 *
 * 原实现只限「会话数 500」与「每会话 5000 条」。但单条消息可以带
 * 100 KB 正文 + 20 万字符工具载荷：
 *
 * ```
 * 500 会话 × 1 MB ≈ 500 MB / 租户
 * ```
 *
 * 而 Free 计划的 **DO 存储是账户级共享的 5 GB** —— 一个租户就能把
 * 别人（以及账号池）的额度吃满。
 *
 * 取值 **512 MB**：单租户远小于 5 GB 总额（留出 10 倍余量给多租户），
 * 同时大到正常使用（含长对话与工具输出）几乎不可能触及。
 */
export const MAX_TENANT_MESSAGE_BYTES = 512 * 1024 * 1024

/**
 * 软删除会话的**保留期**：7 天。
 *
 * 过期后被 `purgeSoftDeleted` 物理清除 —— 否则「删除」只是从列表里
 * 藏起来，字节永远占着（DO 存储按实际占用计费）。
 *
 * ⚠️ 保留 7 天而不是立即删除：给「误删」留恢复窗口（目前没有 UI 恢复，
 * 但数据还在就意味着将来可以做）。
 */
export const SOFT_DELETE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** 分页单页上限（防止 `?limit=100000` 把 DO 拖死）。 */
export const MAX_PAGE_LIMIT = 100

/** 分页默认条数。 */
export const DEFAULT_PAGE_LIMIT = 30

/** 会话参数的合法键（只保留这些，其余丢弃）。 */
export const ALLOWED_PARAM_KEYS = ['temperature', 'max_tokens', 'top_p'] as const

/** 允许的消息角色（`system` 由前端拼进上下文，不单独落库）。 */
export const ALLOWED_ROLES = ['user', 'assistant'] as const

/** 消息状态：`done` 完成；`error` 上游失败；`stopped` 用户主动停止。 */
export const ALLOWED_STATUSES = ['done', 'error', 'stopped'] as const

export type ChatRole = (typeof ALLOWED_ROLES)[number]
export type ChatStatus = (typeof ALLOWED_STATUSES)[number]

// ─────────────────────────── 标识符 ───────────────────────────

/**
 * 会话 id 的形状：`c` + 24 位十六进制（96 bit 随机）。
 *
 * ⚠️ **必须在进 DO 之前校验**：非法 id 直接 404，不产生任何存储访问。
 * 这样「用随便一串字符探测别人的会话」在路由层就被挡住，
 * 也避免把任意字符串当成 SQL 参数传下去（虽然本层已参数化绑定，
 * 但少一层输入面总是好的）。
 *
 * 96 bit 随机：碰撞概率可忽略，且不泄漏任何与密钥相关的信息
 *（**绝不能**用「密钥哈希 + 序号」这种可枚举的形态）。
 */
const CONVERSATION_ID_PATTERN = /^c[0-9a-f]{24}$/
const MESSAGE_ID_PATTERN = /^m[0-9a-f]{24}$/

export function isConversationId(value: string): boolean {
  return CONVERSATION_ID_PATTERN.test(value)
}

export function isMessageId(value: string): boolean {
  return MESSAGE_ID_PATTERN.test(value)
}

/** 生成一个随机 id（CSPRNG）。 */
function randomId(prefix: 'c' | 'm'): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  let out = prefix
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

export function newConversationId(): string {
  return randomId('c')
}

export function newMessageId(): string {
  return randomId('m')
}

// ─────────────────────────── 规范化 ───────────────────────────

/**
 * 规范化标题。
 *
 * - 去掉控制字符（含 `\n`）：标题是单行展示，换行会把列表撑变形；
 * - 折叠连续空白；
 * - 超长按字符截断并补 `…`。
 */
export function normalizeTitle(raw: unknown, fallback = '新对话'): string {
  if (typeof raw !== 'string') return fallback
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned === '') return fallback
  if (cleaned.length <= MAX_TITLE_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_TITLE_CHARS - 1)}…`
}

/**
 * 从首条用户消息自动生成标题（**纯函数**）。
 *
 * ## 为什么在本地生成而不是调模型
 *
 * 调模型要给每一次新建对话都付一次上游配额，且会让「新建会话」变慢数秒。
 * 而首条消息本身就是最好的标题素材 —— ChatGPT 早期也是这么做的。
 * 需要更好的标题时用户改一下即可（改名接口已实现）。
 *
 * 规则：取第一行、压平空白、去掉 Markdown 记号，截到 40 字符。
 */
export function deriveTitle(content: string): string {
  const firstLine = content.split(/\r?\n/).find((line) => line.trim() !== '') ?? ''
  const flattened = firstLine
    // 去掉常见的 Markdown 前缀（标题 / 列表 / 引用），否则标题会以 `### ` 开头
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.|>)\s+/, '')
    .replace(/`{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (flattened === '') return '新对话'
  if (flattened.length <= 40) return flattened
  return `${flattened.slice(0, 39)}…`
}

/**
 * 规范化消息正文。
 *
 * @returns 规范化后的正文；非法返回 `undefined`（调用方给 400）。
 *
 * ⚠️ 只做「去空白 + 长度判定」，**不**做 HTML 转义 ——
 * 转义是渲染层的责任（前端用 `textContent` 与自建 Markdown 渲染器），
 * 在存储层转义会把用户原文永久改坏（复制出去就不是他写的内容了）。
 */
export function normalizeContent(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/\r\n/g, '\n')
  if (text.trim() === '') return undefined
  if (text.length > MAX_MESSAGE_CHARS) return undefined
  return text
}

/** 规范化角色；非法返回 `undefined`。 */
export function normalizeRole(raw: unknown): ChatRole | undefined {
  return typeof raw === 'string' && (ALLOWED_ROLES as readonly string[]).includes(raw)
    ? (raw as ChatRole)
    : undefined
}

/** 规范化状态；非法回落到 `done`（状态只影响 UI 徽标，不值得为它报 400）。 */
export function normalizeStatus(raw: unknown): ChatStatus {
  return typeof raw === 'string' && (ALLOWED_STATUSES as readonly string[]).includes(raw)
    ? (raw as ChatStatus)
    : 'done'
}

/**
 * 规范化模型 id。
 *
 * ⚠️ 保留原始 `provider/model` 形态（**不**剥前缀、**不**做小写化）：
 * 模型 id 是上游的标识，改一个字符就打不到。只做长度与字符集防护。
 */
export function normalizeModel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > 200) return ''
  // 只允许「可见 ASCII」，杜绝把控制字符写进日志/标题
  // eslint-disable-next-line no-control-regex
  return /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : ''
}

/**
 * 规范化会话参数（温度 / 最大输出 / top_p）。
 *
 * ## 为什么必须有白名单
 *
 * 参数会被原样并进 `/v1/chat/completions` 的请求体。若允许任意键，
 * 用户就能通过聊天 UI 写入 `tools` / `stream` / `model` 等字段 ——
 * 那等于绕过前端的请求构造，直接控制网关行为。故**只认这三个**。
 *
 * ⚠️ 值域按各家**共同**支持的范围收（temperature 0–2、top_p 0–1），
 * 超出范围的个别家行为不一，夹到边界比报错更友好（UI 滑杆也在这范围内）。
 */
export function normalizeParams(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const source = raw as Record<string, unknown>
  const num = (value: unknown, min: number, max: number): number | undefined => {
    // ⚠️ **必须显式排除 `null` / `undefined` / `''`**（真实缺陷，被单测抓到）：
    // `Number(null)` 是 **0**、`Number('')` 也是 **0** —— 于是
    // `{ max_tokens: null }` 会被夹成 `max_tokens: 1`（下限），
    // 也就是「用户没设」变成了「用户要一个 token 的输出」。
    // 这类「把缺省值当真值」的缺陷与 AGENTS.md §6.8 的
    // `parseInt(x) || 默认` 是同一个家族。
    if (value === null || value === undefined) return undefined
    if (typeof value === 'string' && value.trim() === '') return undefined
    if (typeof value === 'boolean' || typeof value === 'object') return undefined
    const n = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(n)) return undefined
    return Math.min(max, Math.max(min, n))
  }

  const temperature = num(source.temperature, 0, 2)
  if (temperature !== undefined) out.temperature = temperature
  const topP = num(source.top_p, 0, 1)
  if (topP !== undefined) out.top_p = topP
  const maxTokens = num(source.max_tokens, 1, 200_000)
  // ⚠️ `max_tokens` 必须取整：上游对小数会报参数非法，而 UI 的滑杆可能给 1024.5
  if (maxTokens !== undefined) out.max_tokens = Math.round(maxTokens)
  return out
}

/**
 * 规范化分页参数。
 *
 * ⚠️ 绝不写 `parseInt(x) || 默认`（AGENTS.md §6.8）：`0` 是合法值。
 * 这里用显式判据：非纯数字 / 非正数 ⇒ 回落默认。
 */
export function normalizeLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_PAGE_LIMIT
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_PAGE_LIMIT
  const value = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_PAGE_LIMIT
  return Math.min(value, MAX_PAGE_LIMIT)
}

/** 规范化游标（时间戳或 seq）。非法 ⇒ `0`（= 从最新一页开始）。 */
export function normalizeCursor(raw: string | null): number {
  if (raw === null) return 0
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return 0
  const value = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/**
 * 规范化搜索词。
 *
 * ⚠️ 截到 100 字符：搜索是 `instr(lower(...))` 全表扫，
 * 超长模式串只会白烧 CPU（Free 计划 10ms 预算）。
 */
export function normalizeQuery(raw: string | null): string {
  if (raw === null) return ''
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
  return cleaned.length > 100 ? cleaned.slice(0, 100) : cleaned
}

/** 幂等令牌：只允许 URL 安全字符，最长 64。非法 ⇒ 空串（= 不做幂等）。 */
export function normalizeClientToken(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return /^[A-Za-z0-9_-]{8,64}$/.test(trimmed) ? trimmed : ''
}
