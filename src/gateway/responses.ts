/**
 * **OpenAI Responses API** 出口（`POST /v1/responses`）。
 *
 * ## 为什么要有它
 *
 * 本项目最初只有 `/v1/chat/completions`。而新一代客户端（Codex CLI、以及各家
 * 「只认 Responses」的 agent）**不发** `messages` / `max_tokens`，而是发
 * `input` / `instructions` / `max_output_tokens`，并且只解析 Responses 的
 * SSE 事件（`response.output_text.delta` / `response.output_item.done` /
 * `response.completed`）。协议外壳不同，往里塞 Chat Completions 是塞不进的。
 *
 * 依据：参考实现 `deepseek-harness-codearts/src/openai-gateway/responses.ts:2-16`。
 *
 * ## ⚠️ 两个端点**同时可用**，不做「格式开关」
 *
 * 客户端用哪套协议由它自己请求的 URL 决定。做成互斥开关只会让「另一个协议的
 * 客户端在切换后突然失效」，而网关这边本来就没有任何互斥的理由 ——
 * 两者共用同一份 provider 路由、账号池与图片入站。
 *
 * ## 实现策略：**借用 Chat 路径，只做协议外壳转换**
 *
 * 本模块**不重新实现**选号 / 轮转 / 冷却 / 续期那一整套（那是网关最复杂、
 * 已用真实账号验证过的部分）。做法是：
 *
 * ```
 * Responses 请求  ──toChatBody()──▶  Chat 请求体
 *                                      │
 *                          handleChatCompletions()   ← 复用全部既有能力
 *                                      │
 *              ┌───────────────────────┴───────────────────────┐
 *              ▼                                               ▼
 *   非流式：aggregateSse() → toResponsesObject()      流式：toResponsesSse()
 * ```
 *
 * ⚠️ 这样做的**代价**：多一层转换。但换来的是「Chat 路径修好的任何缺陷
 *（如 11128 渠道指纹、6004 模型级限流、developer 角色）本端点**自动受益**」——
 * 若两套各写一遍路由，这些缺陷就必须修两遍，而本项目已经吃过
 * 「同一个 bug 只修了一半」的教训（见 AGENTS.md 的 provider 路径 6004 那次）。
 *
 * ⚠️ **与 Chat 路径的有意差异**（改这个文件前先读）
 *
 * 1. **文本以 `output_text.done` 为准**，不以 delta 累积为准 —— 这是按协议本意。
 * 2. **`usage.input_tokens` 含缓存命中**，命中部分单列在
 *    `input_tokens_details.cached_tokens`。这正是 OpenAI 官方口径，也是 Codex
 *    的判据（它算 `input_tokens - cached` 得未命中量）。
 *    ⚠️ 参考实现**曾经写反过**（发不含缓存的），后果是 Codex 把缓存量当成
 *    负输入而夹到 0，上下文占用被少算上百倍、自动压缩永不触发
 *    （`responses.ts:28-36`）。故这里严格按官方口径。
 */

import {
  SseParser, aggregateSse, createFrameTranslator, detectErrorFrame,
  findUpstreamError, isContentless,
  type AggregatedCompletion, type SseEvent,
} from './stream.js'
import { classify, decideError, readTextCapped, redactErrorText } from '../upstream/client.js'
import { handleChatCompletions, readWithIdleTimeout } from './server.js'
// ⚠️ 请求体上限必须与 chat/messages 同口径（超限回 413，而不是打爆内存）。
import { readJsonCapped } from './http.js'
import { resolveMaxRequestBytes } from '../env.js'
import type { SubkeyContext } from './authz.js'
import type { Env } from '../env.js'

// ─────────────────────────── 请求侧 ───────────────────────────

/** Responses 请求体（只声明我们会读的字段）。 */
export interface ResponsesRequest {
  model?: unknown
  input?: unknown
  instructions?: unknown
  max_output_tokens?: unknown
  tools?: unknown
  tool_choice?: unknown
  reasoning?: unknown
  temperature?: unknown
  top_p?: unknown
  stream?: unknown
  user?: unknown
  metadata?: unknown
  parallel_tool_calls?: unknown
  previous_response_id?: unknown
  store?: unknown
  truncation?: unknown
  text?: unknown
}

/** 请求转换失败（会被上层转成一个 400）。 */
export class ResponsesError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'ResponsesError'
    this.status = status
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** 取正整数字段（`max_output_tokens`）。非法值**报错而不静默忽略**。 */
function positiveInt(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    throw new ResponsesError(`${field} must be a positive integer`)
  }
  return v
}

// ─────────────────── 字段保真：严格解析（PR5） ───────────────────
//
// ⚠️ 总原则：**不能兑现的语义必须明确 400，不能静默丢弃**。
// 静默丢弃的症状是「客户端以为设了、实际没生效」，比报错难查得多
//（`text.format=json_schema` 被丢 ⇒ 模型输出自由文本，客户端解析 JSON 失败；
// `truncation:'auto'` 被丢 ⇒ 上下文超限时整轮失败而非自动截断）。
// 故下面每个解析器都对未知取值抛 `ResponsesError`（400）。

/** `text` 的解析结果：`echo` 回显进响应对象，`chat` 映射进 Chat 请求体。 */
interface ParsedText {
  echo: Record<string, unknown>
  responseFormat?: Record<string, unknown>
  verbosity?: string
}

/**
 * 解析 `text.format`（及 `text.verbosity`）。
 *
 * 形状差异：Responses 的 `json_schema` 是**扁平**的
 * `{type:'json_schema',name,schema,strict}`，Chat 的嵌在
 * `response_format.json_schema` 下。不转的话结构化输出约束静默丢失。
 */
function parseText(raw: unknown): ParsedText {
  if (raw === undefined || raw === null) return { echo: { format: { type: 'text' } } }
  if (!isObject(raw)) throw new ResponsesError('text must be an object')
  for (const key of Object.keys(raw)) {
    if (key !== 'format' && key !== 'verbosity') {
      throw new ResponsesError(`text.${key} is not supported`)
    }
  }
  let verbosity: string | undefined
  if (raw.verbosity !== undefined && raw.verbosity !== null) {
    if (raw.verbosity !== 'low' && raw.verbosity !== 'medium' && raw.verbosity !== 'high') {
      throw new ResponsesError("text.verbosity must be 'low', 'medium' or 'high'")
    }
    verbosity = raw.verbosity
  }
  const withVerbosity = (format: Record<string, unknown>): Record<string, unknown> =>
    verbosity === undefined ? { format } : { format, verbosity }

  const format = raw.format
  if (format === undefined || format === null) {
    return { echo: withVerbosity({ type: 'text' }), ...(verbosity === undefined ? {} : { verbosity }) }
  }
  if (!isObject(format)) throw new ResponsesError('text.format must be an object')
  if (format.type === 'text') {
    return {
      echo: withVerbosity({ type: 'text' }),
      responseFormat: { type: 'text' },
      ...(verbosity === undefined ? {} : { verbosity }),
    }
  }
  if (format.type === 'json_object') {
    return {
      echo: withVerbosity({ type: 'json_object' }),
      responseFormat: { type: 'json_object' },
      ...(verbosity === undefined ? {} : { verbosity }),
    }
  }
  if (format.type === 'json_schema') {
    const name = nonEmptyString(format.name)
    if (name === undefined) throw new ResponsesError('text.format.name is required for json_schema')
    if (!isObject(format.schema)) {
      throw new ResponsesError('text.format.schema must be an object for json_schema')
    }
    if (format.strict !== undefined && format.strict !== null && typeof format.strict !== 'boolean') {
      throw new ResponsesError('text.format.strict must be a boolean')
    }
    if (format.description !== undefined && format.description !== null
      && typeof format.description !== 'string') {
      throw new ResponsesError('text.format.description must be a string')
    }
    const strict = typeof format.strict === 'boolean' ? format.strict : undefined
    const description = typeof format.description === 'string' ? format.description : undefined
    const echoFormat: Record<string, unknown> = { type: 'json_schema', name, schema: format.schema }
    if (description !== undefined) echoFormat.description = description
    if (strict !== undefined) echoFormat.strict = strict
    const jsonSchema: Record<string, unknown> = { name, schema: format.schema }
    if (description !== undefined) jsonSchema.description = description
    if (strict !== undefined) jsonSchema.strict = strict
    return {
      echo: withVerbosity(echoFormat),
      responseFormat: { type: 'json_schema', json_schema: jsonSchema },
      ...(verbosity === undefined ? {} : { verbosity }),
    }
  }
  throw new ResponsesError(`text.format.type ${String(format.type)} is not supported`)
}

