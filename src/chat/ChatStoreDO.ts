/**
 * ChatStore Durable Object：**每个子 API Key 一个实例**，存放该用户全部聊天记录。
 *
 * ## 为什么是「每个子密钥一个 DO」
 *
 * DO 的实例名就是**天然的隔离边界**：实例之间不共享 storage，也无法跨实例查询。
 * ⇒ 数据隔离由**运行时**保证，而不是靠每条 SQL 都记得加 `WHERE tenant = ?`。
 * 后者只要漏一处就是越权读，而这种漏在长期维护里几乎必然发生。
 *
 * 实例名由 `chat/tenant.ts` 的 HMAC 派生，原文密钥不出现在 DO 名里。
 *
 * ## 为什么 DO 不做上游请求
 *
 * 沿用 `AccountPoolDO` 的分层纪律（AGENTS.md §4.2）：DO 只管状态，
 * 上游 `fetch` 由 Worker 发起。对话本身走既有的
 * `handleChatCompletions`（`/v1/chat/completions` 的同一份实现），
 * 聊天应用**不新增任何供应商链路**。
 *
 * ## 10ms CPU 纪律
 *
 * 每个方法只做**一次** SQLite 往返 + 少量 JSON 拼装。
 * 分页一律在 SQL 里做，绝不把整个会话读进内存再切。
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env.js'
import { type MessageRow, migrateChat, type SqlLike } from './sql.js'
import { doSqlAdapter } from './sql-adapter.js'
// ⚠️ 用 `sql` 前缀别名导入：本类有同名的**方法**（`appendMessage` / `listMessages` …）。
// 虽在方法体里裸名解析到的是 import（类方法必须经 `this.` 访问），
// 但同名共存极易读错，故一律加前缀。
import {
  appendMessage as sqlAppendMessage,
  countLiveConversations,
  evictByBytes,
  evictOldest,
  purgeSoftDeleted,
  takeToolQuotaRow,
  insertConversation,
  listConversations as sqlListConversations,
  listMessages as sqlListMessages,
  purgeConversation,
  readConversation,
  readMessage,
  softDeleteConversation,
  truncateFromMessage as sqlTruncateFromMessage,
  updateConversation as sqlUpdateConversation,
} from './sql.js'
import {
  MAX_CONVERSATIONS,
  MAX_MESSAGES_PER_CONVERSATION,
  MAX_TENANT_MESSAGE_BYTES,
  SOFT_DELETE_RETENTION_MS,
} from './types.js'

/** 一次会话创建请求。 */
export interface CreateConversationInput {
  id: string
  title?: string
  model: string
  params: Record<string, number>
  now: number
}

/** 会话视图（返回给前端的形状，**字段名是 camelCase**）。 */
export interface ConversationView {
  id: string
  title: string
  model: string
  params: Record<string, number>
  createdAt: number
  updatedAt: number
  messageCount: number
  /** 最后一条消息的前 200 字（列表预览）。 */
  snippet?: string
}

/** 消息视图。 */
export interface MessageView {
  id: string
  /** 会话内的稳定序号（分页游标；同一毫秒插入也不会撞）。 */
  seq: number
  role: string
  content: string
  reasoning: string
  status: string
  model: string
  createdAt: number
  /**
   * 工具调用（已解析成数组，`[]` = 无）。
   *
   * ⚠️ 这里**解析成数组**而不是把 JSON 字符串透给前端：
   * 前端要拿它重放上下文（`role: assistant` + `tool_calls`）与画卡片，
   * 两处都得 parse —— 让每个调用方各写一遍是重复且容易漏。
   * 解析失败回落 `[]`（脏数据不该让整个会话打不开）。
   */
  toolCalls: unknown[]
  /** 工具执行结果（已解析成数组）。 */
  toolResults: unknown[]
}

/** 把数据库里的 JSON 文本安全解析成数组。 */
function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 单条工具结果/调用的最大字符数（落库前夹一道，防单行超 2 MB）。 */
const MAX_TOOL_PAYLOAD_CHARS = 20_000

