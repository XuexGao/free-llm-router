/**
 * 消息写入的**共享实现**（配额 + 限长 + 幂等）。
 *
 * ## 🔴 为什么单独抽一个模块（不是纯重构）
 *
 * 2026-12-14 审查指出两点：
 *
 * 1. **`appendMessage` 不受存储配额约束** —— 原实现只在
 *    `createConversation` 里跑 `evictByBytes`，于是在一个**已存在**的会话里
 *    持续发消息，配额永远不被检查。
 * 2. **测试没有测生产代码** —— 测试里自己复刻了一套算法，
 *    「测试全绿」不能证明生产逻辑正确。
 *
 * ⇒ 把「写入 + 配额 + 限长 + 幂等」收进这一个**纯函数**：
 *    - `ChatStoreDO.appendMessage` 调它；
 *    - 测试也调它。
 *   两边跑的是同一份代码，测试才有意义。
 *
 * ⚠️ 本模块**只依赖** `sql.ts` 与 `types.ts`，不 import DO / cloudflare 运行时 ——
 * 否则测试无法在 node 里加载它。
 */

import {
  type MessageRow,
  type SqlLike,
  appendMessage as sqlAppendMessage,
  readConversation,
  totalMessageBytes,
  utf8ByteLength,
} from './sql.js'
import type { MessageView } from './views.js'