/** `parallel_tool_calls`：必须是 boolean，映射并回显（缺省回显官方默认 true）。 */
function parseParallelToolCalls(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'boolean') throw new ResponsesError('parallel_tool_calls must be a boolean')
  return raw
}

/**
 * `truncation`：只接受缺省 / `'disabled'`。
 * ⚠️ `'auto'` 要求服务端自动截断历史，本网关无状态、做不到 ⇒ 明确 400，
 * 不能静默当 disabled（客户端会以为超限时能自动续上）。
 */
function parseTruncation(raw: unknown): void {
  if (raw === undefined || raw === null || raw === 'disabled') return
  if (raw === 'auto') {
    throw new ResponsesError(
      "truncation:'auto' is not supported: this gateway does not truncate input automatically. "
        + "Use truncation:'disabled' and manage the conversation length on the client.",
    )
  }
  throw new ResponsesError("truncation must be 'disabled'")
}

/** `reasoning.effort` 的合法档位（官方枚举）。 */
const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh'])

/**
 * 解析 `reasoning`：只认 `effort`（合法枚举）与缺省/null 的 `summary`。
 * ⚠️ `summary:'auto'/'detailed'/'concise'` 要求保证产出推理摘要，
 * 而上游是否给 `reasoning_content` 不受我们控制 ⇒ 明确 400，不假装能保证。
 * 其他未知字段同理 400（语义未知不能静默丢）。
 */
function parseReasoning(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isObject(raw)) throw new ResponsesError('reasoning must be an object')
  for (const key of Object.keys(raw)) {
    if (key !== 'effort' && key !== 'summary') {
      throw new ResponsesError(`reasoning.${key} is not supported`)
    }
  }
  if (raw.summary !== undefined && raw.summary !== null) {
    throw new ResponsesError(
      `reasoning.summary ${JSON.stringify(raw.summary)} is not supported: `
        + 'this gateway cannot guarantee a reasoning summary. Omit it or set it to null.',
    )
  }
  if (raw.effort === undefined || raw.effort === null) return undefined
  if (typeof raw.effort !== 'string' || !REASONING_EFFORTS.has(raw.effort)) {
    throw new ResponsesError(
      `reasoning.effort must be one of: ${[...REASONING_EFFORTS].join(', ')}`,
    )
  }
  return raw.effort
}

/**
 * 解析 `tool_choice` 并归一化为 Chat 形状。
 * 支持 `'auto'|'none'|'required'`、Responses 扁平 `{type:'function',name}`
 * 与 Chat 嵌套 `{type:'function',function:{name}}` 两种对象写法；
 * 其余（`allowed_tools`、托管工具选择等）明确 400。
 */
function parseToolChoice(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined
  if (raw === 'auto' || raw === 'none' || raw === 'required') return raw
  if (isObject(raw)) {
    if (raw.type !== 'function') {
      throw new ResponsesError(`tool_choice.type ${String(raw.type)} is not supported`)
    }
    const name = nonEmptyString(raw.name)
      ?? (isObject(raw.function) ? nonEmptyString(raw.function.name) : undefined)
    if (name === undefined) {
      throw new ResponsesError('tool_choice of type function requires a function name')
    }
    return { type: 'function', function: { name } }
  }
  throw new ResponsesError("tool_choice must be 'auto', 'none', 'required' or a function choice object")
}

/**
 * 响应对象里回显的请求字段（snapshot 与非流式对象共用，避免两处漂移）。
 *
 * ⚠️ 这里**不抛错**：合法性已由 `toChatBody` 在请求入口把关；
 * snapshot 在流式中途生成，抛错会把已发出的流打断成无终态。
 * 故非法值只做保守回显（真实路径上到不了这里）。
 */
function echoFields(request: ResponsesRequest): Record<string, unknown> {
  let text: Record<string, unknown> = { format: { type: 'text' } }
  try {
    text = parseText(request.text).echo
  } catch { /* 入口已校验；回显兜底为 text */ }
  let toolChoice: unknown = 'auto'
  try {
    const parsed = parseToolChoice(request.tool_choice)
    if (typeof parsed === 'string') toolChoice = parsed
    else if (isObject(parsed) && isObject(parsed.function)) {
      // 回显用 Responses 扁平形状 `{type:'function',name}`，不是 Chat 嵌套形状。
      toolChoice = { type: 'function', name: parsed.function.name }
    }
  } catch { /* 入口已校验；回显兜底为 auto */ }
  return {
    parallel_tool_calls: typeof request.parallel_tool_calls === 'boolean'
      ? request.parallel_tool_calls
      : true,
    reasoning: {
      effort: isObject(request.reasoning) && typeof request.reasoning.effort === 'string'
        ? request.reasoning.effort
        : null,
      summary: null,
    },
    text,
    tool_choice: toolChoice,
    // 只有 disabled 能通过入口校验，故恒回显 disabled。
    truncation: 'disabled',
  }
}

/**
 * Responses 的 content 块 → Chat 的 content 块。
 *
 * ⚠️ 两边的**类型名不同**，这是最容易漏的一处：
 * | Responses | Chat |
 * |---|---|
 * | `input_text` | `text` |
 * | `input_image` | `image_url` |
 * | `output_text` | `text`（assistant 历史） |
 */
function chatPartsFromResponses(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    throw new ResponsesError('message content must be a string or an array of content parts')
  }
  const out: unknown[] = []
  for (const raw of content) {
    if (!isObject(raw)) throw new ResponsesError('content parts must be objects')
    const type = raw.type
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      if (typeof raw.text !== 'string') {
        throw new ResponsesError(`${String(type)} content part requires a text string`)
      }
      out.push({ type: 'text', text: raw.text })
      continue
    }
    if (type === 'refusal') {
      // assistant 历史里的拒绝文本：转成普通文本喂回上游（Chat 历史没有 refusal 块）。
      if (typeof raw.refusal !== 'string') {
        throw new ResponsesError('refusal content part requires a refusal string')
      }
      out.push({ type: 'text', text: raw.refusal })
      continue
    }
    if (type === 'input_image') {
      // ⚠️ 只接受 `image_url` 字符串形式。**绝不**按 URL 去下载
      //（那是 SSRF：能打环回 / 云元数据端点，见 AGENTS.md §7.1）。
      // 客户端要发图片就自己 base64 内联；`file_id` 引用本网关无从解析 ⇒ 400。
      const url = nonEmptyString(raw.image_url)
      if (url === undefined) {
        throw new ResponsesError(
          'input_image requires an image_url string (file_id references are not supported)',
        )
      }
      const imageUrl: Record<string, unknown> = { url }
      if (raw.detail !== undefined && raw.detail !== null) {
        if (raw.detail !== 'low' && raw.detail !== 'high'
          && raw.detail !== 'auto' && raw.detail !== 'original') {
          throw new ResponsesError("input_image.detail must be 'low', 'high', 'auto' or 'original'")
        }
        imageUrl.detail = raw.detail
      }
      out.push({ type: 'image_url', image_url: imageUrl })
      continue
    }
    if (type === 'input_file' || type === 'file' || type === 'file_id') {
      // ⚠️ 文件块不能静默丢：丢了模型就看不到文件内容，还会装作看懂了。
      throw new ResponsesError(
        `${String(type)} content parts are not supported: inline the file content as text instead`,
      )
    }
    // 未知语义块明确 400（旧行为是静默丢弃，模型会缺一块上下文还不自知）。
    throw new ResponsesError(`input content part type ${String(type)} is not supported`)
  }
  return out.length > 0 ? out : ''
}