/**
 * 裁剪工具载荷（调用或结果）到安全体积。
 *
 * ⚠️ 为什么要在这里再夹一道（前端已经限过 4000 字符/条）：
 * 一轮可能有**多个**工具调用，且 `arguments` 也可能很长。
 * DO 的单行有 2 MB 上限，撞上会**写入失败**（而不是截断）——
 * 那会让整条消息存不进去，用户看到「未保存」却不知道为什么。
 */
function trimToolPayload(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  const out: unknown[] = []
  for (const item of value) {
    const text = JSON.stringify(item) ?? 'null'
    if (text.length > MAX_TOOL_PAYLOAD_CHARS) {
      /*
       * 🔴 **截断必须保住「配对字段」**（真实缺陷，2026-12-13）。
       *
       * 原实现把整项替换成 `{truncated, note, preview}`，于是
       * `id` / `name` / `role` / `tool_call_id` **全部丢失**。
       *
       * `buildContext` 回放历史时，`assistant.tool_calls` 里每个调用都要有
       * 对应的 `role:"tool"` 结果（按 `tool_call_id` 配对），而上游对
       * 「tool_calls 与 tool_results 对不上」是**硬拒绝**的
       * （AGENTS.md 记过 `tool call and result not match` 那条真实报错）。
       *
       * ⇒ 被截断的那一项仍要携带配对字段与 `name`，只把**大字段**换成预览。
       * 未知形状才退回旧行为（避免把非对象塞出奇怪结构）。
       */
      const record = item !== null && typeof item === 'object' && !Array.isArray(item)
        ? item as Record<string, unknown>
        : undefined
      if (record !== undefined) {
        const kept: Record<string, unknown> = {}
        // ① 配对与识别所需的字段：**原样保留**
        for (const key of ['id', 'tool_call_id', 'name', 'role', 'type', 'ok', 'status'] as const) {
          if (record[key] !== undefined) kept[key] = record[key]
        }
        // ② 大字段换成预览（保持仍是字符串，Schema 不变）
        const preview = text.slice(0, MAX_TOOL_PAYLOAD_CHARS)
        if (typeof record.arguments === 'string') {
          kept.arguments = JSON.stringify({ truncated: true, note: `参数过长已截断（原 ${text.length} 字符）`, preview })
        } else if (record.content !== undefined) {
          kept.content = `[工具结果过长已截断（原 ${text.length} 字符）] ${preview}`
        } else {
          kept.truncated = true
          kept.note = `工具载荷过长已截断（原 ${text.length} 字符）`
          kept.preview = preview
        }
        out.push(kept)
        continue
      }
      out.push({ truncated: true, note: `工具载荷过长已截断（原 ${text.length} 字符）`, preview: text.slice(0, MAX_TOOL_PAYLOAD_CHARS) })
      continue
    }
    out.push(item)
  }
  return out
}

/**
 * 把 `params` 的 JSON 字符串解析成对象。
 *
 * ⚠️ 解析失败返回 `{}` 而不是抛错：`params` 只影响「默认温度」这类**可选**行为，
 * 一条脏数据不该让整个会话打不开（与 `listAccounts` 跳过损坏条目的取舍一致）。
 */
function parseParams(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

function toView(row: {
  id: string
  title: string
  model: string
  params: string
  createdAt: number
  updatedAt: number
  messageCount: number
}, snippet?: string): ConversationView {
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    params: parseParams(row.params),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    messageCount: row.messageCount,
    ...(snippet === undefined ? {} : { snippet }),
  }
}

function messageView(row: MessageRow): MessageView {
  return {
    id: row.id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    reasoning: row.reasoning,
    status: row.status,
    model: row.model,
    createdAt: row.createdAt,
    toolCalls: parseJsonArray(row.toolCalls),
    toolResults: parseJsonArray(row.toolResults),
  }
}

