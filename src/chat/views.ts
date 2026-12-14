/**
 * 会话 / 消息的**视图类型**（对外形状）。
 *
 * ## 为什么单独一个文件
 *
 * 2026-12-14：`MessageView` 原本定义在 `ChatStoreDO.ts` 里。而
 * `chat/append.ts`（共享写入逻辑）需要它 —— 但那个模块**不能** import DO，
 * 否则测试在 node 里加载时会被 `cloudflare:workers` 拖死。
 *
 * ⇒ 视图类型属于「公共类型」，放进 `types.ts`。DO 与共享模块都从这里引。
 */

/** 对外的一条消息。 */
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

/** 对外的一次会话。 */
export interface ConversationView {
  id: string
  title: string
  model: string
  params: Record<string, number>
  createdAt: number
  updatedAt: number
  messageCount: number
}