/**
 * 从已转换的 Chat content 里抽出纯文本（assistant / system 历史、
 * function_call_output 用）。
 * ⚠️ 含图片块时**明确 400**：这些位置在 Chat 侧只能是字符串，
 * 静默丢图等于让模型缺一块输入。
 */
function textOnlyFromChatParts(content: unknown, where: string): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const raw of content) {
    if (!isObject(raw)) continue
    if (raw.type === 'image_url') {
      throw new ResponsesError(`image content is not supported in ${where}`)
    }
    if (typeof raw.text === 'string') out += raw.text
  }
  return out
}

/**
 * Responses 的 `tools` → Chat 的 `tools`。
 *
 * ⚠️ **形状不同，这是最容易写错的一处**：
 * ```jsonc
 * // Responses：**扁平**
 * {"type":"function","name":"get_weather","parameters":{...},"description":"..."}
 * // Chat：嵌在 `function` 下
 * {"type":"function","function":{"name":"get_weather","parameters":{...}}}
 * ```
 * 不转的话上游会认为「没有工具」，模型于是永远不会调用任何工具 ——
 * 而客户端看到的是「模型不听话」，完全想不到是工具没传进去。
 *
 * ⚠️ 非 function 类型（`web_search` / `file_search` / `computer_use` 等
 * 托管工具）**明确 400**（PR5 改掉旧的静默丢弃）：丢弃后客户端以为模型
 * 能搜网/读文件，模型却永远不调用，症状像「模型不听话」无从排查。
 * function 缺 `name`、`strict` 非 boolean 同理 400。
 */
function toChatTools(raw: unknown): unknown[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new ResponsesError('tools must be an array')
  const out: unknown[] = []
  for (const item of raw) {
    if (!isObject(item)) throw new ResponsesError('tools entries must be objects')
    if (item.type !== 'function') {
      throw new ResponsesError(
        `tool type ${String(item.type)} is not supported: only function tools are supported`,
      )
    }
    const name = nonEmptyString(item.name)
    if (name === undefined) throw new ResponsesError('function tool requires a name')
    if (item.strict !== undefined && item.strict !== null && typeof item.strict !== 'boolean') {
      throw new ResponsesError(`function tool ${name}: strict must be a boolean`)
    }
    if (item.description !== undefined && item.description !== null
      && typeof item.description !== 'string') {
      throw new ResponsesError(`function tool ${name}: description must be a string`)
    }
    if (item.parameters !== undefined && item.parameters !== null && !isObject(item.parameters)) {
      throw new ResponsesError(`function tool ${name}: parameters must be an object`)
    }
    const fn: Record<string, unknown> = {
      name,
      description: typeof item.description === 'string' ? item.description : '',
      parameters: isObject(item.parameters) ? item.parameters : { type: 'object', properties: {} },
    }
    // ⚠️ `strict` 必须保留：丢了结构化工具调用的严格校验就静默失效。
    if (typeof item.strict === 'boolean') fn.strict = item.strict
    out.push({ type: 'function', function: fn })
  }
  return out.length > 0 ? out : undefined
}

/**
 * 校验那些「语义会变、故不能静默忽略」的字段。
 *
 * ⚠️ 静默忽略 `previous_response_id` 是**危险**的：客户端以为服务端记着上一轮
 * 上下文，于是只发本轮新增内容 —— 我们忽略它，模型就只看到那一点内容，
 * 答非所问。故**宁可明确报错**，让客户端知道本网关无状态。
 */
function assertSupported(body: ResponsesRequest): void {
  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    throw new ResponsesError(
      'previous_response_id is not supported: this gateway is stateless and stores no responses. '
        + 'Please send the full conversation in `input` each time.',
    )
  }
  if (body.store === true) {
    // ⚠️ 不静默忽略：客户端以为「服务端存了」，之后拿 id 来引用会拿不到。
    throw new ResponsesError(
      'store:true is not supported: this gateway is stateless and keeps no response history.',
    )
  }
  if (body.store !== undefined && body.store !== null && typeof body.store !== 'boolean') {
    throw new ResponsesError('store must be a boolean')
  }
}

/**
 * Responses 请求体 → Chat 请求体。
 *
 * @param body 已解析的 Responses 请求体
 * @param model 已由调用方**去掉 `provider/` 前缀**的模型名
 */
export function toChatBody(body: ResponsesRequest, model: string): Record<string, unknown> {
  assertSupported(body)
  // 字段保真校验先行：任一不能兑现的语义都在入口明确 400（见各解析器说明）。
  const parsedText = parseText(body.text)
  const parallelToolCalls = parseParallelToolCalls(body.parallel_tool_calls)
  parseTruncation(body.truncation)
  const reasoningEffort = parseReasoning(body.reasoning)
  const toolChoice = parseToolChoice(body.tool_choice)
  const tools = toChatTools(body.tools)

  const messages: unknown[] = []

  // `instructions` 是 Responses 里 system 提示词的**唯一**位置。
  // ⚠️ 必须转成一条 `system` 消息：国际版端点**要求首条是 system**
  //（否则回 11128 且伪装成「安全策略拦截」，见 buddy.ts 的说明）。
  const instructions = nonEmptyString(body.instructions)
  if (instructions !== undefined) messages.push({ role: 'system', content: instructions })

  const input = body.input
  if (typeof input === 'string') {
    if (input !== '') messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    for (const raw of input) {
      if (!isObject(raw)) throw new ResponsesError('input entries must be objects')
      const type = raw.type
      // `type` 缺省时按 EasyInputMessage 处理（`{role, content}`）—— 官方允许这种简写。
      if (type === undefined || type === 'message') {
        const role = raw.role
        const content = chatPartsFromResponses(raw.content)
        if (role === 'user') {
          messages.push({ role: 'user', content })
          continue
        }
        if (role === 'assistant') {
          messages.push({ role: 'assistant', content: textOnlyFromChatParts(content, 'assistant messages') })
          continue
        }
        if (role === 'system' || role === 'developer') {
          // ⚠️ `developer` 也收下并转成 `system`：我们内部会把它规整成 system
          //（见 payload.ts），但**这里先转**能保住顺序 ——
          // 否则它会被 payload 的清理逻辑移到别处，system 提示词的位置就变了。
          messages.push({ role: 'system', content: textOnlyFromChatParts(content, 'system messages') })
          continue
        }
        throw new ResponsesError(`unsupported message role: ${String(role)}`)
      }
      if (type === 'function_call') {
        // ⚠️ `call_id` 才是与 `function_call_output` 配对的 id；`id`（`fc_…`）
        // 只是 item 身份。两者都可能出现，优先 `call_id`，缺了才退回 `id`。
        const callId = nonEmptyString(raw.call_id) ?? nonEmptyString(raw.id)
        const name = nonEmptyString(raw.name)
        const args = typeof raw.arguments === 'string' ? raw.arguments : ''
        if (callId === undefined || name === undefined) {
          throw new ResponsesError('function_call requires call_id and name')
        }
        messages.push({
          role: 'assistant',
          content: '',
          tool_calls: [{ id: callId, type: 'function', function: { name, arguments: args } }],
        })
        continue
      }
      if (type === 'function_call_output') {
        const callId = nonEmptyString(raw.call_id)
        if (callId === undefined) throw new ResponsesError('function_call_output requires call_id')
        // `output` 可能是字符串，也可能是 content 块数组 —— 两种都要认。
        // ⚠️ 数组形态复用同一套块校验：未知块 / 文件块 / 图片块都明确 400，
        // 不能静默丢（工具结果缺一块，模型会基于残缺结果继续推理）。
        const out = raw.output
        if (typeof out !== 'string' && !Array.isArray(out)) {
          throw new ResponsesError('function_call_output.output must be a string or an array of content parts')
        }
        const text = typeof out === 'string'
          ? out
          : textOnlyFromChatParts(chatPartsFromResponses(out), 'function_call_output')
        messages.push({ role: 'tool', tool_call_id: callId, content: text })
        continue
      }
      if (type === 'reasoning') {
        // 历史里的推理项**刻意丢弃**：它承载的是上游加密的思考内容，
        // 网关既没有解密通道也没有可回放的等价物（与 Chat 路径一致 ——
        // 那里的 `reasoning_content` 同样不回传上游）。
        continue
      }
      if (type === 'item_reference') {
        throw new ResponsesError(
          'item_reference is not supported: this gateway is stateless and cannot resolve references.',
        )
      }
      throw new ResponsesError(`input item type ${String(type)} is not supported`)
    }
  } else if (input !== undefined && input !== null) {
    throw new ResponsesError('input must be a string or an array of items')
  }

  if (messages.length === 0) throw new ResponsesError('input contains no usable message')

  const chat: Record<string, unknown> = { model, messages }

  const maxOut = positiveInt(body.max_output_tokens, 'max_output_tokens')
  // ⚠️ 发 `max_completion_tokens`（Responses 的官方字段名），
  // 由 `prepareChatBody` 统一改写成上游认的 `max_tokens` ——
  // 这样「字段改写」只有一处，不会两个端点各写一份而漂移。
  if (maxOut !== undefined) chat.max_completion_tokens = maxOut

  if (tools !== undefined) chat.tools = tools
  if (toolChoice !== undefined) chat.tool_choice = toolChoice
  if (parallelToolCalls !== undefined) chat.parallel_tool_calls = parallelToolCalls
  // `text.format` → `response_format`、`text.verbosity` → `verbosity`（保真映射）。
  if (parsedText.responseFormat !== undefined) chat.response_format = parsedText.responseFormat
  if (parsedText.verbosity !== undefined) chat.verbosity = parsedText.verbosity

  if (typeof body.temperature === 'number') chat.temperature = body.temperature
  if (typeof body.top_p === 'number') chat.top_p = body.top_p
  if (typeof body.user === 'string' && body.user !== '') chat.user = body.user

  /**
   * ⚠️ `reasoning.effort` → `reasoning_effort`。
   *
   * Responses 把思考档位放在**嵌套对象**里（`{reasoning:{effort}}`），
   * 而 Chat 路径读的是顶层 `reasoning_effort`。不转的话档位丢失，
   * 用户设的 `high` 会被静默忽略（模型仍按默认档跑，看起来「设了没用」）。
   * 合法性已由 `parseReasoning` 把关（未知档位 400）。
   */
  if (reasoningEffort !== undefined) chat.reasoning_effort = reasoningEffort

  return chat
}