export class ChatStoreDO extends DurableObject<Env> {
  /** SQL 适配器（构造时建好，避免每个方法都包一层）。 */
  private sql: SqlLike

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = doSqlAdapter(ctx.storage.sql)
    // ⚠️ 建表必须在放行任何请求**之前**完成，否则首次调用会撞上不存在的表
    //（与 AccountPoolDO / TaskRunnerDO 同一做法）。
    ctx.blockConcurrencyWhile(async () => {
      migrateChat(this.sql)
    })
  }

  // ─────────────────────────── 状态 ───────────────────────────

  /**
   * 本分区的基本统计（前端用来判断「是否第一次使用」）。
   *
   * ⚠️ 不返回任何密钥相关信息 —— 这不是「租户信息」，只是计数。
   */
  async stats(): Promise<{ conversations: number }> {
    return { conversations: countLiveConversations(this.sql) }
  }

  /**
   * 工具调用的**速率限制**（每分区滑动窗口）。
   *
   * ## 🔴 为什么必须用同步 SQLite 读改写（真实缺陷，2026-12-14 线上实测）
   *
   * 前两版都不работа：
   * 1. **类字段**（`this.toolWindow`）：Cloudflare 会驱逐空闲 DO 实例，
   *    字段随实例消失 —— 线上连续 46 次调用**一次 429 都没有**，
   *    限制形同虚设。
   * 2. **`storage.get` + `storage.put`**：中间有 `await` 会让出执行权，
   *    并发请求可能读到同一个旧值 ⇒ 都放行 ⇒ 少算。
   *
   * ⇒ 用 SQLite：`exec` 同步、DO 单线程、两条语句间无 `await`
   *   ⇒ 读改写在事件循环层面不可能被打断。
   *
   * ⚠️ 「看起来有限制、实际没有」比没有限制**更糟** —— 它会让审查者
   *   以为这条唯一的出站通道已经被约束住了。
   */

  async takeToolQuota(
    now: number,
    limit: number,
    windowMs: number,
  ): Promise<{ allowed: true } | { allowed: false, retryAfterMs: number }> {
    return takeToolQuotaRow(this.sql, now, limit, windowMs)
  }

  // ─────────────────────────── 会话 ───────────────────────────

  /**
   * 建会话。
   *
   * ⚠️ 已存在同 id 时**返回既有的那条**（`created: false`），不覆盖 ——
   * 覆盖会把用户后来的改名/换模型冲掉。调用方（路由层）用这个标志决定 201 还是 200。
   */
  async createConversation(input: CreateConversationInput): Promise<{ conversation: ConversationView; created: boolean }> {
    const created = insertConversation(this.sql, {
      id: input.id,
      title: input.title ?? '新对话',
      model: input.model,
      params: JSON.stringify(input.params),
      now: input.now,
    })
    // ⚠️ 超出上限时淘汰**最旧的**，并如实返回被淘汰的 id。
    // 静默丢弃是最糟的形态：用户会发现聊天记录莫名消失，却没有任何线索。
    const evicted = created ? evictOldest(this.sql, MAX_CONVERSATIONS) : []
    if (evicted.length > 0) {
      // ⚠️ 不静默：淘汰是**有损**操作，日志是唯一的事后线索。
      console.warn(`[chat] 会话数超上限（${MAX_CONVERSATIONS}），已淘汰最旧的 ${evicted.length} 个：${evicted.join(', ')}`)
    }
    /*
     * ⚠️ **总字节上限**必须在条数上限之后再判一次：条数没超、但内容很大
     *（长对话 + 工具输出）时，只有这一道能拦住存储膨胀。
     * 见 `MAX_TENANT_MESSAGE_BYTES` 的说明。
     */
    const evictedByBytes = created ? evictByBytes(this.sql, MAX_TENANT_MESSAGE_BYTES) : []
    if (evictedByBytes.length > 0) {
      console.warn(
        `[chat] 分区总字节超上限（${MAX_TENANT_MESSAGE_BYTES}），已淘汰最旧的 `
          + `${evictedByBytes.length} 个会话：${evictedByBytes.join(', ')}`,
      )
    }
    /*
     * 🔴 **顺带回收过期软删除**（2026-12-14 要求 P2）：`deleteConversation`
     * 只写 `deleted_at`，而 `purgeConversation` 原先只在「会话数超上限」时
     * 被调用 —— 那个候选集是 `deleted_at = 0`。于是用户「删掉」的会话
     * **永远不会被回收**：列表里看不见，字节却一直占着。
     */
    if (created) {
      const purged = purgeSoftDeleted(this.sql, input.now, SOFT_DELETE_RETENTION_MS)
      if (purged.length > 0) {
        console.log(`[chat] 已回收超保留期的软删除会话 ${purged.length} 个`)
      }
    }
    const existing = readConversation(this.sql, input.id)
    if (existing === undefined) {
      // 只有一种可能：刚创建就被自己淘汰（上限设成 0 之类的极端配置）。
      // 明确抛错，不要让调用方拿到一个 200 + 空对象。
      throw new Error('会话创建失败：创建后立即被淘汰（MAX_CONVERSATIONS 配置过低）')
    }
    return { conversation: toView(existing), created }
  }

  /** 读单个会话。不存在（或已软删除）返回 `undefined`。 */
  async getConversation(id: string): Promise<ConversationView | undefined> {
    const row = readConversation(this.sql, id)
    return row === undefined ? undefined : toView(row)
  }

  /**
   * 列会话（游标分页 + 搜索）。
   *
   * @param before 上一页最后一条的 `updatedAt`；`0` = 第一页
   */
  async listConversations(options: {
    query: string
    before: number
    beforeId: string
    limit: number
  }): Promise<{ conversations: ConversationView[]; nextCursor: { before: number; beforeId: string } | undefined }> {
    const rows = sqlListConversations(this.sql, options)
    const last = rows[rows.length - 1]
    return {
      conversations: rows.map((row) => toView(row)),
      // ⚠️ 只有**取满一页**时才给游标：不足一页说明到底了，
      // 再给游标会让前端多打一次必然为空的请求。
      nextCursor: rows.length < options.limit || last === undefined
        ? undefined
        : { before: last.updatedAt, beforeId: last.id },
    }
  }

  /**
   * 改会话（标题 / 模型 / 参数）。
   *
   * @returns 改后的会话；不存在返回 `undefined`（调用方给 404）。
   */
  async updateConversation(
    id: string,
    patch: { title?: string; model?: string; params?: Record<string, number> },
    now: number,
  ): Promise<ConversationView | undefined> {
    const ok = sqlUpdateConversation(this.sql, id, {
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.model === undefined ? {} : { model: patch.model }),
      ...(patch.params === undefined ? {} : { params: JSON.stringify(patch.params) }),
    }, now)
    if (!ok) return undefined
    const row = readConversation(this.sql, id)
    return row === undefined ? undefined : toView(row)
  }

  /**
   * 删除会话（软删除）。
   *
   * @returns 是否删掉了一个**存在且未删除**的会话 —— `false` 时调用方必须给 404。
   */
  async deleteConversation(id: string, now: number): Promise<boolean> {
    return softDeleteConversation(this.sql, id, now)
  }

  /** 物理清空（面板/运维用；当前 UI 不暴露，留着是为了「真删干净」的需求）。 */
  async purgeConversation(id: string): Promise<void> {
    purgeConversation(this.sql, id)
  }

  // ─────────────────────────── 消息 ───────────────────────────

  /** 读消息（尾部优先分页）。 */
  async listMessages(
    conversationId: string,
    options: { before: number; limit: number },
  ): Promise<{ messages: MessageView[]; hasMore: boolean } | undefined> {
    // ⚠️ 先确认会话存在且未删除：否则「读别人的会话 id」会拿到
    // 空数组（看着像「这个会话没有消息」），而不是明确的 404。
    const conversation = readConversation(this.sql, conversationId)
    if (conversation === undefined) return undefined
    const page = sqlListMessages(this.sql, conversationId, options)
    return { messages: page.messages.map(messageView), hasMore: page.hasMore }
  }

  /**
   * 追加消息（幂等）。
   *
   * @param input.clientToken 前端生成的幂等键；空串 = 不做幂等
   * @returns `created: false` 表示命中了已有消息（重复提交）
   *          `undefined` 表示会话不存在或已达消息数上限
   */
  async appendMessage(input: {
    conversationId: string
    id: string
    role: string
    content: string
    reasoning: string
    status: string
    model: string
    now: number
    clientToken: string
    /** 工具调用（数组；会被 JSON 序列化后落库）。 */
    toolCalls?: unknown[]
    /** 工具执行结果（数组）。 */
    toolResults?: unknown[]
  }): Promise<{ message: MessageView; created: boolean; messageCount: number } | undefined> {
    const conversation = readConversation(this.sql, input.conversationId)
    if (conversation === undefined) return undefined

    // ⚠️ 上限判定要**先于**插入，且幂等命中**不受上限限制** ——
    // 否则「会话已满」时连重复提交都存不进去，用户会以为消息丢了。
    const existingToken = input.clientToken === ''
      ? undefined
      : readMessageByToken(this.sql, input.conversationId, input.clientToken)
    if (existingToken !== undefined) {
      return { message: existingToken, created: false, messageCount: conversation.messageCount }
    }
    if (conversation.messageCount >= MAX_MESSAGES_PER_CONVERSATION) return undefined

    const result = sqlAppendMessage(this.sql, {
      id: input.id,
      conversationId: input.conversationId,
      role: input.role,
      content: input.content,
      reasoning: input.reasoning,
      status: input.status,
      model: input.model,
      createdAt: input.now,
      clientToken: input.clientToken,
      // ⚠️ 限长：工具结果可能很大（虽然前端已限 4000 字符/条），
      // 而这里落的是**整轮**的全部结果。DO 的单行有 2 MB 上限，
      // 真撞上会写入失败 —— 故在入口再夹一道。
      toolCalls: JSON.stringify(trimToolPayload(input.toolCalls)),
      toolResults: JSON.stringify(trimToolPayload(input.toolResults)),
    })
    if (result === undefined) return undefined
    const after = readConversation(this.sql, input.conversationId)
    return {
      message: messageView(result.message),
      created: result.created,
      messageCount: after?.messageCount ?? conversation.messageCount,
    }
  }

  /**
   * 截断：删掉某条消息**及其之后**的全部消息（「重新生成」用）。
   *
   * @returns 被删掉的条数；会话或消息不存在返回 `undefined`
   */
  async truncateFromMessage(conversationId: string, messageId: string, now: number): Promise<number | undefined> {
    const conversation = readConversation(this.sql, conversationId)
    if (conversation === undefined) return undefined
    const target = readMessage(this.sql, conversationId, messageId)
    if (target === undefined) return undefined
    return sqlTruncateFromMessage(this.sql, conversationId, messageId, now)
  }
}

/** 按幂等令牌查消息（`appendMessage` 的预检用）。 */
function readMessageByToken(sql: SqlLike, conversationId: string, clientToken: string): MessageView | undefined {
  const rows = sql.exec<{
    id: string
    seq: number
    role: string
    content: string
    reasoning: string
    status: string
    model: string
    created_at: number
    tool_calls: string
    tool_results: string
  }>(
    `SELECT id, seq, role, content, reasoning, status, model, created_at, tool_calls, tool_results
       FROM messages WHERE conversation_id = ? AND client_token = ?`,
    conversationId,
    clientToken,
  )
  const row = rows[0]
  if (row === undefined) return undefined
  return {
    id: row.id,
    seq: row.seq,
    role: row.role,
    content: row.content,
    reasoning: row.reasoning,
    status: row.status,
    model: row.model,
    createdAt: row.created_at,
    toolCalls: parseJsonArray(row.tool_calls),
    toolResults: parseJsonArray(row.tool_results),
  }
}
