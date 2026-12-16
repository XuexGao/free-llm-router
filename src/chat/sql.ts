/**
 * 聊天存储的 SQL 层（**纯函数，不碰 DO**）。
 *
 * ## 为什么单独一层
 *
 * 本项目的单测跑在 **Node**（`scripts/test.sh`），而 DO 只在 Workerd 里存在。
 * 若把 SQL 直接写进 `ChatStoreDO`，整块存储逻辑就**测不了** —— 只能靠线上验证，
 * 而聊天记录是用户数据，不能"先上线再看"。
 *
 * 这里只依赖一个极小的接口 {@link SqlLike}，它同时被两种实现满足：
 * - 平台的 `DurableObjectStorage['sql']`（线上）；
 * - `node:sqlite` 的 `DatabaseSync`（单测，Node 22.5+ 内置，零依赖）。
 *
 * ⇒ 同一份 SQL 在两边跑，单测是真的验证了线上会执行的语句。
 *
 * ## 为什么不是「每次全部读出来再过滤」
 *
 * 会话列表可能上千条、单会话消息可能几百条。整包读出来再在内存里筛，
 * 既浪费 CPU（Free 计划 10ms 预算）又浪费 DO 读配额。故一律**在 SQL 里分页**。
 */

/**
 * 本层用到的最小 SQL 接口。
 *
 * ⚠️ **不要**在这里写 `DurableObjectStorage['sql']` 的具体类型：那会把本模块
 * 绑死在 Workers 类型上，单测就没法用 `node:sqlite` 替身了。结构化接口足够。
 */
export interface SqlLike {
  /**
   * 执行一条语句并返回全部行（无行时返回空数组，**不抛错**）。
   *
   * ⚠️ 泛型 `T` **不设约束**：平台签名要求 `T extends Record<string, SqlStorageValue>`，
   * 但那样每个调用点都得给行类型补索引签名（纯噪音，还会掩盖字段拼错）。
   * 行形状由本文件的 `Raw*` 接口描述，读出来立刻映射成 camelCase 视图。
   */
  exec<T>(query: string, ...bindings: unknown[]): T[]
}

/**
 * 建表（幂等）。
 *
 * ## 数据分层：`conversations` / `messages`
 *
 * DO 实例本身**已经是按子密钥隔离的分区**（见 `chat/tenant.ts`），
 * 故这里不需要 `tenant_id` 列 —— 多加一列只会制造「漏加 where 就串号」的风险。
 * 这是刻意的：**隔离靠实例边界，不靠查询条件**。
 *
 * ## `messages.seq` 为什么单独存在
 *
 * 消息需要「稳定顺序」与「分页游标」。`created_at` 会撞（同一毫秒插两条很正常，
 * 尤其是一次请求落 user + assistant），故用自增 `seq` 做**唯一**排序键，
 * 时间只用于展示。
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS conversations (
     id           TEXT PRIMARY KEY,
     title        TEXT NOT NULL,
     model        TEXT NOT NULL DEFAULT '',
     params       TEXT NOT NULL DEFAULT '{}',
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     message_count INTEGER NOT NULL DEFAULT 0,
     deleted_at   INTEGER NOT NULL DEFAULT 0
   )`,
  // ⚠️ `deleted_at` 是**软删除**：聊天记录是用户数据，误删不可恢复。
  // 软删除让「列表接口立刻消失」与「数据还能救回来」同时成立。
  // 真正清理交给 `purge()`（显式调用）。
  `CREATE INDEX IF NOT EXISTS idx_conversations_updated
     ON conversations (updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_conversations_live
     ON conversations (deleted_at, updated_at DESC)`,

  `CREATE TABLE IF NOT EXISTS messages (
     id               TEXT PRIMARY KEY,
     conversation_id  TEXT NOT NULL,
     seq              INTEGER NOT NULL,
     role             TEXT NOT NULL,
     content          TEXT NOT NULL,
     reasoning        TEXT NOT NULL DEFAULT '',
     status           TEXT NOT NULL DEFAULT 'done',
     model            TEXT NOT NULL DEFAULT '',
     created_at       INTEGER NOT NULL,
     client_token     TEXT NOT NULL DEFAULT '',
     tool_calls       TEXT NOT NULL DEFAULT '[]',
     tool_results     TEXT NOT NULL DEFAULT '[]'
   )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_conv
     ON messages (conversation_id, seq)`,
  // ⚠️ `client_token` 是**幂等键**（前端生成的请求 id）。
  // 网络重试 / 用户连点两次 会带同一个 token，这里靠唯一索引挡住重复落库 ——
  // 「重复消息」是聊天产品最常见也最难解释的缺陷。
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_token
     ON messages (conversation_id, client_token)
     WHERE client_token <> ''`,
]

/** 建表（幂等，可在 DO 构造时重复调用）。 */
export function migrateChat(sql: SqlLike): void {
  for (const statement of SCHEMA_STATEMENTS) sql.exec(statement)
  applyColumnMigrations(sql)
  // ⚠️ 限速表必须**幂等**创建（老库升级时也会走这里）
  ensureToolQuotaTable(sql)
}