// ─────────────────────────── 响应侧 ───────────────────────────

/** 一个输出项的累积状态。 */
interface Item {
  kind: 'message' | 'reasoning' | 'function_call'
  id: string
  outputIndex: number
  text: string
  callId: string
  name: string
  args: string
  /** message 项的拒绝文本（上游 `delta.refusal` / `message.refusal`）。 */
  refusal?: string
  /** message 项 output_text 的 annotations（上游带了就保留，不恒为 []）。 */
  annotations?: unknown[]
  /** 流式下 output_text / refusal 两个 content part 的下标（先到者占 0）。 */
  textIndex?: number
  refusalIndex?: number
}

function hexId(prefix: string): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return `${prefix}_${s}`
}

/**
 * 上游 `finish_reason` → `incomplete_details.reason`（非 incomplete 时 null）。
 * ⚠️ `content_filter` 必须与 `length` 区分：前者是内容审查截断，
 * 客户端据此决定「改措辞重试」还是「加大 max_output_tokens」，
 * 混成 max_output_tokens 会误导客户端无限加大额度重试。
 */
function incompleteReasonOf(
  finishReason: string | null | undefined,
): 'max_output_tokens' | 'content_filter' | null {
  if (finishReason === 'length') return 'max_output_tokens'
  if (finishReason === 'content_filter') return 'content_filter'
  return null
}

/** 上游 `finish_reason` → Responses 的 `status`。 */
function statusOf(finishReason: string | null | undefined): 'completed' | 'incomplete' {
  return incompleteReasonOf(finishReason) === null ? 'completed' : 'incomplete'
}

/** message 项的 content parts：output_text（带 annotations）与 refusal 各自成 part。 */
function messageContentOf(it: Item): unknown[] {
  const parts: Array<{ index: number; part: Record<string, unknown> }> = []
  const refusal = it.refusal ?? ''
  const annotations = it.annotations ?? []
  // 正文/annotations 存在、或没有任何 part 时，保留 output_text part
  //（空 message 也要有一个 part，与旧行为一致）；纯 refusal 时不发空 output_text。
  if (it.text !== '' || annotations.length > 0 || refusal === '') {
    parts.push({
      index: it.textIndex ?? 0,
      part: { type: 'output_text', text: it.text, annotations },
    })
  }
  if (refusal !== '') {
    parts.push({
      index: it.refusalIndex ?? parts.length,
      part: { type: 'refusal', refusal },
    })
  }
  return parts.sort((a, b) => a.index - b.index).map((p) => p.part)
}

/** 组装最终的 `output[]`（**必须按 outputIndex 排序**，见下）。 */
function outputOf(items: Item[]): unknown[] {
  // ⚠️ `output_index` 的语义就是「本项在 `output` 数组里的下标」。
  // 而项落进 `items` 的顺序取决于**收尾顺序**（有的上游先发工具块的结束、
  // 后发正文块的结束），与**开启顺序**不一致。
  // ⇒ 若不排序，客户端按 `output_index` 去 `output[]` 取会**取错项**。
  // 依据：参考实现 `responses.ts:878-885` 为此专门修过一次。
  const sorted = [...items].sort((a, b) => a.outputIndex - b.outputIndex)
  return sorted.map((it) => {
    if (it.kind === 'message') {
      return {
        id: it.id,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: messageContentOf(it),
      }
    }
    if (it.kind === 'reasoning') {
      return { id: it.id, type: 'reasoning', summary: [{ type: 'summary_text', text: it.text }] }
    }
    return {
      id: it.id,
      type: 'function_call',
      status: 'completed',
      call_id: it.callId,
      name: it.name,
      arguments: it.args,
    }
  })
}

/**
 * 从**非流式**的聚合结果构造 Responses JSON 对象。
 *
 * 字段逐项对齐参考实现 `responses.ts:843-872`（那是 OpenAI 官方形状）。
 */