/** 把数据库里的 JSON 文本安全解析成数组。 */
function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 数据库行 → 对外视图（解析工具字段的 JSON）。 */
export function messageView(row: MessageRow): MessageView {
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
 * 按 `client_token` 查一条已存在的消息（幂等判定用）。
 *
 * ⚠️ 从 `ChatStoreDO` 搬到这里：幂等检查是**写入逻辑的一部分**，
 * 必须与写入在同一处，否则「测试调共享函数」时会缺这一段。
 */
export function readMessageByToken(
  sql: SqlLike,
  conversationId: string,
  clientToken: string,
): MessageRow | undefined {
  return sql.exec<MessageRow>(
    `SELECT id, seq, role, content, reasoning, status, model, created_at, client_token, tool_calls, tool_results
       FROM messages WHERE conversation_id = ? AND client_token = ?`,
    conversationId,
    clientToken,
  )[0]
}
import { MAX_MESSAGES_PER_CONVERSATION, MAX_TENANT_MESSAGE_BYTES } from './types.js'

/** 单条工具载荷（调用或结果）的字符上限（超出则截断并保留配对字段）。 */
export const MAX_TOOL_PAYLOAD_CHARS = 20_000

/**
 * 截断过大的工具载荷，**但保住配对字段**。
 *
 * 配对字段（`id` / `tool_call_id` / `name` / `role`）必须保留：
 * 回放历史时 `assistant.tool_calls` 与 `role:"tool"` 结果靠 `tool_call_id`
 * 配对，对不上上游会**硬拒绝**（`tool call and result not match`）。
 */
export function trimToolPayload(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []
  const out: unknown[] = []
  for (const item of value) {
    const text = JSON.stringify(item) ?? 'null'
    if (text.length <= MAX_TOOL_PAYLOAD_CHARS) {
      out.push(item)
      continue
    }
    const record = item !== null && typeof item === 'object' && !Array.isArray(item)
      ? item as Record<string, unknown>
      : undefined
    if (record === undefined) {
      out.push({
        truncated: true,
        note: `工具载荷过长已截断（原 ${text.length} 字符）`,
        preview: text.slice(0, MAX_TOOL_PAYLOAD_CHARS),
      })
      continue
    }
    const kept: Record<string, unknown> = {}
    for (const key of ['id', 'tool_call_id', 'name', 'role', 'type', 'ok', 'status'] as const) {
      if (record[key] !== undefined) kept[key] = record[key]
    }
    const preview = text.slice(0, MAX_TOOL_PAYLOAD_CHARS)
    if (typeof record.arguments === 'string') {
      kept.arguments = JSON.stringify({
        truncated: true,
        note: `参数过长已截断（原 ${text.length} 字符）`,
        preview,
      })
    } else if (record.content !== undefined) {
      kept.content = `[工具结果过长已截断（原 ${text.length} 字符）] ${preview}`
    } else {
      kept.truncated = true
      kept.note = `工具载荷过长已截断（原 ${text.length} 字符）`
      kept.preview = preview
    }
    out.push(kept)
  }
  return out
}

/** 一次写入的输入。 */
export interface AppendInput {
  conversationId: string
  id: string
  role: string
  content: string
  reasoning: string
  status: string
  model: string
  now: number
  clientToken: string
  toolCalls?: unknown[]
  toolResults?: unknown[]
}

/** 写入结果。 */
export type AppendOutcome =
  /** 成功（`created:false` = 幂等命中，早已存过）。 */
  | { ok: true, message: MessageView, created: boolean, messageCount: number }
  /** 会话已达消息数上限。 */
  | { ok: false, reason: 'conversation_too_large' }
  /** 分区总存储配额已满（**拒绝写入，不删除任何历史**）。 */
  | { ok: false, reason: 'storage_quota', usedBytes: number, limitBytes: number }
  /** 会话不存在（或已软删除）。 */
  | undefined

/**
 * 追加一条消息（含配额与限长）。
 *
 * ## 配额语义：**拒绝写入**，不静默删历史
 *
 * 审查明确要求「不要在用户不知情的情况下静默删除聊天记录」。
 * ⇒ 达到配额时返回 `storage_quota`，由路由层翻成**可解释的 507**，
 *   让用户自己决定删哪些会话。**绝不代删。**
 *
 * ## 为什么预算按**真实 UTF-8 字节**
 *
 * 单条消息上限是 10 万**字符**，中文下约 30 万字节。若按字符估算配额，
 * 一个「看起来 160 MB」的分区实际可能已到 500 MB。
 *
 * ## 竞态
 *
 * 本函数**全部同步**（`SqlLike.exec` 同步），且在 DO 的单线程里执行 ——
 * 「读取当前字节数 → 判断 → 插入」之间**没有 `await`** ⇒ 不存在
 * 「两个并发请求都通过检查再各自写入」的窗口。
 *
 * @param sql 已迁移的 SQL 适配器
 * @param input 消息内容
 * @param options 配额覆盖（测试用；生产传默认）
 */
export function appendMessageWithQuota(
  sql: SqlLike,
  input: AppendInput,
  options: {
    maxMessagesPerConversation?: number
    maxTenantBytes?: number
  } = {},
): AppendOutcome {
  const maxMessages = options.maxMessagesPerConversation ?? MAX_MESSAGES_PER_CONVERSATION
  const maxBytes = options.maxTenantBytes ?? MAX_TENANT_MESSAGE_BYTES

  const conversation = readConversation(sql, input.conversationId)
  if (conversation === undefined) return undefined

  // ⚠️ 幂等命中**不受配额限制**：否则「配额满」时连重复提交都存不进去，
  //    用户会以为消息丢了（这条在 2026-12-11 修过一次，别再改回去）。
  const existingToken = input.clientToken === ''
    ? undefined
    : readMessageByToken(sql, input.conversationId, input.clientToken)
  if (existingToken !== undefined) {
    return {
      ok: true,
      message: messageView(existingToken),
      created: false,
      messageCount: conversation.messageCount,
    }
  }

  if (conversation.messageCount >= maxMessages) return { ok: false, reason: 'conversation_too_large' }

  const toolCallsJson = JSON.stringify(trimToolPayload(input.toolCalls))
  const toolResultsJson = JSON.stringify(trimToolPayload(input.toolResults))

  /*
   * 配额预判：先算**这条消息**的真实字节数，再与当前用量相加。
   * ⚠️ 必须按 UTF-8 字节（中文 3 字节、Emoji 4 字节），不是字符数。
   */
  if (maxBytes > 0) {
    const incomingBytes = utf8ByteLength(input.content)
      + utf8ByteLength(input.reasoning)
      + utf8ByteLength(toolCallsJson)
      + utf8ByteLength(toolResultsJson)
    const usedBytes = totalMessageBytes(sql)
    if (usedBytes + incomingBytes > maxBytes) {
      return { ok: false, reason: 'storage_quota', usedBytes, limitBytes: maxBytes }
    }
  }

  const result = sqlAppendMessage(sql, {
    id: input.id,
    conversationId: input.conversationId,
    role: input.role,
    content: input.content,
    reasoning: input.reasoning,
    status: input.status,
    model: input.model,
    createdAt: input.now,
    clientToken: input.clientToken,
    toolCalls: toolCallsJson,
    toolResults: toolResultsJson,
  })
  if (result === undefined) return undefined

  const after = readConversation(sql, input.conversationId)
  return {
    ok: true,
    message: messageView(result.message),
    created: result.created,
    messageCount: after?.messageCount ?? conversation.messageCount,
  }
}