/**
 * 给**已存在**的表补列（SQLite 的 `CREATE TABLE IF NOT EXISTS` 不会干这件事）。
 *
 * ## 🔴 为什么必须单独做这一步（真实缺陷，2026-12-11）
 *
 * 工具调用是后加的能力，`messages` 表最初没有 `tool_calls` / `tool_results` 列。
 * 我第一版只改了 `CREATE TABLE` 的语句 —— 对新库有效，但**对已经部署过的库
 * 完全无效**：`IF NOT EXISTS` 看到表存在就直接跳过，新列永远不会被加上。
 *
 * 症状是**静默的数据丢失**：工具调用在页面上正常显示（那是内存里的状态），
 * 但一刷新就没了 —— 因为落库时那两列不存在（或被 `INSERT` 忽略），
 * 读回来永远是 `[]`。而**没有任何报错**。
 *
 * ⚠️ 这是「改了 schema 以为就生效」的经典陷阱。凡是给**已上线的表**加列，
 * 都必须有独立的 `ALTER TABLE` 迁移，且要能重复执行（用
 * `PRAGMA table_info` 先查再补）。
 */
function applyColumnMigrations(sql: SqlLike): void {
  const wanted: Array<[string, string]> = [
    ['tool_calls', `TEXT NOT NULL DEFAULT '[]'`],
    ['tool_results', `TEXT NOT NULL DEFAULT '[]'`],
  ]
  // ⚠️ `PRAGMA table_info(...)` 在 node:sqlite 与平台 sql 上都能用，
  // 但**参数绑定对 PRAGMA 不生效** —— 表名必须内联。这里是常量字面量，无注入面。
  const columns = new Set(
    sql.exec<{ name: string }>(`PRAGMA table_info(messages)`).map((row) => row.name),
  )
  for (const [name, definition] of wanted) {
    if (columns.has(name)) continue
    sql.exec(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`)
  }
}

// ─────────────────────────── 数据结构 ───────────────────────────

/** 会话（列表视图，**不含消息**）。 */
export interface ConversationRow {
  id: string
  title: string
  model: string
  /** 会话级参数（温度 / 最大输出等），JSON 字符串。 */
  params: string
  createdAt: number
  updatedAt: number
  messageCount: number
}

/** 消息。 */
export interface MessageRow {
  id: string
  conversationId: string
  seq: number
  role: string
  content: string
  reasoning: string
  status: string
  model: string
  createdAt: number
  clientToken: string
  /**
   * 工具调用（JSON 文本，`[]` = 无）。
   *
   * ⚠️ 存的是**模型原样给出的** `tool_calls`（`id` / `name` / `arguments`），
   * 不带执行结果 —— 两者分开存，因为「模型想调什么」与「实际得到什么」
   * 是两件事，混在一个字段里就再也分不开（重放上下文时需要前者，展示时需要后者）。
   */
  toolCalls: string
  /** 工具执行结果（JSON 文本，`[]` = 无）。 */
  toolResults: string
}

// ─────────────────────────── 会话 ───────────────────────────

/**
 * 建会话。
 *
 * ⚠️ 若 `id` 已存在则**什么都不做**（`DO NOTHING`），而不是覆盖 ——
 * 覆盖会让「重复提交同一个会话」把用户后来的标题/模型改动冲掉。
 * 调用方据此判断是否真的新建了（返回 `false` = 已存在）。
 */
export function insertConversation(
  sql: SqlLike,
  input: {
    id: string
    title: string
    model: string
    params: string
    now: number
  },
): boolean {
  const before = countConversations(sql)
  sql.exec(
    `INSERT INTO conversations (id, title, model, params, created_at, updated_at, message_count, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)
     ON CONFLICT(id) DO NOTHING`,
    input.id,
    input.title,
    input.model,
    input.params,
    input.now,
    input.now,
  )
  return countConversations(sql) > before
}

/** 计数（全部，含软删除）。仅用于「是否真的插入了」判定。 */
function countConversations(sql: SqlLike): number {
  const row = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM conversations')[0]
  return row?.n ?? 0
}

/**
 * 读一个**未删除**的会话。
 *
 * ⚠️ 软删除的会话在这里查不到 —— 那是隔离的一部分：删除后连读都不该读到。
 */
export function readConversation(sql: SqlLike, id: string): ConversationRow | undefined {
  const row = sql.exec<RawConversation>(
    `SELECT id, title, model, params, created_at, updated_at, message_count
       FROM conversations
      WHERE id = ? AND deleted_at = 0`,
    id,
  )[0]
  return row === undefined ? undefined : mapConversation(row)
}

/**
 * 列会话（按最近更新倒序，**游标分页**）。
 *
 * @param before 上一页最后一条的 `updatedAt`（`0` = 第一页）
 * @param limit  本页条数（调用方已夹过上限）
 *
 * ⚠️ 游标用 `updated_at` 而不是 `offset`：翻页期间有新会话插到最前面时，
 * `offset` 会让**同一会话出现两次或漏掉**。游标分页天然免疫。
 * 同毫秒撞车用 `id` 兜底排序（`updated_at` 相同则按 id 倒序），保证顺序稳定。
 */
export function listConversations(
  sql: SqlLike,
  options: { query: string; before: number; beforeId: string; limit: number },
): ConversationRow[] {
  const limit = Math.max(1, options.limit)
  const query = options.query.trim()

  // ⚠️ 搜索用 `instr(lower(...), lower(?))` 而**不是** `LIKE '%…%'`：
  // 后者在用户输入 `%` / `_` 时会被当成通配符（搜 `100%` 会match 任何以 100 开头的），
  // 而转义要额外加 ESCAPE 子句 —— 用 instr 直接就没有这个问题。
  const searchSql = query === ''
    ? ''
    : ` AND (instr(lower(title), lower(?)) > 0 OR instr(lower(last_snippet), lower(?)) > 0)`
  const searchParams: unknown[] = query === '' ? [] : [query, query]

  const cursorSql = options.before === 0
    ? ''
    : ' AND (updated_at < ? OR (updated_at = ? AND id < ?))'
  const cursorParams: unknown[] = options.before === 0
    ? []
    : [options.before, options.before, options.beforeId]

  // `last_snippet` 取自该会话最后一条消息（用于搜索与列表预览）。
  // ⚠️ 用相关子查询而不是 JOIN + GROUP BY：后者要扫全部消息，
  // 而这里每条会话只需一次索引定位（`idx_messages_conv` 的最后一条）。
  const rows = sql.exec<RawConversation & { last_snippet: string }>(
    `SELECT c.id, c.title, c.model, c.params, c.created_at, c.updated_at, c.message_count,
            COALESCE((
              SELECT substr(m.content, 1, 200) FROM messages m
               WHERE m.conversation_id = c.id
               ORDER BY m.seq DESC LIMIT 1
            ), '') AS last_snippet
       FROM conversations c
      WHERE c.deleted_at = 0${searchSql}${cursorSql}
      ORDER BY c.updated_at DESC, c.id DESC
      LIMIT ?`,
    ...searchParams,
    ...cursorParams,
    limit,
  )
  return rows.map(mapConversation)
}

/** 会话列表项的预览片段（取最后一条消息前 200 字）。 */
export function lastSnippet(sql: SqlLike, conversationId: string): string {
  const row = sql.exec<{ content: string }>(
    'SELECT substr(content, 1, 200) AS content FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1',
    conversationId,
  )[0]
  return row?.content ?? ''
}

/**
 * 改会话（标题 / 模型 / 参数）。
 *
 * ⚠️ 只更新**传了的**字段（`undefined` = 不动）。用 `COALESCE` 做不到这件事
 * （无法区分「不动」与「设成 null」），故按字段拼 SQL。
 * 拼接的**只有列名**（来自固定白名单），值一律走参数绑定 —— 无注入面。
 */
export function updateConversation(
  sql: SqlLike,
  id: string,
  patch: { title?: string; model?: string; params?: string },
  now: number,
): boolean {
  const sets: string[] = []
  const params: unknown[] = []
  if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
  if (patch.model !== undefined) { sets.push('model = ?'); params.push(patch.model) }
  if (patch.params !== undefined) { sets.push('params = ?'); params.push(patch.params) }
  if (sets.length === 0) return false
  sets.push('updated_at = ?')
  params.push(now)
  params.push(id)
  sql.exec(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ? AND deleted_at = 0`, ...params)
  return readConversation(sql, id) !== undefined
}

/**
 * 软删除会话。
 *
 * @returns 是否真的删掉了一个**存在且未删除**的会话。
 *   返回 `false` 时调用方应给 404 —— 而**不能**回报「删除成功」：
 *   那会让「删别人的会话」表现得像成功（信息泄漏 + 用户困惑）。
 */
export function softDeleteConversation(sql: SqlLike, id: string, now: number): boolean {
  const existing = readConversation(sql, id)
  if (existing === undefined) return false
  sql.exec('UPDATE conversations SET deleted_at = ? WHERE id = ?', now, id)
  return true
}

/** 物理清空某会话的全部消息（`DELETE` 用）。 */
export function purgeConversation(sql: SqlLike, id: string): void {
  sql.exec('DELETE FROM messages WHERE conversation_id = ?', id)
  sql.exec('DELETE FROM conversations WHERE id = ?', id)
}

// ─────────────────────────── 消息 ───────────────────────────

/**
 * 追加一条消息。
 *
 * ## 幂等（`clientToken`）
 *
 * 同一会话内 `client_token` 唯一。重复提交（网络重试 / 连点）会命中唯一索引
 * ⇒ 返回**已存在的那条**（`created: false`），而不是插第二条。
 *
 * ⚠️ 用「先查后插」而不是「插了再说」：DO 是单线程的，查询与插入之间
 * 不会有别的请求插队，故这个判据是可靠的，也避免依赖异常来判重。
 */
export function appendMessage(
  sql: SqlLike,
  input: {
    id: string
    conversationId: string
    role: string
    content: string
    reasoning: string
    status: string
    model: string
    createdAt: number
    clientToken: string
    /** 工具调用（JSON 文本；不传则存 `[]`）。 */
    toolCalls?: string
    /** 工具执行结果（JSON 文本；不传则存 `[]`）。 */
    toolResults?: string
  },
): { message: MessageRow; created: boolean } | undefined {
  const conversation = readConversation(sql, input.conversationId)
  if (conversation === undefined) return undefined

  if (input.clientToken !== '') {
    const existing = sql.exec<RawMessage>(
      'SELECT * FROM messages WHERE conversation_id = ? AND client_token = ?',
      input.conversationId,
      input.clientToken,
    )[0]
    if (existing !== undefined) {
      return { message: mapMessage(existing), created: false }
    }
  }

  const seqRow = sql.exec<{ next: number }>(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE conversation_id = ?',
    input.conversationId,
  )[0]
  const seq = seqRow?.next ?? 1

  const toolCalls = input.toolCalls ?? '[]'
  const toolResults = input.toolResults ?? '[]'

  sql.exec(
    `INSERT INTO messages
       (id, conversation_id, seq, role, content, reasoning, status, model, created_at, client_token, tool_calls, tool_results)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.conversationId,
    seq,
    input.role,
    input.content,
    input.reasoning,
    input.status,
    input.model,
    input.createdAt,
    input.clientToken,
    toolCalls,
    toolResults,
  )
  sql.exec(
    'UPDATE conversations SET message_count = message_count + 1, updated_at = ? WHERE id = ?',
    input.createdAt,
    input.conversationId,
  )

  return {
    message: {
      id: input.id,
      conversationId: input.conversationId,
      seq,
      role: input.role,
      content: input.content,
      reasoning: input.reasoning,
      status: input.status,
      model: input.model,
      createdAt: input.createdAt,
      clientToken: input.clientToken,
      toolCalls,
      toolResults,
    },
    created: true,
  }
}

/**
 * 读消息（按 seq 升序，**尾部优先**）。
 *
 * ## 为什么是「取最后 N 条」而不是「从头加载」
 *
 * 聊天用户永远在看**最新**那条。长会话若从头加载，首屏就要拉几百条，
 * 而用户还得滚到底。故默认取尾部，往上翻页时再取更早的。
 *
 * @param before seq 游标（`0` = 不设上限，取最新的一页）
 */
export function listMessages(
  sql: SqlLike,
  conversationId: string,
  options: { before: number; limit: number },
): { messages: MessageRow[]; hasMore: boolean } {
  const limit = Math.max(1, options.limit)
  // ⚠️ 多取一条用来判断 `hasMore`，避免再来一次 COUNT 查询（省一次往返）。
  const fetchLimit = limit + 1
  const cursorSql = options.before === 0 ? '' : ' AND seq < ?'
  const cursorParams: unknown[] = options.before === 0 ? [] : [options.before]

  const rows = sql.exec<RawMessage>(
    `SELECT * FROM messages
      WHERE conversation_id = ?${cursorSql}
      ORDER BY seq DESC
      LIMIT ?`,
    conversationId,
    ...cursorParams,
    fetchLimit,
  )
  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  // 查询是倒序（为了取尾部），返回时翻回正序
  return { messages: page.reverse().map(mapMessage), hasMore }
}

/** 读单条消息（幂等校验 / 调试用）。 */
/** 按会话内幂等 token 读取消息；统一走 RawMessage → MessageRow 映射，避免 snake_case 泄漏。 */
export function readMessageByToken(sql: SqlLike, conversationId: string, clientToken: string): MessageRow | undefined {
  const row = sql.exec<RawMessage>(
    'SELECT * FROM messages WHERE conversation_id = ? AND client_token = ?',
    conversationId,
    clientToken,
  )[0]
  return row === undefined ? undefined : mapMessage(row)
}

/** 读单条消息（幂等校验 / 调试用）。 */
export function readMessage(sql: SqlLike, conversationId: string, messageId: string): MessageRow | undefined {
  const row = sql.exec<RawMessage>(
    'SELECT * FROM messages WHERE conversation_id = ? AND id = ?',
    conversationId,
    messageId,
  )[0]
  return row === undefined ? undefined : mapMessage(row)
}

/**
 * 删除某条消息**及其之后**的全部消息（「重新生成」用）。
 *
 * ⚠️ 这是重新生成的正确做法：assistant 的回复依赖之前全部上下文，
 * 只删最后一条而保留中间被放弃的分支，会让上下文出现「用户说了两次同一句」
 * 的诡异状态。故从目标消息起**截断**。
 */
export function truncateFromMessage(sql: SqlLike, conversationId: string, messageId: string, now: number): number {
  const target = readMessage(sql, conversationId, messageId)
  if (target === undefined) return 0
  const removed = sql.exec<{ id: string }>(
    'SELECT id FROM messages WHERE conversation_id = ? AND seq >= ?',
    conversationId,
    target.seq,
  ).length
  sql.exec('DELETE FROM messages WHERE conversation_id = ? AND seq >= ?', conversationId, target.seq)
  sql.exec(
    'UPDATE conversations SET message_count = MAX(0, message_count - ?), updated_at = ? WHERE id = ?',
    removed,
    now,
    conversationId,
  )
  return removed
}

/** 会话总数（用于上限判定）。 */
/**
 * 工具调用的限速窗口（**每分区一行**）。
 *
 * ## 🔴 为什么放在 SQLite 而不是 DO 类字段或 storage.get/put
 *
 * 线上实测两版都不работ：
 * 1. **类字段**：Cloudflare 会驱逐空闲 DO 实例，字段随实例消失 ⇒
 *    连续 46 次调用一次 429 都没有（限制形同虚设）。
 * 2. **`storage.get` + `storage.put`**：中间有 `await`，会让出执行权 ⇒
 *    并发请求可能读到同一个旧值，都放行都写回 ⇒ 少算。
 *
 * ⇒ 用 SQLite：`exec` 是**同步**的，DO 又是单线程，两条语句之间
 *   没有 `await` ⇒ 读改写在事件循环层面**不可能被打断**，天然原子。
 */
export function ensureToolQuotaTable(sql: SqlLike): void {
  // 旧固定窗口表保留建表（存量库兼容），新判定走事件表滑动窗口
  sql.exec(
    `CREATE TABLE IF NOT EXISTS tool_quota (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       window_start INTEGER NOT NULL,
       count INTEGER NOT NULL
     )`,
  )
  sql.exec(
    `CREATE TABLE IF NOT EXISTS tool_quota_events (
       bucket TEXT NOT NULL,
       ts INTEGER NOT NULL,
       cost INTEGER NOT NULL DEFAULT 1
     )`,
  )
  sql.exec('CREATE INDEX IF NOT EXISTS idx_tool_quota_events ON tool_quota_events(bucket, ts)')
  sql.exec(
    `CREATE TABLE IF NOT EXISTS tool_leases (
       id TEXT PRIMARY KEY,
       bucket TEXT NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  )
  sql.exec('CREATE INDEX IF NOT EXISTS idx_tool_leases ON tool_leases(bucket, expires_at)')
}

/** 一个限速桶的扣减请求（cost 为本次占用单位数）。 */
export interface ToolQuotaBucket {
  bucket: string
  limit: number
  windowMs: number
  cost: number
}

/**
 * 滑动窗口取配额（多桶原子：全部够才一起扣，任一不够一个都不扣）。
 *
 * ## 🔴 为什么从固定窗口改滑动窗口（PR3）
 *
 * 固定窗口在窗口边界可双倍突发：59 秒打满 40 次、61 秒再打 40 次，
 * 2 秒内 80 次全部放行。事件表逐条过期，任意时刻窗口内总量恒 ≤ limit。
 * cost 让高成本工具（python/http_get/正则）按权重扣减。
 * 整段同步 SQL、无 await ⇒ 原子（理由见上方文件头说明）。
 */
export function takeToolQuotas(
  sql: SqlLike,
  now: number,
  buckets: readonly ToolQuotaBucket[],
): { allowed: true } | { allowed: false, retryAfterMs: number } {
  const active = buckets.filter((b) => b.limit > 0 && b.cost > 0)
  if (active.length === 0) return { allowed: true }
  // 先清理各桶过期事件，再逐桶判定（判定与扣减同段完成）
  let retryAfterMs = 0
  for (const b of active) {
    sql.exec('DELETE FROM tool_quota_events WHERE bucket = ? AND ts <= ?', b.bucket, now - b.windowMs)
    const rows = sql.exec<{ ts: number; cost: number }>(
      'SELECT ts, cost FROM tool_quota_events WHERE bucket = ? ORDER BY ts ASC',
      b.bucket,
    )
    const used = rows.reduce((sum, r) => sum + r.cost, 0)
    if (used + b.cost > b.limit) {
      // 等到足够多的旧事件过期：从最旧开始累计释放量
      let freed = 0
      let wait = b.windowMs
      for (const r of rows) {
        freed += r.cost
        if (used - freed + b.cost <= b.limit) {
          wait = Math.max(0, r.ts + b.windowMs - now)
          break
        }
      }
      retryAfterMs = Math.max(retryAfterMs, wait)
    }
  }
  if (retryAfterMs > 0) return { allowed: false, retryAfterMs }
  for (const b of active) {
    sql.exec('INSERT INTO tool_quota_events (bucket, ts, cost) VALUES (?, ?, ?)', b.bucket, now, b.cost)
  }
  return { allowed: true }
}

/**
 * 取一次工具调用配额（单桶兼容入口）。**同步**读改写，无 await。
 */
export function takeToolQuotaRow(
  sql: SqlLike,
  now: number,
  limit: number,
  windowMs: number,
): { allowed: true } | { allowed: false, retryAfterMs: number } {
  return takeToolQuotas(sql, now, [{ bucket: 'all', limit, windowMs, cost: 1 }])
}

/**
 * 工具并发租约：同一租户同时最多 N 个高成本工具在跑。
 *
 * 限速挡不住并发（40 次可以同一瞬间全打进来），租约挡并发；
 * 带过期，持有者崩溃/被回收后自动释放，不会永久锁死。
 */
export function acquireToolLease(
  sql: SqlLike,
  bucket: string,
  limit: number,
  now: number,
  ttlMs: number,
): string | undefined {
  sql.exec('DELETE FROM tool_leases WHERE bucket = ? AND expires_at <= ?', bucket, now)
  const rows = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM tool_leases WHERE bucket = ?', bucket)
  if ((rows[0]?.n ?? 0) >= limit) return undefined
  const id = crypto.randomUUID()
  sql.exec('INSERT INTO tool_leases (id, bucket, expires_at) VALUES (?, ?, ?)', id, bucket, now + ttlMs)
  return id
}

/** 释放工具并发租约（只删自己那把）。 */
export function releaseToolLease(sql: SqlLike, id: string): void {
  sql.exec('DELETE FROM tool_leases WHERE id = ?', id)
}

export function countLiveConversations(sql: SqlLike): number {
  const row = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM conversations WHERE deleted_at = 0')[0]
  return row?.n ?? 0
}

/**
 * 淘汰最旧的会话直到总数 ≤ `limit`（保留最近的）。
 *
 * ⚠️ 为什么要上限：Free 计划 DO 存储 5 GB，但**行写入**是 100,000/天。
 * 单用户的会话数不设上限，长期运行会把存储慢满。淘汰只删**最旧的**，
 * 且返回被删的会话 id（调用方写日志，不静默）。
 */
export function evictOldest(sql: SqlLike, limit: number): string[] {
  const live = countLiveConversations(sql)
  if (live <= limit) return []
  const excess = live - limit
  const victims = sql.exec<{ id: string }>(
    `SELECT id FROM conversations WHERE deleted_at = 0 ORDER BY updated_at ASC LIMIT ?`,
    excess,
  ).map((row) => row.id)
  for (const id of victims) purgeConversation(sql, id)
  return victims
}

/**
 * 本分区消息数据的总字节数（含软删除的会话）。
 *
 * ⚠️ 统计的是**全部**行，不是「存活会话」——因为存储占用与可见性无关：
 * 被软删除的会话仍然占着字节（见 {@link purgeSoftDeleted}）。
 */
/**
 * 本分区消息 payload 的**真实 UTF-8 字节数**（正文、思考、工具调用与工具结果）。
 *
 * 会话标题属于可变元数据，不计入消息配额；这样标题不会随消息条数被重复累计，
 * 且追加消息的预检口径与落库后的统计口径完全一致。
 *
 * ## 🔴 必须 `CAST(... AS BLOB)`（真实缺陷，2026-12-14 审查 P2）
 *
 * SQLite 的 `length(TEXT)` 返回**字符数**，不是字节数。
 * 中文一个字 3 字节、Emoji 4 字节，所以 `length(content)` 会把用量
 * **低估 3–4 倍** —— 一个「看起来 200 MB」的分区实际可能已经 600 MB+。
 *
 * ⇒ 用 `length(CAST(x AS BLOB))` 取真实字节数（SQLite 的 blob length 是字节）。
 */
export function totalMessageBytes(sql: SqlLike): number {
  const row = sql.exec<{ n: number }>(
    `SELECT COALESCE(SUM(
       length(CAST(content AS BLOB))
       + length(CAST(reasoning AS BLOB))
       + length(CAST(tool_calls AS BLOB))
       + length(CAST(tool_results AS BLOB))
     ), 0) AS n
     FROM messages`,
  )[0]
  return row?.n ?? 0
}

/** 单条内容的真实 UTF-8 字节数（用于「写入前预判」）。 */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

/**
 * 按**总字节**淘汰最旧的存活会话，直到总量 ≤ `maxBytes`。
 *
 * ## 🔴 为什么必须有（2026-12-14 要求 P2）
 *
 * 原实现只限「会话条数」（500）与「每会话消息数」（5000）。
 * 但一次对话可以带 100 KB 正文 + 20 万字符工具载荷：
 *
 * ```
 * 500 会话 × 1 MB ≈ 500 MB / 租户
 * ```
 *
 * 而 Free 计划的 **DO 存储是账户级共享的 5 GB** ——
 * 一个租户就能把别人（以及账号池）的额度吃满。
 *
 * ⚠️ 淘汰只删**最旧的存活**会话，且必须**返回被删 id** 供调用方记录：
 * 静默删用户数据是本项目明令禁止的形态。
 */
export function evictByBytes(sql: SqlLike, maxBytes: number): string[] {
  if (maxBytes <= 0) return []
  let bytes = totalMessageBytes(sql)
  if (bytes <= maxBytes) return []
  const victims: string[] = []
  // 逐批取最旧的存活会话，累积到够为止（避免一次查出几千行）
  for (;;) {
    if (bytes <= maxBytes) break
    const next = sql.exec<{ id: string }>(
      `SELECT id FROM conversations WHERE deleted_at = 0 ORDER BY updated_at ASC LIMIT 1`,
    )[0]
    if (next === undefined) break
    const before = totalMessageBytes(sql)
    purgeConversation(sql, next.id)
    const after = totalMessageBytes(sql)
    victims.push(next.id)
    // ⚠️ 若删一个会话后字节数没有下降（例如它本来就没有消息），
    // 继续循环会变成死循环 ⇒ 用「删了但没变」作为终止条件。
    if (after >= before) continue
    bytes = after
  }
  return victims
}

/**
 * 回收**软删除**的会话（物理清除）。
 *
 * ## 🔴 为什么必须有（2026-12-14 要求 P2）
 *
 * `deleteConversation` 只写 `deleted_at`（软删除），而 `purgeConversation`
 * 只在「会话数超上限」时被调用 —— 那个候选集是 `deleted_at = 0`。
 * 于是用户「删掉」的会话**永远不会被回收**：列表里看不见，字节却一直占着。
 *
 * ⇒ 超过保留期（`retentionMs`）的软删除记录必须被物理清除。
 *
 * @returns 被物理删除的会话 id（供调用方记日志）
 */
export function purgeSoftDeleted(sql: SqlLike, now: number, retentionMs: number): string[] {
  if (retentionMs <= 0) return []
  const victims = sql.exec<{ id: string }>(
    `SELECT id FROM conversations WHERE deleted_at <> 0 AND deleted_at <= ? LIMIT 200`,
    now - retentionMs,
  ).map((row) => row.id)
  for (const id of victims) purgeConversation(sql, id)
  return victims
}

// ─────────────────────────── 行映射 ───────────────────────────

/** 数据库原始行（snake_case）。 */
interface RawConversation {
  id: string
  title: string
  model: string
  params: string
  created_at: number
  updated_at: number
  message_count: number
}

/** 数据库原始行（消息）。 */
interface RawMessage {
  id: string
  conversation_id: string
  seq: number
  role: string
  content: string
  reasoning: string
  status: string
  model: string
  created_at: number
  client_token: string
  tool_calls: string
  tool_results: string
}

function mapConversation(row: RawConversation): ConversationRow {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    params: typeof row.params === 'string' ? row.params : '{}',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
  }
}

function mapMessage(row: RawMessage): MessageRow {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    reasoning: row.reasoning,
    status: row.status,
    model: row.model,
    createdAt: row.created_at,
    clientToken: row.client_token,
    // ⚠️ 旧数据（加列之前写入的行）这两列是 `NULL` 或缺失 —— 必须回落成 `[]`，
    // 否则前端 `JSON.parse(undefined)` 会抛错，整个会话打不开。
    toolCalls: typeof row.tool_calls === 'string' && row.tool_calls !== '' ? row.tool_calls : '[]',
    toolResults: typeof row.tool_results === 'string' && row.tool_results !== '' ? row.tool_results : '[]',
  }
}