export function toResponsesObject(
  request: ResponsesRequest,
  model: string,
  aggregated: AggregatedCompletion,
  responseId: string,
): Record<string, unknown> {
  const choice = aggregated.choices[0]
  const message: Record<string, unknown> = choice?.message ?? {}
  const items: Item[] = []
  let idx = 0

  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
  if (reasoning !== '') {
    items.push({ kind: 'reasoning', id: hexId('rs'), outputIndex: idx++, text: reasoning, callId: '', name: '', args: '' })
  }
  // 正文 / refusal / annotations：message 顶层字段与 content parts 数组两种
  // 上游形态都要认，带了就保留（旧行为恒 annotations:[]、refusal 直接丢）。
  let content = typeof message.content === 'string' ? message.content : ''
  let refusal = typeof message.refusal === 'string' ? message.refusal : ''
  const annotations: unknown[] = Array.isArray(message.annotations) ? [...message.annotations] : []
  if (Array.isArray(message.content)) {
    for (const raw of message.content) {
      if (!isObject(raw)) continue
      if ((raw.type === 'text' || raw.type === 'output_text') && typeof raw.text === 'string') {
        content += raw.text
        if (Array.isArray(raw.annotations)) annotations.push(...raw.annotations)
      } else if (raw.type === 'refusal' && typeof raw.refusal === 'string') {
        refusal += raw.refusal
      }
    }
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  // ⚠️ 正文/refusal/annotations 全空但**有**工具调用时，不发空的 message 项 ——
  // 那会让客户端多渲染一个空气泡。
  if (content !== '' || refusal !== '' || annotations.length > 0 || calls.length === 0) {
    items.push({
      kind: 'message', id: hexId('msg'), outputIndex: idx++, text: content,
      callId: '', name: '', args: '', refusal, annotations,
    })
  }
  for (const call of calls) {
    const c = isObject(call) ? call : {}
    const fn = isObject(c.function) ? c.function : {}
    items.push({
      kind: 'function_call',
      id: hexId('fc'),
      outputIndex: idx++,
      text: '',
      callId: nonEmptyString(c.id) ?? '',
      name: nonEmptyString(fn.name) ?? '',
      args: typeof fn.arguments === 'string' ? fn.arguments : '',
    })
  }

  const status = statusOf(choice?.finish_reason)
  const incompleteReason = incompleteReasonOf(choice?.finish_reason)

  return {
    id: responseId,
    object: 'response',
    // ⚠️ 单位是**秒**（Chat 路径的 `created` 也是秒，保持一致）。
    created_at: Math.floor(Date.now() / 1000),
    status,
    background: false,
    error: null,
    incomplete_details: incompleteReason === null ? null : { reason: incompleteReason },
    instructions: typeof request.instructions === 'string' ? request.instructions : null,
    max_output_tokens: typeof request.max_output_tokens === 'number' ? request.max_output_tokens : null,
    model,
    output: outputOf(items),
    previous_response_id: null,
    store: false,
    temperature: typeof request.temperature === 'number' ? request.temperature : null,
    tools: Array.isArray(request.tools) ? request.tools : [],
    top_p: typeof request.top_p === 'number' ? request.top_p : null,
    // text.format / parallel_tool_calls / tool_choice / truncation / reasoning 回显请求值。
    ...echoFields(request),
    usage: usageOf(aggregated.usage as Record<string, unknown> | undefined),
    user: typeof request.user === 'string' ? request.user : null,
    metadata: isObject(request.metadata) ? request.metadata : {},
  }
}

/**
 * Chat 的 `usage` → Responses 的 `usage`。
 *
 * ## 🔴 `input_tokens` 必须**含**缓存命中（官方口径，参考实现曾写反）
 *
 * 官方与 Codex 的判据：
 * ```
 * 未命中 = input_tokens - input_tokens_details.cached_tokens
 * ```
 * 若 `input_tokens` 只算未命中部分（互斥口径），Codex 会把缓存量当成
 * **负输入**而夹到 0 ⇒ 上下文占用被少算上百倍 ⇒ **自动压缩永不触发**。
 *
 * 依据：参考实现 `responses.ts:28-36` 明确记录了这次修正。
 */
export function usageOf(raw: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null
  const prompt = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : 0
  const completion = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : 0
  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  const cached = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0
  const reasoning =
    isObject(raw.completion_tokens_details) && typeof raw.completion_tokens_details.reasoning_tokens === 'number'
      ? raw.completion_tokens_details.reasoning_tokens
      : 0
  return {
    input_tokens: prompt,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: completion,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: typeof raw.total_tokens === 'number' ? raw.total_tokens : prompt + completion,
  }
}

// ─────────────────────────── 流式 ───────────────────────────

const encoder = new TextEncoder()

/**
 * 把上游的 Chat SSE 流**逐帧**转成 Responses SSE 事件流。
 *
 * ## ⚠️ 必须逐帧处理，不能先整包读出来
 *
 * 与 Chat 路径同一条铁律：整包缓冲会让长回答在 10ms CPU 预算下超限
 *（本项目为此踩过一次，见 `stream.ts` 的说明）。
 * 故这里用 `TransformStream` 逐 chunk 处理。
 *
 * ## 事件顺序（严格按官方协议）
 *
 * ```
 * response.created
 * response.in_progress
 * ├─ 每项：response.output_item.added → (part added) → deltas → (part done) → response.output_item.done
 * response.completed            ← 或 response.failed
 * ```
 *
 * ⚠️ 每个事件的 `data` 里都有 `sequence_number`，**从 0 递增**。
 * 客户端靠它判「有没有丢事件」。
 */
export function toResponsesSse(
  upstreamBody: ReadableStream<Uint8Array>,
  request: ResponsesRequest,
  model: string,
  responseId: string,
): ReadableStream<Uint8Array> {
  const translator = createFrameTranslator()
  let sequence = 0

  // ⚠️ 有状态：跨 chunk 保留未完成的帧与已开启的输出项。
  const parser = new SseParser()
  let terminal = false
  // ⚠️ decoder 必须**在 transform 外建一次**：见 transform 里的说明
  //（每块新建会让 `stream:true` 失效 ⇒ 中文被切坏成 U+FFFD）。
  const decoder = new TextDecoder()
  const items: Item[] = []
  // 当前"打开中"的项 —— 正文与推理各一个（上游可能先出推理再出正文）。
  let msgItem: Item | undefined
  let reasonItem: Item | undefined
  // 工具调用按 `index` 累积（分片可能乱序/交错）。
  const calls = new Map<number, Item>()
  let usage: Record<string, unknown> | null = null
  let finishReason: string | null = null
  let sawAny = false

  const emit = (type: string, payload: Record<string, unknown>): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...payload })}\n\n`

  // 输出先攒字符串、按上游 chunk 批量 encode 一次再 enqueue：
  // 逐事件 encode+enqueue 是本路径主要 CPU 开销（2000 帧约 18.5ms）。
  const pending: string[] = []
  const flushPending = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    if (pending.length === 0) return
    controller.enqueue(encoder.encode(pending.join('')))
    pending.length = 0
  }
  // 高频 delta 事件模板拼装（字段顺序与 emit 的对象展开一致，输出字节不变）；
  // 字符串值仍走 JSON.stringify 保证转义一致，id 为内部生成的十六进制串。
  const emitTextDelta = (itemId: string, outputIndex: number, contentIndex: number, delta: string): string =>
    `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":${sequence++},"item_id":${JSON.stringify(itemId)},"output_index":${outputIndex},"content_index":${contentIndex},"delta":${JSON.stringify(delta)},"logprobs":[]}\n\n`
  const emitReasoningDelta = (itemId: string, outputIndex: number, delta: string): string =>
    `event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","sequence_number":${sequence++},"item_id":${JSON.stringify(itemId)},"output_index":${outputIndex},"summary_index":0,"delta":${JSON.stringify(delta)}}\n\n`
  const emitArgsDelta = (itemId: string, outputIndex: number, delta: string): string =>
    `event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","sequence_number":${sequence++},"item_id":${JSON.stringify(itemId)},"output_index":${outputIndex},"delta":${JSON.stringify(delta)}}\n\n`
  const emitRefusalDelta = (itemId: string, outputIndex: number, contentIndex: number, delta: string): string =>
    `event: response.refusal.delta\ndata: {"type":"response.refusal.delta","sequence_number":${sequence++},"item_id":${JSON.stringify(itemId)},"output_index":${outputIndex},"content_index":${contentIndex},"delta":${JSON.stringify(delta)}}\n\n`

  const snapshot = (
    status: string,
    err: Record<string, unknown> | null = null,
  ): Record<string, unknown> => ({
    id: responseId,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    background: false,
    error: err,
    // incomplete 原因按上游 finish_reason 区分 length / content_filter。
    incomplete_details: status === 'incomplete'
      ? { reason: incompleteReasonOf(finishReason) ?? 'max_output_tokens' }
      : null,
    instructions: typeof request.instructions === 'string' ? request.instructions : null,
    max_output_tokens: typeof request.max_output_tokens === 'number' ? request.max_output_tokens : null,
    model,
    // ⚠️ `in_progress` 时 `output` 必须是**空数组**（协议要求），
    // 否则客户端会以为已经有内容了。
    output: status === 'in_progress' ? [] : outputOf(items),
    previous_response_id: null,
    store: false,
    temperature: typeof request.temperature === 'number' ? request.temperature : null,
    tools: Array.isArray(request.tools) ? request.tools : [],
    top_p: typeof request.top_p === 'number' ? request.top_p : null,
    // text.format / parallel_tool_calls / tool_choice / truncation / reasoning 回显请求值。
    ...echoFields(request),
    usage: status === 'in_progress' ? null : usageOf(usage),
    user: typeof request.user === 'string' ? request.user : null,
    metadata: isObject(request.metadata) ? request.metadata : {},
  })

  /** 打开 message 项（幂等：已开就返回空数组）。content part 由下面两个函数按需开。 */
  const openMessage = (): string[] => {
    if (msgItem !== undefined) return []
    const item: Item = {
      kind: 'message', id: hexId('msg'), outputIndex: items.length,
      text: '', callId: '', name: '', args: '', refusal: '', annotations: [],
    }
    msgItem = item
    items.push(item)
    return [
      emit('response.output_item.added', {
        output_index: item.outputIndex,
        item: { id: item.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      }),
    ]
  }

  /**
   * 打开 output_text part（幂等）。⚠️ content_index 按 part **首次出现顺序**分配：
   * refusal 先到时它占 0、output_text 占 1，反之亦然 —— 必须与最终
   * `output[].content[]` 的下标一致（见 `messageContentOf`）。
   */
  const openTextPart = (): string[] => {
    const out = openMessage()
    const it = msgItem
    if (it === undefined || it.textIndex !== undefined) return out
    it.textIndex = it.refusalIndex === undefined ? 0 : 1
    out.push(emit('response.content_part.added', {
      item_id: it.id, output_index: it.outputIndex, content_index: it.textIndex,
      part: { type: 'output_text', text: '', annotations: [] },
    }))
    return out
  }

  /** 打开 refusal part（幂等）。拒绝文本走独立 part/事件，不混进 output_text。 */
  const openRefusalPart = (): string[] => {
    const out = openMessage()
    const it = msgItem
    if (it === undefined || it.refusalIndex !== undefined) return out
    it.refusalIndex = it.textIndex === undefined ? 0 : 1
    out.push(emit('response.content_part.added', {
      item_id: it.id, output_index: it.outputIndex, content_index: it.refusalIndex,
      part: { type: 'refusal', refusal: '' },
    }))
    return out
  }

  const openReasoning = (): string[] => {
    if (reasonItem !== undefined) return []
    const item: Item = {
      kind: 'reasoning', id: hexId('rs'), outputIndex: items.length,
      text: '', callId: '', name: '', args: '',
    }
    reasonItem = item
    items.push(item)
    return [
      emit('response.output_item.added', {
        output_index: item.outputIndex,
        item: { id: item.id, type: 'reasoning', summary: [] },
      }),
      emit('response.reasoning_summary_part.added', {
        item_id: item.id, output_index: item.outputIndex, summary_index: 0,
        part: { type: 'summary_text', text: '' },
      }),
    ]
  }

  /** 关闭一个已开启的项（发它的 `done` 事件）。 */
  const closeMessage = (): string[] => {
    const it = msgItem
    if (it === undefined) return []
    msgItem = undefined
    const out: string[] = []
    // 按 content_index 顺序关 part（output_text / refusal 谁先开谁先关）。
    const closers: Array<{ index: number; events: string[] }> = []
    if (it.textIndex !== undefined) {
      closers.push({
        index: it.textIndex,
        events: [
          emit('response.output_text.done', {
            item_id: it.id, output_index: it.outputIndex, content_index: it.textIndex,
            text: it.text, logprobs: [],
          }),
          emit('response.content_part.done', {
            item_id: it.id, output_index: it.outputIndex, content_index: it.textIndex,
            part: { type: 'output_text', text: it.text, annotations: it.annotations ?? [] },
          }),
        ],
      })
    }
    if (it.refusalIndex !== undefined) {
      closers.push({
        index: it.refusalIndex,
        events: [
          emit('response.refusal.done', {
            item_id: it.id, output_index: it.outputIndex, content_index: it.refusalIndex,
            refusal: it.refusal ?? '',
          }),
          emit('response.content_part.done', {
            item_id: it.id, output_index: it.outputIndex, content_index: it.refusalIndex,
            part: { type: 'refusal', refusal: it.refusal ?? '' },
          }),
        ],
      })
    }
    for (const c of closers.sort((a, b) => a.index - b.index)) out.push(...c.events)
    out.push(emit('response.output_item.done', {
      output_index: it.outputIndex,
      item: {
        id: it.id, type: 'message', status: 'completed', role: 'assistant',
        content: messageContentOf(it),
      },
    }))
    return out
  }

  const closeReasoning = (): string[] => {
    const it = reasonItem
    if (it === undefined) return []
    reasonItem = undefined
    return [
      emit('response.reasoning_summary_text.done', {
        item_id: it.id, output_index: it.outputIndex, summary_index: 0, text: it.text,
      }),
      emit('response.reasoning_summary_part.done', {
        item_id: it.id, output_index: it.outputIndex, summary_index: 0,
        part: { type: 'summary_text', text: it.text },
      }),
      emit('response.output_item.done', {
        output_index: it.outputIndex,
        item: { id: it.id, type: 'reasoning', summary: [{ type: 'summary_text', text: it.text }] },
      }),
    ]
  }

  // ⚠️ 上游可能**先出正文、后出推理**（或交错）。收尾顺序必须与开启顺序无关 ——
  // 全部关完之后再按 `outputIndex` 组装 `output[]`（见 `outputOf`）。
  const closeCalls = (): string[] => {
    const out: string[] = []
    for (const [idx, it] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      calls.delete(idx)
      out.push(
        emit('response.function_call_arguments.done', {
          item_id: it.id, output_index: it.outputIndex, arguments: it.args,
        }),
        emit('response.output_item.done', {
          output_index: it.outputIndex,
          item: {
            id: it.id, type: 'function_call', status: 'completed',
            call_id: it.callId, name: it.name, arguments: it.args,
          },
        }),
      )
    }
    return out
  }

  /** 处理一个 Chat delta，产出要发的事件。 */
  const applyDelta = (delta: Record<string, unknown>): string[] => {
    const out: string[] = []
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : ''
    if (reasoning !== '') {
      out.push(...openReasoning())
      const it = reasonItem
      if (it !== undefined) {
        it.text += reasoning
        out.push(emitReasoningDelta(it.id, it.outputIndex, reasoning))
      }
    }
    // delta.content 多为字符串；个别上游发 parts 数组（text/refusal/annotations 在块里）。
    let content = typeof delta.content === 'string' ? delta.content : ''
    let refusal = typeof delta.refusal === 'string' ? delta.refusal : ''
    const annotations: unknown[] = Array.isArray(delta.annotations) ? [...delta.annotations] : []
    if (Array.isArray(delta.content)) {
      for (const raw of delta.content) {
        if (!isObject(raw)) continue
        if ((raw.type === 'text' || raw.type === 'output_text') && typeof raw.text === 'string') {
          content += raw.text
          if (Array.isArray(raw.annotations)) annotations.push(...raw.annotations)
        } else if (raw.type === 'refusal' && typeof raw.refusal === 'string') {
          refusal += raw.refusal
        }
      }
    }
    if (content !== '' || annotations.length > 0) {
      // ⚠️ 正文开始 ⇒ **先关掉推理项**：协议里 reasoning 是独立输出项，
      // 与 message 并列；让它们同时"开着"会让客户端把两者串在一起。
      if (reasonItem !== undefined) out.push(...closeReasoning())
      out.push(...openTextPart())
      const it = msgItem
      if (it !== undefined) {
        if (content !== '') {
          it.text += content
          out.push(emitTextDelta(it.id, it.outputIndex, it.textIndex ?? 0, content))
        }
        // annotations 保留并逐条发 annotation.added；相同条目去重
        //（个别上游每帧重发累积列表，不去重会让引用翻倍）。
        // 无 annotations 的普通帧不建 Set（每帧建是纯浪费）。
        const seen = annotations.length > 0
          ? new Set((it.annotations ?? []).map((a) => JSON.stringify(a)))
          : undefined
        for (const annotation of annotations) {
          const key = JSON.stringify(annotation)
          if (seen?.has(key)) continue
          seen?.add(key)
          const list = it.annotations ?? []
          list.push(annotation)
          it.annotations = list
          out.push(emit('response.output_text.annotation.added', {
            item_id: it.id, output_index: it.outputIndex, content_index: it.textIndex ?? 0,
            annotation_index: list.length - 1, annotation,
          }))
        }
      }
    }
    if (refusal !== '') {
      if (reasonItem !== undefined) out.push(...closeReasoning())
      out.push(...openRefusalPart())
      const it = msgItem
      if (it !== undefined) {
        it.refusal = (it.refusal ?? '') + refusal
        out.push(emitRefusalDelta(it.id, it.outputIndex, it.refusalIndex ?? 0, refusal))
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls) {
        if (!isObject(raw)) continue
        const idx = typeof raw.index === 'number' ? raw.index : 0
        const fn = isObject(raw.function) ? raw.function : {}
        let it = calls.get(idx)
        if (it === undefined) {
          // ⚠️ 工具项开始前必须先关掉**正文与推理** —— 输出项不能重叠。
          if (msgItem !== undefined) out.push(...closeMessage())
          if (reasonItem !== undefined) out.push(...closeReasoning())
          it = {
            kind: 'function_call', id: hexId('fc'), outputIndex: items.length,
            text: '', callId: nonEmptyString(raw.id) ?? '', name: '', args: '',
          }
          calls.set(idx, it)
          items.push(it)
          out.push(emit('response.output_item.added', {
            output_index: it.outputIndex,
            item: {
              id: it.id, type: 'function_call', status: 'in_progress',
              call_id: it.callId, name: nonEmptyString(fn.name) ?? '', arguments: '',
            },
          }))
        }
        // ⚠️ 后续分片的 `name` 可能是**空串**（上游那个缺陷），
        // **只在非空时覆盖** —— 否则工具名会被空串冲掉。
        const name = nonEmptyString(fn.name)
        if (name !== undefined) it.name = name
        if (it.callId === '') it.callId = nonEmptyString(raw.id) ?? ''
        const args = typeof fn.arguments === 'string' ? fn.arguments : ''
        if (args !== '') {
          it.args += args
          out.push(emitArgsDelta(it.id, it.outputIndex, args))
        }
      }
    }
    return out
  }

  const processEvent = (ev: SseEvent): void => {
    if (terminal) return
    const data = ev.data.trim()
    if (data === '' || data === '[DONE]') return
    let parsed: Record<string, unknown>
    try {
      const obj = JSON.parse(data) as unknown
      if (!isObject(obj)) return
      parsed = obj
    } catch {
      return
    }
    const errMsg = detectErrorFrame(parsed)
    if (errMsg !== undefined) {
      terminal = true
      pending.push(emit('response.failed', {
        response: snapshot('failed', { code: 'upstream_error', message: redactErrorText(errMsg) }),
      }))
      return
    }
    if (isObject(parsed.usage)) usage = parsed.usage
    const choices = Array.isArray(parsed.choices) ? parsed.choices : []
    for (const c of choices) {
      if (!isObject(c)) continue
      const fr = c.finish_reason
      if (typeof fr === 'string' && fr !== '') finishReason = fr
      const delta = isObject(c.delta) ? c.delta : undefined
      if (delta === undefined) continue
      sawAny = true
      for (const out of applyDelta(delta)) pending.push(out)
    }
  }

  return upstreamBody.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        // `response.created` 与 `response.in_progress` 立刻发 ——
        // 客户端靠 `created` 拿到 response id（后面所有事件都引用它）。
        pending.push(emit('response.created', { response: snapshot('in_progress') }))
        pending.push(emit('response.in_progress', { response: snapshot('in_progress') }))
        flushPending(controller)
      },
      transform(chunk, controller) {
        // 终态已发（failed）：后续帧一律忽略，终态事件只发一次。
        if (terminal) return
        // decoder 必须只建一次（多字节字符被切分时不乱码，见旧注释教训）
        const text = decoder.decode(chunk, { stream: true })
        let events: SseEvent[]
        try {
          events = parser.push(text)
        } catch (error) {
          if (!terminal) {
            terminal = true
            pending.push(emit('response.failed', {
              response: snapshot('failed', {
                code: 'upstream_error',
                message: error instanceof Error ? error.message : String(error),
              }),
            }))
          }
          flushPending(controller)
          return
        }
        for (const ev of events) processEvent(ev)
        flushPending(controller)
      },
      flush(controller) {
        // 终态已发（processEvent 错误帧置位）：不再补任何事件，终态只发一次。
        if (terminal) return
        // 冲刷尾帧（无结尾空行的最后一帧不丢）；尾帧若是错误帧，
        // processEvent 会置 terminal 并发 response.failed。
        try {
          const tail = decoder.decode()
          const events = [...parser.push(tail), ...parser.finish()]
          for (const ev of events) processEvent(ev)
        } catch { /* 尾帧损坏：按已有内容收尾 */ }
        if (terminal) {
          flushPending(controller) // 尾帧触发的 failed 事件也要发出去
          return // 尾帧触发 failed 后不再发 completed/incomplete
        }
        const out: string[] = []
        out.push(...closeReasoning())
        out.push(...closeMessage())
        out.push(...closeCalls())
        if (items.length === 0) {
          out.push(...openTextPart())
          if (msgItem !== undefined) msgItem.text = sawAny ? '' : '（上游未返回任何内容）'
          out.push(...closeMessage())
        }
        const status = statusOf(finishReason)
        // ⚠️ terminal 必须在 emit 终态事件**之前**置位：防重入/重复 flush 双发终态。
        // content_filter / length 走 response.incomplete，其余 response.completed。
        terminal = true
        out.push(emit(`response.${status}`, { response: snapshot(status) }))
        for (const ev of out) pending.push(ev)
        flushPending(controller)
      },
    }),
  )
}

