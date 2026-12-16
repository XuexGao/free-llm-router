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
import type { ConversationView, MessageView } from './views.js'
import { type AppendOutcome, appendMessageWithQuota, trimToolPayload } from './append.js'
import { doSqlAdapter } from './sql-adapter.js'
// ⚠️ 用 `sql` 前缀别名导入：本类有同名的**方法**（`appendMessage` / `listMessages` …）。
// 虽在方法体里裸名解析到的是 import（类方法必须经 `this.` 访问），
// 但同名共存极易读错，故一律加前缀。
import {
  appendMessage as sqlAppendMessage,
  countLiveConversations,
  purgeSoftDeleted,
  acquireToolLease,
  releaseToolLease,
  takeToolQuotaRow,
  takeToolQuotas,
  type ToolQuotaBucket,
  totalMessageBytes,
  insertConversation,
  listConversations as sqlListConversations,
  listMessages as sqlListMessages,
  purgeConversation,
  readConversation,
  readMessage,
  readMessageByToken,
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

/** 消息视图。 */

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

/**
 * 容量类拒绝（不是内部故障，是**可解释的配额结果**）。
 *
 * ⚠️ 用专门的错误类型而不是普通 `Error`：路由层要能把它翻成 507，
 * 而不是落进「所有可用账号均失败」那类含糊的 502。
 */
export class ChatCapacityError extends Error {
  readonly reason: 'conversation_count' | 'storage_quota'
  constructor(reason: 'conversation_count' | 'storage_quota') {
    super(`chat capacity exceeded: ${reason}`)
    this.name = 'ChatCapacityError'
    this.reason = reason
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

  /** 多桶滑动窗口限速（总量桶 + 高成本桶原子一起扣）。 */
  async takeToolQuotas(
    now: number,
    buckets: ToolQuotaBucket[],
  ): Promise<{ allowed: true } | { allowed: false, retryAfterMs: number }> {
    return takeToolQuotas(this.sql, now, buckets)
  }

  /** 高成本工具并发租约（限速挡不住同一瞬间的并发洪泛）。 */
  async acquireToolLease(bucket: string, limit: number, ttlMs: number): Promise<string | undefined> {
    return acquireToolLease(this.sql, bucket, limit, Date.now(), ttlMs)
  }

  /** 释放工具并发租约。 */
  async releaseToolLease(id: string): Promise<void> {
    releaseToolLease(this.sql, id)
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
    /*
     * 🔴 **不再静默删除历史会话**（2026-12-14 审查 P2）。
     *
     * 原实现在会话数超 `MAX_CONVERSATIONS` 时**自动淘汰最旧的会话**，
     * 只打一条 `console.warn`。审查明确指出：
     * 「不要只写日志就认为用户已经知情」「不允许无提示地删除用户聊天记录」。
     *
     * ⇒ 改为**拒绝新建**并返回可解释的原因：让用户自己决定删哪个会话。
     *   `console.warn` 保留（它是运维线索），但**不再是唯一通知渠道** ——
     *   路由层会把 `overCapacity` 原样回给前端显示。
     *
     * ⚠️ 已存在的旧会话不会被这次改动删除；只是「新建」会被挡住。
     */
    if (created && countLiveConversations(this.sql) > MAX_CONVERSATIONS) {
      // 把刚插入的这条撤掉，保证「拒绝」是原子的（不留一个半成品会话）
      purgeConversation(this.sql, input.id)
      console.warn(`[chat] 会话数超上限（${MAX_CONVERSATIONS}），已拒绝新建（不删除任何已有会话）`)
      throw new ChatCapacityError('conversation_count')
    }
    /*
     * ⚠️ 总字节同理：**不淘汰**，只在超限时把状态回给路由层。
     * 写入阶段（`appendMessageWithQuota`）会直接拒绝新消息；
     * 这里只在「已经超了」时保持可见，让 API 能提示用户清理。
     */
    const usedBytes = created ? totalMessageBytes(this.sql) : 0
    const overCapacity = created && MAX_TENANT_MESSAGE_BYTES > 0 && usedBytes > MAX_TENANT_MESSAGE_BYTES
    if (overCapacity) {
      console.warn(
        `[chat] 分区总字节已超上限（${usedBytes}/${MAX_TENANT_MESSAGE_BYTES}），`
          + '新建的消息会被拒绝；未删除任何历史会话',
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
  }): Promise<AppendOutcome> {
    /*
     * 🔴 **写入逻辑已抽到 `chat/append.ts`**（2026-12-14 审查 P2）。
     *
     * 两个原因：
     * 1. 配额必须在**每次写入**时检查，而不是只在建会话时 ——
     *    否则在已有会话里持续发消息可以绕过总字节上限；
     * 2. 测试必须能调用**同一份生产代码**，而不是在测试里复刻一套算法。
     *
     * ⚠️ 本方法只做「DO 侧的视图转换（`messageView`）」，判断逻辑全在共享函数里。
     */
    const outcome = appendMessageWithQuota(this.sql, input)
    if (outcome === undefined) return undefined
    if (outcome.ok !== true) return outcome
    return {
      ok: true,
      // ⚠️ ppendMessageWithQuota 已返回视图（含解析后的工具字段），不再二次转换
      message: outcome.message,
      created: outcome.created,
      messageCount: outcome.messageCount,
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