/**
 * 从原始 Chat SSE 里补采 refusal / annotations。
 *
 * ⚠️ `aggregateSse`（stream.ts，Chat 路径共用）只聚合 content / reasoning /
 * tool_calls，不保留 refusal 与 annotations。本端点不能改它（PR5 范围），
 * 故在非流式路径上从原文补采后注入聚合结果，`toResponsesObject` 才能保真。
 */
function collectRefusalAnnotations(raw: string): { refusal: string; annotations: unknown[] } {
  let refusal = ''
  const annotations: unknown[] = []
  const seen = new Set<string>()
  const addAnnotations = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const a of list) {
      const key = JSON.stringify(a)
      if (seen.has(key)) continue
      seen.add(key)
      annotations.push(a)
    }
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice('data:'.length).trim()
    if (data === '' || data === '[DONE]') continue
    let frame: Record<string, unknown>
    try {
      const obj = JSON.parse(data) as unknown
      if (!isObject(obj)) continue
      frame = obj
    } catch {
      continue // 非 JSON 帧不参与补采（错误识别走 findUpstreamError）
    }
    const choices = Array.isArray(frame.choices) ? frame.choices : []
    for (const c of choices) {
      if (!isObject(c)) continue
      for (const holder of [c.delta, c.message]) {
        if (!isObject(holder)) continue
        if (typeof holder.refusal === 'string') refusal += holder.refusal
        addAnnotations(holder.annotations)
        if (Array.isArray(holder.content)) {
          for (const part of holder.content) {
            if (!isObject(part)) continue
            if (part.type === 'refusal' && typeof part.refusal === 'string') refusal += part.refusal
            addAnnotations(part.annotations)
          }
        }
      }
    }
  }
  return { refusal, annotations }
}

// ─────────────────────────── 入口 ───────────────────────────

/**
 * 处理 `POST /v1/responses`。
 *
 * 复用 `handleChatCompletions`：把 Responses 请求体转成 Chat 请求体，
 * 用一个**新的 Request** 调它，再把返回的 SSE 转成 Responses 的形状。
 */
export async function handleResponses(
  request: Request,
  env: Env,
  realm = 'cn',
  ctx?: ExecutionContext,
  /** 子密钥上下文（透传给 chat 处理器，用于配额记账）。 */
  subkey?: SubkeyContext,
): Promise<{ response: Response }> {
  let body: ResponsesRequest
  /*
   * 🔴 **必须走 `readJsonCapped`，不能用裸 `request.json()`**（安全缺陷，2026-12-13）。
   *
   * `/v1/chat/completions` 与 `/v1/messages` 都有请求体上限（超限回 **413**），
   * 而这个新入口手写 `request.json()` 绕过了它 ⇒ 一个 100 MB 的 body
   * 会直接吃满 Worker 的 128 MB 内存 / 打爆 CPU 预算（表现为 1101/1102），
   * 而不是一个可读的 413。
   *
   * ⚠️ 三个入口必须同口径 —— 否则「哪个体积上限生效」取决于客户端选了哪条路径。
   */
  const capped = await readJsonCapped(request, resolveMaxRequestBytes(env))
  if (!capped.ok) return { response: capped.response }
  try {
    if (!isObject(capped.value)) throw new ResponsesError('request body must be a JSON object')
    body = capped.value as ResponsesRequest
  } catch (error) {
    if (error instanceof ResponsesError) {
      return { response: errorJson(error.message) }
    }
    return { response: errorJson('请求体必须是合法 JSON') }
  }

  const model = nonEmptyString(body.model)
  if (model === undefined) return { response: errorJson('model 必填') }

  let chatBody: Record<string, unknown>
  try {
    chatBody = toChatBody(body, model)
  } catch (error) {
    if (error instanceof ResponsesError) return { response: errorJson(error.message, error.status) }
    return { response: errorJson(error instanceof Error ? error.message : String(error)) }
  }

  // ⚠️ **强制流式**去问上游：本网关的上游只支持流式（Chat 路径也是这么做的）。
  // 客户端要不要流式由 `body.stream` 决定，与「我们怎么问上游」无关。
  chatBody.stream = true

  const wantsStream = body.stream === true
  const responseId = hexId('resp')

  // ⚠️ 复用 Chat 处理器 = 复用**全部**既有能力（选号/轮转/冷却/续期/渠道指纹）。
  // 见本文件头「实现策略」的说明。
  const chatRequest = new Request(new URL('/v1/chat/completions', request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody),
    // ⚠️ 必须传客户端取消信号：不传则客户端断开后上游继续生成浪费额度，
    // 且下游 enqueue 抛错可能误罚健康账号。
    signal: request.signal,
  })
  const inner = await handleChatCompletions(chatRequest, env, realm, ctx, subkey)

  // 上游失败：把错误**原样**包成 Responses 的形状（不吞掉原因）。
  if (!inner.response.ok || inner.response.body === null) {
    const text = await readTextCapped(inner.response.body, 64 * 1024)
    let message = text
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } }
      if (typeof parsed.error?.message === 'string') message = parsed.error.message
    } catch {
      // 非 JSON：保留原文
    }
    const retryAfter = inner.response.headers.get('retry-after')
    return {
      response: errorJson(
        redactErrorText(message || `上游返回 HTTP ${inner.response.status}`),
        inner.response.status,
        retryAfter === null ? undefined : { 'retry-after': retryAfter },
      ),
    }
  }

  if (wantsStream) {
    return {
      response: new Response(toResponsesSse(inner.response.body, body, model, responseId), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        },
      }),
    }
  }

  // 非流式：先把上游的 SSE **读成字符串**再聚合。
  //
  // ⚠️ `aggregateSse` 收的是**字符串**（不是流），与 Chat 路径同一口径 ——
  // 见 `server.ts:1230-1256` 的 `nonStreamingResponse`。
  // 非流式本来就要把整条回答收齐才能返回，故这里缓冲是**必需**的；
  // 流式那条路径才是必须逐帧的（见文件头说明）。
  const reader = inner.response.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  let totalBytes = 0
  const startedAt = Date.now()
  try {
    for (;;) {
      if (Date.now() - startedAt > 30 * 60_000) {
        return { response: errorJson('上游流总时长超过上限（1800 秒），已终止', 504) }
      }
      const { done, value } = await readWithIdleTimeout(reader)
      if (done) break
      if (value === undefined) continue
      totalBytes += value.byteLength
      if (totalBytes > 16 * 1024 * 1024) {
        try { await reader.cancel() } catch { /* 已取消 */ }
        return { response: errorJson('上游响应超过上限（16777216 字节），已终止', 502) }
      }
      raw += decoder.decode(value, { stream: true })
    }
    raw += decoder.decode()
  } catch (error) {
    if (request.signal.aborted) {
      return { response: errorJson('请求已被客户端取消（连接已断开）。', 499) }
    }
    return {
      response: errorJson(
        redactErrorText(`读取上游响应失败：${error instanceof Error ? error.message : String(error)}`),
        502,
      ),
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }

  const aggregated = aggregateSse(raw, { model, now: Date.now() })
  // 补采 refusal / annotations 注入聚合结果（aggregateSse 不保留这两项）。
  const extra = collectRefusalAnnotations(raw)
  const aggregatedMessage = aggregated.choices[0]?.message as Record<string, unknown> | undefined
  if (aggregatedMessage !== undefined) {
    if (extra.refusal !== '') aggregatedMessage.refusal = extra.refusal
    if (extra.annotations.length > 0) aggregatedMessage.annotations = extra.annotations
  }

  // ## 🔴 上游错误必须显式报出，不能回一个「合法但空白」的 200（真实缺陷）
  //
  // 此前这里直接 `toResponsesObject(...)` 就返回了 —— 缺少 chat 路径那套
  // 「没内容就报错」的兜底。于是上游回 `200 + 流内错误帧`时，客户端拿到的是
  //   `200 status:"completed"`、`output[0].content[0].text == ""`
  // 即**把一次失败伪装成成功**（AGENTS：空回复比报错更糟）。
  //
  // 判据复用 `findUpstreamError` / `isContentless`（与 chat 路径同一份实现，
  // 避免「同一个 bug 只修一半」）。工具调用不算空 —— 只调用工具时 content 也是 ''。
  const upstreamError = findUpstreamError(raw)
  if (upstreamError !== undefined) {
    const { kind } = classify(0, upstreamError)
    const decision = decideError({ kind, phase: 'stream', message: upstreamError })
    return {
      response: errorJson(
        `上游错误：${redactErrorText(upstreamError)}`,
        decision.clientStatus,
        decision.retryAfterMs === undefined
          ? undefined
          : { 'retry-after': String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))) },
      ),
    }
  }
  // 纯 refusal 不是空响应：模型明确拒绝了，必须把拒绝文本回给客户端而非 502。
  if (extra.refusal === '' && isContentless(aggregated.choices[0])) {
    // ⚠️ 附上原文片段：用户要能看出「上游到底回了什么」，
    // 否则只能看到「空响应」三个字，无从判断是限流、风控还是模型名写错。
    return {
      response: errorJson(
        `上游返回了空响应（既没有正文/思考内容，也没有可识别的错误帧）。`
        + `上游原文片段：${redactErrorText(raw.trim().slice(0, 300)) || '(空)'}`,
        502,
      ),
    }
  }
  return {
    response: Response.json(toResponsesObject(body, model, aggregated, responseId), {
      headers: { 'cache-control': 'no-store' },
    }),
  }
}

/** 错误响应（Responses 风格的 error 对象）。 */
function errorJson(
  message: string,
  status = 400,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { error: { message, type: 'invalid_request_error' } },
    { status, ...(headers === undefined ? {} : { headers }) },
  )
}
