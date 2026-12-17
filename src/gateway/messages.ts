/**
 * **Anthropic Messages API** 原生入站适配。
 *
 * 暴露两个端点：
 * - `POST /v1/messages`（及别名 `/messages`）
 * - `POST /v1/messages/count_tokens`（及别名 `/messages/count_tokens`）
 *
 * ## 为什么需要它（而不是「让客户端改用 OpenAI 协议」）
 *
 * Claude Code、Anthropic 官方 SDK 只说 Messages 协议：它们发 `system` /
 * `messages[].content` 块数组 / `tool_use` / `tool_result`，并且**只解析**
 * `message_start` / `content_block_delta` 这类 SSE 事件。
 * 让用户「自己转协议」不现实 ⇒ 服务端必须自己认这套。
 *
 * ## 实现策略：与 `responses.ts` **完全同构**，只做协议外壳转换
 *
 * ```
 * Messages 请求 ──messagesToChatBody()──▶ Chat 请求体
 *                                             │
 *                                handleChatCompletions()  ← 选号/轮转/冷却/续期/子密钥记账全复用
 *                                             │
 *              ┌──────────────────────────────┴──────────────────────────────┐
 *              ▼                                                             ▼
 *   非流式：aggregateSse() → toAnthropicMessage()          流式：toAnthropicSse()
 * ```
 *
 * ⚠️ **为什么不重写一条独立路由**：那会让「Chat 路径修好的任何缺陷本端点**自动受益**」
 * 这条性质失效 —— 本项目反复踩过「同一个 bug 只修一半」（最典型的是 SSE
 * `data:` 前缀那两次）。代价是多一层转换，非常值得。
 *
 * ## 🔴 本文件最容易写错的一处：`usage` 口径与 **Responses 相反**
 *
 * | 协议 | `input_tokens` 含不含缓存命中 | 客户端怎么算上下文 |
 * |---|---|---|
 * | OpenAI Responses | **含**（命中单列在 `input_tokens_details.cached_tokens`） | `input - cached` |
 * | **Anthropic** | **不含**（命中单列在 `cache_read_input_tokens`） | `input + cache_read` |
 *
 * 上游给我们的是 **OpenAI 口径**（`prompt_tokens` 含命中）。
 * 若这里**原样透传**，Claude Code 会算 `input + cache_read` ⇒ **虚高近一倍**
 * ⇒ 过早触发自动压缩 ⇒ 用户看到「才聊了几句就压缩了」。
 * 若反过来在 Responses 那边扣减，Codex 会得负数夹到 0 ⇒ **永远不压缩**。
 *
 * ⇒ 两条腿**必须各自做对**，不能互相抄。本文件负责**扣减**（见 {@link toAnthropicUsage}）。
 *
 * ## 其余三条不能凭直觉改的协议点
 *
 * 1. **`system` 是顶层字段，不是 `messages[0]`**（Anthropic 规范），
 *    且**可以是块数组**。转成 Chat 时要拼成一条 `role: 'system'`。
 * 2. **`tool_result` 是 user 消息里的块**，而 Chat 要求它是独立的
 *    `role: 'tool'` 消息 ⇒ 必须拆开重排（见 {@link messagesToChatBody}）。
 * 3. **`tool_use.input` 必须是对象**（字典），而 Chat 的
 *    `tool_calls[].function.arguments` 是 **JSON 字符串** ⇒ 两个方向都要转，
 *    且 parse 失败时**不能抛**（那会让整轮对话失败）。
 *
 * ## 字段保真口径（PR5）：能映射就映射，不能映射就明确报错，不静默丢
 *
 * - `thinking` → Chat `reasoning_effort`（见 {@link thinkingToReasoningEffort}）；
 *   历史 `thinking` 块文本 → assistant `reasoning_content`。
 * - ⚠️ **`cache_control` 是唯一「有据降级」**：Chat 协议没有等价的缓存断点
 *   提示，Claude Code 又几乎每个请求都带它 —— 回 400 会让主路径全灭。
 *   故**剥离该字段、完整保留内容**，但必须说清：**缓存提示不生效**，
 *   本网关不假装上游会按断点缓存（上游自有缓存仍可能命中，与此无关）。
 *   形状非法的 `cache_control` 仍回 400（那是请求写错，不是能力缺失）。
 * - `redacted_thinking` 无可读文本（加密数据）：降级为
 *   `reasoning_content` 里的占位标记而非 400 —— 它会出现在 Claude Code
 *   回放的历史里，400 会把整个会话砖掉；占位则不静默、也不伪造思考内容。
 * - 其余无等价物的语义（服务端工具、`search_result`、base64/url 文档、
 *   未知块/未知 `tool_choice` 等）一律 **400 明确拒绝**，不跳过、不假装。
 */

import { SseParser, aggregateSse, detectErrorFrame, findUpstreamError, isContentless, sseHeaders, type AggregatedCompletion, type SseEvent } from './stream.js'
import { classify, decideError, readTextCapped, redactErrorText } from '../upstream/client.js'
import { handleChatCompletions, readWithIdleTimeout } from './server.js'
import { jsonError, readJsonCapped } from './http.js'
import { resolveMaxRequestBytes, type Env } from '../env.js'
import type { SubkeyContext } from './authz.js'
// ⚠️ 模型白名单的**权威校验**在完整解析之后（peek 只读前 64 KiB，可被绕过）。
import { modelAllowed } from '../store/apikeys.js'

// ─────────────────────────── 类型 ───────────────────────────

/** Anthropic `/v1/messages` 请求体（只声明我们会读取的字段）。 */
export interface MessagesRequest {
  model?: unknown
  messages?: unknown
  system?: unknown
  max_tokens?: unknown
  stop_sequences?: unknown
  stream?: unknown
  temperature?: unknown
  top_p?: unknown
  top_k?: unknown
  tools?: unknown
  tool_choice?: unknown
  thinking?: unknown
  /** `adaptive` 思考的档位载体（`{effort:'low'|'medium'|'high'|'max'}`）。 */
  output_config?: unknown
  /** 顶层缓存断点提示：Chat 无等价物，校验形状后剥离（见文件头）。 */
  cache_control?: unknown
  metadata?: unknown
}

/** 请求转换错误（入口据此回 Anthropic 形状的错误体）。 */
export class MessagesError extends Error {
  readonly status: number
  readonly errorType: string
  constructor(message: string, status = 400, errorType = 'invalid_request_error') {
    super(message)
    this.name = 'MessagesError'
    this.status = status
    this.errorType = errorType
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined
}

/**
 * 校验某块/工具上的 `cache_control` 形状（校验后由调用方剥离）。
 *
 * ⚠️ **降级口径**（见文件头）：Chat 无缓存断点等价物，合法的
 * `{type:'ephemeral', ttl?:'5m'|'1h'}` 只剥离字段、保留内容，
 * 缓存提示不生效；形状非法（非对象、未知 type/ttl）说明请求本身写错，
 * 回 400 而不是连内容一起含糊处理。
 */
export function validateCacheControl(owner: Record<string, unknown>, where: string): void {
  if (!('cache_control' in owner) || owner.cache_control === undefined) return
  const cc = owner.cache_control
  if (!isObject(cc) || cc.type !== 'ephemeral') {
    throw new MessagesError(
      `${where}.cache_control 不合法：只支持 {type:'ephemeral', ttl?:'5m'|'1h'}`
      + '（且本网关会剥离它、缓存提示不生效，内容完整保留）',
    )
  }
  if (cc.ttl !== undefined && cc.ttl !== '5m' && cc.ttl !== '1h') {
    throw new MessagesError(`${where}.cache_control.ttl 不合法：只支持 '5m' 或 '1h'`)
  }
}

/**
 * Anthropic `thinking` → Chat `reasoning_effort`。
 *
 * ## 分档（启发式，必须注释清楚）
 *
 * Anthropic 的 `budget_tokens` 是思考 token **上限**，Chat 的
 * `reasoning_effort` 只是定性档位，两者没有精确换算。分档取
 * 常见预算的量级：`<4096 → low`、`4096–16383 → medium`、
 * `>=16384 → high`（Claude Code 常用 ~10k/32k 预算，分别落 medium/high）。
 *
 * - `disabled` → `'none'`：显式保留「关思考」意图（部分 provider 认
 *   `none` 并翻成自家 disabled；不认的会忽略）。**不删除** —— 删除等于
 *   让上游按默认开思考，与用户意图相反。
 * - `adaptive` → 默认 `medium`；若同时给了 `output_config.effort`
 *   则以它为准（`max`/`xhigh` 压到 Chat 的最高档 `high`）。
 * - 未知 `type`、`budget_tokens` 缺失/非正整数、未知 `effort` ⇒ 400。
 *
 * ⚠️ **`budget_tokens >= max_tokens` 不回 400**：Anthropic 官方要求
 * `max_tokens > budget_tokens`，但此前本网关忽略 `thinking` 时这类请求
 * 是能跑的；现在为它新增 400 属于无谓打断。映射档位后由 Chat 的
 * `max_tokens` 统一封顶总输出，语义近似但不假装精确（也不擅自抬高
 * `max_tokens` —— 那会改变计费与长度预期）。
 * 同理不强制官方的 budget 下限 1024，小预算映射 `low` 即可。
 */
export function thinkingToReasoningEffort(
  thinking: unknown,
  outputConfig?: unknown,
): string | undefined {
  // `output_config.effort` 可独立出现（adaptive 的档位载体）；先校验它。
  let configEffort: string | undefined
  if (outputConfig !== undefined && outputConfig !== null) {
    if (!isObject(outputConfig)) {
      throw new MessagesError('output_config 必须是对象')
    }
    if (outputConfig.effort !== undefined) {
      const effort = outputConfig.effort
      if (effort === 'low' || effort === 'medium' || effort === 'high') {
        configEffort = effort
      } else if (effort === 'max' || effort === 'xhigh') {
        configEffort = 'high'
      } else {
        throw new MessagesError(
          `output_config.effort 不支持：${JSON.stringify(effort)}`
          + "（只支持 'low'|'medium'|'high'|'max'）",
        )
      }
    }
  }

  if (thinking === undefined || thinking === null) return configEffort
  if (!isObject(thinking)) {
    throw new MessagesError("thinking 必须是对象，例如 {type:'enabled',budget_tokens:8192}")
  }
  const type = thinking.type
  if (type === 'disabled') return 'none'
  if (type === 'adaptive') return configEffort ?? 'medium'
  if (type === 'enabled') {
    const budget = thinking.budget_tokens
    if (typeof budget !== 'number' || !Number.isInteger(budget) || budget <= 0) {
      throw new MessagesError(
        "thinking.budget_tokens 不合法：{type:'enabled'} 必须带正整数 budget_tokens",
      )
    }
    if (budget < 4096) return 'low'
    if (budget < 16384) return 'medium'
    return 'high'
  }
  throw new MessagesError(
    `thinking.type 不支持：${JSON.stringify(type)}`
    + "（只支持 'enabled'|'disabled'|'adaptive'）",
  )
}

// ─────────────────────────── 入站：Messages → Chat ───────────────────────────

/**
 * `system`（字符串或块数组）→ 纯文本。
 *
 * ⚠️ Anthropic 允许 `system` 是**块数组**（`[{type:'text',text:…}]`），
 * 而 Chat 只接受字符串。直接 `String(system)` 会得到 `[object Object]`
 * —— 那是一条**看起来正常但内容全错**的 system 提示，比报错更难发现。
 */
export function systemTextOf(system: unknown): string {
  if (system === undefined || system === null) return ''
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) {
    throw new MessagesError('system 必须是字符串或 text 块数组')
  }
  let out = ''
  for (const raw of system) {
    if (!isObject(raw)) {
      throw new MessagesError('system 块必须是对象，例如 {type:\'text\',text:\'…\'}')
    }
    // 合法 cache_control 只剥离、不丢文本（缓存提示不生效，见文件头）
    validateCacheControl(raw, 'system[]')
    if (raw.type !== 'text') {
      throw new MessagesError(
        `system 块类型不支持：${JSON.stringify(raw.type)}（system 只支持 text 块）`,
      )
    }
    if (typeof raw.text !== 'string') {
      throw new MessagesError('system text 块的 text 必须是字符串')
    }
    out += raw.text
  }
  return out
}

/**
 * Anthropic content 块数组 → Chat 的 content。
 *
 * ## 两种输出形态（**按有没有图片决定**，不能一律用数组）
 *
 * - **纯文本** ⇒ 返回**字符串**。这是 Chat 最兼容的形态；
 *   发块数组虽然也合法，但部分上游对数组形态的文本处理有差异。
 * - **含图片** ⇒ 返回块数组（`{type:'text'}` / `{type:'image_url'}`）。
 *
 * ⚠️ 图片只接受 **base64 内联**（`source.type === 'base64'`）。
 * `source.type === 'url'` **绝不**由我们去下载 —— 那是 SSRF（能打环回与云元数据
 * 端点，见 AGENTS.md §7.1.3）。故这种块**跳过并计数**，由调用方如实告知用户。
 *
 * ## 其余块的口径（不静默丢）
 *
 * - `document`：纯文本来源（`source.type:'text'` 的 text/plain，或
 *   `source.type:'content'` 的文本块）映射为文本；base64（PDF 等）/url/file
 *   来源 Chat 无等价物 ⇒ **400**（url 绝不下载，同图片的 SSRF 红线）。
 * - `thinking` / `redacted_thinking`：只允许出现在 assistant 历史里
 *   （`allowThinking`），文本进返回值 `reasoningContent`（调用方放进
 *   assistant 的 `reasoning_content`）；redacted 无可读文本，降级为
 *   占位标记（取舍见文件头）。出现在 user/tool_result 里 ⇒ 400。
 * - `search_result` 等未知语义块、放错位置的 `tool_use`/`tool_result`
 *   ⇒ **400**，不再跳过假装没看见。
 * - 合法 `cache_control` 只剥离、内容保留（缓存提示不生效，见文件头）。
 */
export function contentToChat(
  content: unknown,
  options?: { allowThinking?: boolean },
): { content: unknown; skippedImages: number; reasoningContent: string } {
  if (typeof content === 'string') {
    return { content, skippedImages: 0, reasoningContent: '' }
  }
  if (!Array.isArray(content)) {
    throw new MessagesError('content 必须是字符串或内容块数组')
  }

  let text = ''
  const parts: unknown[] = []
  let hasImage = false
  let skippedImages = 0
  const reasoningParts: string[] = []

  const pushText = (t: string): void => {
    text += t
    parts.push({ type: 'text', text: t })
  }

  for (const raw of content) {
    if (!isObject(raw)) {
      throw new MessagesError('content 块必须是对象，例如 {type:\'text\',text:\'…\'}')
    }
    validateCacheControl(raw, 'content[]')
    const type = raw.type

    if (type === 'text') {
      if (typeof raw.text !== 'string') {
        throw new MessagesError('text 块的 text 必须是字符串')
      }
      // `citations` 等元数据无 Chat 等价物：文本完整保留，引用标注降级忽略
      pushText(raw.text)
      continue
    }

    if (type === 'thinking' || type === 'redacted_thinking') {
      if (options?.allowThinking !== true) {
        throw new MessagesError(`${type} 块只允许出现在 assistant 历史消息里`)
      }
      if (type === 'thinking') {
        if (raw.thinking !== undefined && typeof raw.thinking !== 'string') {
          throw new MessagesError('thinking 块的 thinking 必须是字符串')
        }
        // `signature` 是 Anthropic 的防篡改签名，Chat 无处回放，剥离；
        // 思考文本本身完整保留进 reasoning_content。空文本（display 省略）
        // 没有可保留的内容，跳过不报错，避免打断历史回放。
        if (typeof raw.thinking === 'string' && raw.thinking !== '') {
          reasoningParts.push(raw.thinking)
        }
      } else {
        if (typeof raw.data !== 'string' || raw.data === '') {
          throw new MessagesError('redacted_thinking 块必须带非空 data 字符串')
        }
        // 加密数据不可读、Chat 也无等价物：占位标记明示「此处有被隐去的
        // 思考」，不伪造内容、不静默丢、也不 400 砖掉 Claude Code 会话。
        reasoningParts.push('[redacted_thinking omitted]')
      }
      continue
    }

    if (type === 'document') {
      const doc = documentToChatParts(raw)
      for (const part of doc.parts) {
        if (isObject(part) && part.type === 'image_url') {
          hasImage = true
          parts.push(part)
        } else if (isObject(part) && typeof part.text === 'string') {
          pushText(part.text)
        }
      }
      skippedImages += doc.skippedImages
      continue
    }

    if (type === 'image') {
      const source = isObject(raw.source) ? raw.source : undefined
      const mediaType = source === undefined ? undefined : nonEmptyString(source.media_type)
      const data = source === undefined ? undefined : nonEmptyString(source.data)
      if (source !== undefined && source.type === 'base64' && data !== undefined) {
        hasImage = true
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${mediaType ?? 'image/png'};base64,${data}` },
        })
      } else {
        // `source.type === 'url'` 或形状不认识 ⇒ **不下载、不转发**，如实计数
        skippedImages += 1
      }
      continue
    }

    if (type === 'tool_use' || type === 'tool_result') {
      // 这两类由 messagesToChat 按 role 拆分处理；走到这里说明放错了位置
      // （如 user 里的 tool_use），明确报错而不是跳过丢语义。
      throw new MessagesError(`${type} 块位置不合法（tool_use 只在 assistant、tool_result 只在 user）`)
    }

    // `search_result` 等未知语义块：Chat 无等价物，400 明示不支持，
    // 不再跳过 —— 跳过会让模型在缺一块上下文的情况下答非所问且无从排查。
    throw new MessagesError(
      `content 块类型不支持：${JSON.stringify(type)}`
      + '（只支持 text/image/document，assistant 历史另支持 thinking/tool_use）',
    )
  }

  const reasoningContent = reasoningParts.join('\n')
  if (!hasImage) return { content: text, skippedImages, reasoningContent }
  // 有图时才用块数组；纯文本块 + 图片混排
  return { content: parts, skippedImages, reasoningContent }
}

/**
 * `document` 块 → Chat 内容块（文本或图片）。
 *
 * 只映射**纯文本**来源；base64（PDF 等二进制文档）Chat 没有等价输入，
 * url 来源绝不下载（SSRF），file 来源本网关无文件存储 —— 三者都 400
 * 并写明原因。`title`/`context` 是给模型看的文档元数据，拼成文本前缀
 * 保留；`citations.enabled` 无等价物，降级忽略（正文完整保留）。
 */
function documentToChatParts(
  block: Record<string, unknown>,
): { parts: unknown[]; skippedImages: number } {
  const source = isObject(block.source) ? block.source : undefined
  if (source === undefined) {
    throw new MessagesError('document 块必须带 source 对象')
  }
  const prefixParts: string[] = []
  if (block.title !== undefined && block.title !== null) {
    if (typeof block.title !== 'string') throw new MessagesError('document.title 必须是字符串')
    if (block.title !== '') prefixParts.push(`[document: ${block.title}]`)
  }
  if (block.context !== undefined && block.context !== null) {
    if (typeof block.context !== 'string') {
      throw new MessagesError('document.context 必须是字符串')
    }
    if (block.context !== '') prefixParts.push(block.context)
  }
  const prefix = prefixParts.length > 0 ? `${prefixParts.join('\n')}\n` : ''

  if (source.type === 'text') {
    if (source.media_type !== undefined && source.media_type !== 'text/plain') {
      throw new MessagesError(
        `document 文本来源只支持 media_type 'text/plain'，收到 ${JSON.stringify(source.media_type)}`,
      )
    }
    if (typeof source.data !== 'string') {
      throw new MessagesError("document source.type='text' 时 data 必须是字符串")
    }
    return { parts: [{ type: 'text', text: prefix + source.data }], skippedImages: 0 }
  }

  if (source.type === 'content') {
    // content 来源：字符串，或 text/image 块数组（Anthropic 的自定义文档形态）
    if (typeof source.content === 'string') {
      return { parts: [{ type: 'text', text: prefix + source.content }], skippedImages: 0 }
    }
    if (!Array.isArray(source.content)) {
      throw new MessagesError("document source.type='content' 时 content 必须是字符串或块数组")
    }
    const inner = contentToChat(source.content)
    const parts: unknown[] = []
    if (prefix !== '') parts.push({ type: 'text', text: prefix })
    if (typeof inner.content === 'string') {
      if (inner.content !== '') parts.push({ type: 'text', text: inner.content })
    } else if (Array.isArray(inner.content)) {
      parts.push(...inner.content)
    }
    return { parts, skippedImages: inner.skippedImages }
  }

  if (source.type === 'base64') {
    throw new MessagesError(
      'document base64 来源（PDF 等二进制文档）不支持：Chat 上游无等价输入，'
      + '请改用 text/plain 文本来源或先抽取文本',
    )
  }
  if (source.type === 'url') {
    throw new MessagesError('document url 来源不支持：本网关不下载外部 URL（SSRF 红线）')
  }
  if (source.type === 'file') {
    throw new MessagesError('document file 来源不支持：本网关没有 Anthropic 文件存储')
  }
  throw new MessagesError(
    `document source.type 不支持：${JSON.stringify(source.type)}`
    + "（只支持 'text'|'content' 纯文本来源）",
  )
}

/**
 * Anthropic `tools` → Chat `tools`（外层都带 `type:'function'`，但内层键名不同）。
 *
 * ⚠️ 只认**自定义工具**（`type` 缺省或 `'custom'`，带 `name` + `input_schema`）。
 * 服务端工具（`web_search_20250305` / `bash_20250124` / `computer_*` 等）
 * 由 Anthropic 服务端执行，Chat 上游没有等价物 ⇒ **400 明示**，不再丢弃
 * （丢弃会让模型以为没这个工具、客户端却在等服务端执行结果）。
 * 合法 `cache_control` 只剥离（缓存提示不生效）；`strict` 保留到
 * `function.strict`。
 */
export function toolsToChat(raw: unknown): unknown[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) throw new MessagesError('tools must be an array')
  const out: unknown[] = []
  for (const item of raw) {
    if (!isObject(item)) throw new MessagesError('tools[] 必须是对象')
    validateCacheControl(item, 'tools[]')
    if (item.type !== undefined && item.type !== 'custom') {
      throw new MessagesError(
        `服务端工具不支持：type=${JSON.stringify(item.type)}`
        + `${nonEmptyString(item.name) !== undefined ? `（name=${String(item.name)}）` : ''}`
        + '；本网关只支持自定义工具（type 缺省或 custom，带 name + input_schema）',
      )
    }
    const name = nonEmptyString(item.name)
    if (name === undefined) {
      throw new MessagesError('自定义工具必须带非空 name')
    }
    if (!isObject(item.input_schema)) {
      throw new MessagesError(`工具 ${name} 缺少 input_schema 对象（Chat parameters 无从映射）`)
    }
    if (item.description !== undefined && typeof item.description !== 'string') {
      throw new MessagesError(`工具 ${name} 的 description 必须是字符串`)
    }
    if (item.strict !== undefined && typeof item.strict !== 'boolean') {
      throw new MessagesError(`工具 ${name} 的 strict 必须是布尔值`)
    }
    const fn: Record<string, unknown> = {
      name,
      description: typeof item.description === 'string' ? item.description : '',
      parameters: item.input_schema,
    }
    if (item.strict !== undefined) fn.strict = item.strict
    out.push({ type: 'function', function: fn })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Anthropic `tool_choice` → Chat `tool_choice` + 并行开关。
 *
 * `disable_parallel_tool_use:true` → Chat `parallel_tool_calls:false`；
 * 为 `false`/缺省时**不下发** `parallel_tool_calls`（不强行开启并行，
 * 让上游按自身默认）。未知 `type`、`type:'tool'` 缺 `name` ⇒ 400，
 * 不再静默当作没传。
 */
export function parseToolChoice(raw: unknown): {
  toolChoice: unknown
  parallelToolCalls: boolean | undefined
} {
  if (raw === undefined || raw === null) {
    return { toolChoice: undefined, parallelToolCalls: undefined }
  }
  if (!isObject(raw)) throw new MessagesError('tool_choice 必须是对象')
  let parallelToolCalls: boolean | undefined
  if (raw.disable_parallel_tool_use !== undefined) {
    if (typeof raw.disable_parallel_tool_use !== 'boolean') {
      throw new MessagesError('tool_choice.disable_parallel_tool_use 必须是布尔值')
    }
    if (raw.disable_parallel_tool_use) parallelToolCalls = false
  }
  const type = raw.type
  if (type === 'auto') return { toolChoice: 'auto', parallelToolCalls }
  if (type === 'any') return { toolChoice: 'required', parallelToolCalls }
  if (type === 'none') return { toolChoice: 'none', parallelToolCalls }
  if (type === 'tool') {
    const name = nonEmptyString(raw.name)
    if (name === undefined) {
      throw new MessagesError("tool_choice.type='tool' 必须带非空 name")
    }
    return { toolChoice: { type: 'function', function: { name } }, parallelToolCalls }
  }
  throw new MessagesError(
    `tool_choice.type 不支持：${JSON.stringify(type)}`
    + "（只支持 'auto'|'any'|'none'|'tool'）",
  )
}

/** Anthropic `tool_choice` → Chat `tool_choice`（并行开关见 {@link parseToolChoice}）。 */
export function toolChoiceToChat(raw: unknown): unknown {
  return parseToolChoice(raw).toolChoice
}

/**
 * 把 Anthropic 的 `messages` 转成 Chat 的 `messages`。
 *
 * ## 三个必须处理的形态差异
 *
 * 1. **`tool_use` 是 assistant 内容块** ⇒ 要提升成 Chat 的
 *    `assistant.tool_calls[]`（`arguments` 是 **JSON 字符串**）。
 * 2. **`tool_result` 是 user 内容块** ⇒ 要拆成**独立的** `role:'tool'` 消息
 *    （Chat 的强制形状），并带上 `tool_call_id`。
 * 3. 一条 user 消息里**既有 `tool_result` 又有文本**时，拆开后**顺序很重要**：
 *    先 `tool`（回应上一轮的调用），再 `user`（本轮新输入）。顺序反了会让
 *    上游认为「工具结果没有对应的调用」而报配对错误。
 *
 * 另外：历史 `thinking` 文本 → assistant `reasoning_content`；
 * `tool_result.is_error:true` → tool 消息内容前缀 `[tool_error]` +
 * 保留 `is_error:true` 字段（Chat 标准无此字段，前缀保证任何上游都看得懂
 * 「这是失败结果」，字段供能特化的 provider 使用，如 minimax）。
 * 未知 role / 畸形块一律 400，不再降级成 user 或跳过。
 */
export function messagesToChat(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) throw new MessagesError('messages 必须是数组')
  const out: unknown[] = []

  for (const item of raw) {
    if (!isObject(item)) throw new MessagesError('messages[] 必须是对象')
    const role = nonEmptyString(item.role)
    const content = item.content
    if (typeof content !== 'string' && !Array.isArray(content)) {
      throw new MessagesError('messages[].content 必须是字符串或内容块数组')
    }

    // ── assistant：可能有 thinking / tool_use 块 ──
    if (role === 'assistant') {
      const toolCalls: unknown[] = []
      const restBlocks: unknown[] = []
      if (Array.isArray(content)) {
        for (const block of content) {
          if (isObject(block) && block.type === 'tool_use') {
            validateCacheControl(block, 'content[]')
            const id = nonEmptyString(block.id)
            const name = nonEmptyString(block.name)
            if (id === undefined || name === undefined) {
              throw new MessagesError('tool_use 块必须带非空 id 与 name')
            }
            if (block.input !== undefined && !isObject(block.input)) {
              throw new MessagesError(`tool_use ${name} 的 input 必须是对象`)
            }
            toolCalls.push({
              id,
              type: 'function',
              function: {
                name,
                // ⚠️ Chat 要 JSON **字符串**；Anthropic 给的是对象。
                arguments: JSON.stringify(isObject(block.input) ? block.input : {}),
              },
            })
            continue
          }
          restBlocks.push(block)
        }
      }
      const { content: chatContent, reasoningContent } = typeof content === 'string'
        ? { content, reasoningContent: '' }
        : contentToChat(restBlocks, { allowThinking: true })
      const message: Record<string, unknown> = { role: 'assistant', content: chatContent }
      if (reasoningContent !== '') message.reasoning_content = reasoningContent
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      out.push(message)
      continue
    }

    // ── user：可能含多个 tool_result ⇒ 拆成独立的 tool 消息 ──
    if (role === 'user') {
      const toolResults: Array<Record<string, unknown>> = []
      // tool_result 里的图片：Chat 的 tool 消息只接受字符串，图片单独
      // 拆成紧随其后的 user 消息保留（不静默丢截图类工具结果）。
      const toolImages: unknown[] = []
      // 非 tool_result 的部分（文本 + 图片）
      const restBlocks: unknown[] = []

      if (Array.isArray(content)) {
        for (const block of content) {
          if (isObject(block) && block.type === 'tool_result') {
            validateCacheControl(block, 'content[]')
            const callId = nonEmptyString(block.tool_use_id)
            if (callId === undefined) {
              throw new MessagesError('tool_result 块必须带非空 tool_use_id')
            }
            if (block.is_error !== undefined && typeof block.is_error !== 'boolean') {
              throw new MessagesError('tool_result.is_error 必须是布尔值')
            }
            // `content` 可能是字符串、块数组或缺省；Chat 的 tool 只接受字符串
            let text = ''
            if (typeof block.content === 'string') {
              text = block.content
            } else if (block.content !== undefined && block.content !== null) {
              const converted = contentToChat(block.content)
              if (typeof converted.content === 'string') {
                text = converted.content
              } else if (Array.isArray(converted.content)) {
                for (const part of converted.content) {
                  if (isObject(part) && part.type === 'image_url') {
                    toolImages.push(part)
                  } else if (isObject(part) && typeof part.text === 'string') {
                    text += part.text
                  }
                }
              }
            }
            const isError = block.is_error === true
            const message: Record<string, unknown> = {
              role: 'tool',
              tool_call_id: callId,
              // Chat 标准无 is_error：前缀标记保证任何上游都看得懂失败语义，
              // 字段本身另行保留供 provider 特化；false/缺省不加任何标记。
              content: isError ? (text === '' ? '[tool_error]' : `[tool_error] ${text}`) : text,
            }
            if (isError) message.is_error = true
            toolResults.push(message)
            continue
          }
          restBlocks.push(block)
        }
      } else if (typeof content === 'string') {
        restBlocks.push({ type: 'text', text: content })
      }

      // ⚠️ 顺序：先全部 tool（回应上一轮，保持配对连续），
      // 再 tool_result 的图片 user 消息，最后同轮 user 文本。
      for (const tr of toolResults) out.push(tr)
      if (toolImages.length > 0) {
        out.push({
          role: 'user',
          content: [{ type: 'text', text: '[tool_result image]' }, ...toolImages],
        })
      }

      // 剩余部分若为空则**不产生** user 消息（纯工具结果轮次）
      if (restBlocks.length > 0) {
        const { content: chatContent } = contentToChat(restBlocks)
        // 纯文本块已被压成字符串；空串则不产生空消息
        if (!(typeof chatContent === 'string' && chatContent === '')) {
          out.push({ role: 'user', content: chatContent })
        }
      }
      continue
    }

    // Anthropic 的 messages 里只有 user/assistant；`system` 应走顶层字段。
    // 未知 role 明确 400，不再降级成 user（降级会把系统提示的优先级
    // 悄悄改掉，比报错更难发现）。
    throw new MessagesError(
      `messages[].role 不支持：${JSON.stringify(item.role)}`
      + "（只支持 'user'|'assistant'，系统提示请用顶层 system 字段）",
    )
  }

  return out
}

/**
 * 一个 Messages 请求 → Chat 请求体。
 *
 * @param model 已解析出的模型名（**含 `provider/` 前缀**，由外层决定保留或剥离）
 */
export function messagesToChatBody(body: MessagesRequest, model: string): Record<string, unknown> {
  const messages = messagesToChat(body.messages)
  if (messages.length === 0) throw new MessagesError('messages 不能为空')

  const system = systemTextOf(body.system)
  if (system !== '') {
    // ⚠️ 系统提示必须**排在最前**（Chat 的语义要求）
    messages.unshift({ role: 'system', content: system })
  }

  // ⚠️ **`max_tokens` 必须校验为必填**（黑盒排查实测，2026-11-27）
  //
  // Anthropic 规范里 `max_tokens` 是**必填**。此前缺省时被**静默省略** ——
  // 于是上游按自己的默认上限生成，客户端拿到的可能是超长回答，
  // 而客户端以为「没限制」。更糟的是：这是一个**规范违例**，
  // 任何合规的客户端都不会这么发，说明我们漏了校验。
  //
  // ⚠️ 但**必须区分**「缺省」与「传了非法值」：两者都该 400，
  //    且文案要说清楚该传什么。
  const maxTokens = positiveInt(body.max_tokens)
  if (maxTokens === undefined) {
    throw new MessagesError('max_tokens 必填（必须是正整数，例如 1024）')
  }

  const chat: Record<string, unknown> = {
    model,
    messages,
    max_tokens: maxTokens,
  }

  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    chat.temperature = body.temperature
  }
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) {
    chat.top_p = body.top_p
  }
  // ⚠️ `top_k` 在 Chat 里**不存在**（OpenAI 无该参数）。**静默丢弃**而不报错：
  // 报错会让 Claude Code 每次请求都失败（它默认就带 top_k）。
  // 代价是采样略有差异，但那不影响可用性。
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    chat.stop = body.stop_sequences.filter((s): s is string => typeof s === 'string')
  }

  const tools = toolsToChat(body.tools)
  if (tools !== undefined) chat.tools = tools
  const { toolChoice, parallelToolCalls } = parseToolChoice(body.tool_choice)
  if (toolChoice !== undefined) chat.tool_choice = toolChoice
  if (parallelToolCalls !== undefined) chat.parallel_tool_calls = parallelToolCalls

  // `thinking` → `reasoning_effort`（分档与取舍见 thinkingToReasoningEffort）
  const reasoningEffort = thinkingToReasoningEffort(body.thinking, body.output_config)
  if (reasoningEffort !== undefined) chat.reasoning_effort = reasoningEffort

  // 顶层 `cache_control`：校验形状后剥离，缓存提示不生效（见文件头）
  validateCacheControl(body as Record<string, unknown>, 'request')

  return chat
}

// ─────────────────────────── 出站：Chat → Messages ───────────────────────────

export type AnthropicStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'tool_use'
  | 'stop_sequence'
  | 'refusal'

/** 上游 `finish_reason` → Anthropic `stop_reason`。 */
export function toAnthropicStopReason(
  finishReason: string | null | undefined,
  hasToolCalls = false,
): AnthropicStopReason {
  const fr = typeof finishReason === 'string' ? finishReason.trim().toLowerCase() : ''
  if (fr === 'length' || fr === 'max_tokens') return 'max_tokens'
  if (fr === 'tool_calls' || fr === 'function_call' || hasToolCalls) return 'tool_use'
  if (fr === 'stop_sequence') return 'stop_sequence'
  if (fr === 'content_filter') return 'refusal'
  return 'end_turn'
}

/**
 * 上游 Chat `usage` → Anthropic `usage`。
 *
 * ## 🔴 这里必须**扣减**缓存命中（与 `responses.ts` 相反）
 *
 * 上游给的是 OpenAI 口径：`prompt_tokens` **含**缓存命中，
 * 命中量在 `prompt_tokens_details.cached_tokens`。
 *
 * Anthropic 口径要求 `input_tokens` **不含**缓存命中，命中单列在
 * `cache_read_input_tokens`。Claude Code 用
 * `input_tokens + cache_read_input_tokens` 算总上下文 ——
 *
 * - **不扣减** ⇒ 总数 = 含命中 + 命中 = **虚高近一倍** ⇒ 过早触发自动压缩；
 * - 扣减后 ⇒ 总数与上游真实 prompt 一致。
 *
 * ⚠️ `Math.max(0, …)` 是**防御**，不是正常路径：上游理论上
 * `cached <= prompt`，但若它下发不一致（本项目见过上游字段自相矛盾），
 * 负数会让 Claude Code 的占用条算出负值。
 */
export function toAnthropicUsage(raw: unknown): Record<string, unknown> {
  if (!isObject(raw)) return { input_tokens: 0, output_tokens: 0 }

  const prompt = typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens)
    ? raw.prompt_tokens
    : 0
  const completion = typeof raw.completion_tokens === 'number' && Number.isFinite(raw.completion_tokens)
    ? raw.completion_tokens
    : 0

  const details = isObject(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const cachedRaw = details !== undefined && typeof details.cached_tokens === 'number'
    ? details.cached_tokens
    : 0
  const cacheRead = Number.isFinite(cachedRaw) && cachedRaw > 0 ? cachedRaw : 0

  const usage: Record<string, unknown> = {
    input_tokens: Math.max(0, prompt - cacheRead),
    output_tokens: Math.max(0, completion),
  }
  // ⚠️ 只在真的有时才发该字段：发 `0` 会让部分客户端显示「缓存 0 tokens」的噪声
  if (cacheRead > 0) usage.cache_read_input_tokens = cacheRead
  return usage
}

/** 工具参数字符串 → `tool_use.input` 对象（协议要求必须是字典）。 */
export function parseToolUseInput(rawArgs: unknown): Record<string, unknown> {
  if (isObject(rawArgs)) return rawArgs
  if (typeof rawArgs !== 'string' || rawArgs.trim() === '') return {}
  try {
    const parsed = JSON.parse(rawArgs) as unknown
    if (isObject(parsed)) return parsed
    if (parsed === null || parsed === undefined) return {}
    // 非对象的合法 JSON（数字/数组）⇒ 包一层，保住原值
    return { value: parsed }
  } catch {
    // ⚠️ **解析失败不抛错**：一次工具参数畸形不该让整轮对话失败。
    // 保留原文进 `raw`，让用户/上游都能看出原始内容。
    return { raw: rawArgs }
  }
}

/** 生成一个 Anthropic 形状的 message id（`msg_` 前缀）。 */
function messageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  return `msg_${hex}`
}

/** 把聚合后的 Chat completion 转成 Anthropic message 对象（**非流式**）。 */
export function toAnthropicMessage(
  model: string,
  completion: AggregatedCompletion,
  id = messageId(),
): Record<string, unknown> {
  const choice = (Array.isArray(completion.choices) ? completion.choices[0] : undefined) as
    | Record<string, unknown>
    | undefined
  const message = isObject(choice?.message) ? choice.message : {}
  const text = typeof message.content === 'string' ? message.content : ''
  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []

  const content: unknown[] = []
  // ⚠️ 空文本块**不发**：Anthropic 客户端对「只有一个空 text 块」会显示空白回复，
  // 而真实原因是上游没产出内容（那该在别处报错，不该伪装成一个空块）。
  if (text !== '') content.push({ type: 'text', text })

  for (const raw of rawToolCalls) {
    if (!isObject(raw)) continue
    const fn = isObject(raw.function) ? raw.function : undefined
    const name = nonEmptyString(fn?.name)
    if (name === undefined) continue
    content.push({
      // ⚠️ `id` 必须沿用上游给的那个：它是下一轮 `tool_result.tool_use_id`
      // 的对应键，自造会让配对断裂。
      id: nonEmptyString(raw.id) ?? `toolu_${content.length}`,
      type: 'tool_use',
      name,
      input: parseToolUseInput(fn?.arguments),
    })
  }

  const hasToolUse = content.some((c) => isObject(c) && c.type === 'tool_use')
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: toAnthropicStopReason(
      typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined,
      hasToolUse,
    ),
    stop_sequence: null,
    usage: toAnthropicUsage(completion.usage),
  }
}

/**
 * 上游 SSE → Anthropic SSE 事件流（**逐帧**，禁整包缓冲）。
 *
 * ## 事件序列（Anthropic 官方规范，顺序不能错）
 *
 * ```
 * message_start          {message:{id,type,role,model,content:[],usage:{input_tokens,...}}}
 * content_block_start    {index, content_block:{type:'text',text:''}}
 * content_block_delta    {index, delta:{type:'text_delta',text:'…'}}
 * content_block_stop     {index}
 * [tool_use 时：content_block_start{type:'tool_use'} + input_json_delta…]
 * message_delta          {delta:{stop_reason,stop_sequence}, usage:{output_tokens}}
 * message_stop
 * [上游沉默期间穿插：event: ping]
 * ```
 *
 * ⚠️ **`message_start` 在 TransformStream `start` 里立即发**，不等首帧：
 * 上游思考/排队时客户端能先建消息上下文，也证明连接活着。
 * 沉默超过 `pingIntervalMs`（默认 15s）发 Anthropic `ping` 心跳；
 * 有上游数据就重置计时，终态（message_stop / error / 下游取消）后停表。
 *
 * ⚠️ **并行工具按上游 `tool_calls[].index` 分状态**：交错分片各开一个
 * Anthropic 块、各 index 独立 `content_block_stop`；同一 index 后续
 * 分片 name 为空（或重复同名）不重开。无 index 时按 id、再按 name 推断
 * 归属（无标识的纯参数分片归最近活跃的工具），不把参数串到别的工具。
 * 文本与工具交错时文本块先关再续工具分片、工具未关时文本另开新块，
 * 块 index 单调分配、永不重号。
 */
export function toAnthropicSse(
  upstream: ReadableStream<Uint8Array>,
  model: string,
  id = messageId(),
  options?: { pingIntervalMs?: number },
): ReadableStream<Uint8Array> {
  const pingIntervalMs = options?.pingIntervalMs ?? 15_000
  if (!Number.isFinite(pingIntervalMs) || pingIntervalMs < 0) {
    throw new RangeError('pingIntervalMs 必须是非负有限数（0 表示关闭心跳）')
  }
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const parser = new SseParser()
  let terminal = false
  let started = false
  /** 块序号单调分配器：谁开新块谁取下一个号，永不重号（防客户端按 index 覆盖）。 */
  let nextBlockIndex = 0
  let textIndex = -1
  let textOpen = false
  let finalUsage: Record<string, unknown> = { input_tokens: 0, output_tokens: 0 }
  let finishReason: string | undefined
  let sawToolUse = false

  /** 一个上游工具调用的流式状态（按 index/id/name 归属，见文件头注释）。 */
  interface ToolState {
    /** Anthropic 块 index；-1 表示还没开块（等 name 到齐，参数先缓冲）。 */
    blockIndex: number
    id: string
    name: string
    open: boolean
    /** name 未到先到的参数分片，开块后补发。 */
    bufferedArgs: string
    /** 最近活跃序号：无标识参数分片归最近活跃者。 */
    lastActive: number
  }
  const toolsByKey = new Map<string, ToolState>()
  let activitySeq = 0
  let anonymousSeq = 0

  let pingTimer: ReturnType<typeof setTimeout> | undefined
  let streamController: TransformStreamDefaultController<Uint8Array> | undefined

  // 输出先攒字符串、按上游 chunk 批量 encode 一次再 enqueue：
  // 逐事件 encode+enqueue 是本路径主要 CPU 开销（2000 帧约 11ms）。
  // 事件顺序不变；心跳只在沉默期发，此时 pending 必为空。
  const pending: string[] = []
  const emit = (_controller: TransformStreamDefaultController<Uint8Array>, event: string, data: unknown): void => {
    pending.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  /** 正文 delta 是最高频事件：模板拼装省对象分配，输出字节与 JSON.stringify 一致。 */
  const emitTextDelta = (index: number, text: string): void => {
    pending.push(
      `event: content_block_delta\ndata: {"type":"content_block_delta","index":${index},"delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n`,
    )
  }
  const flushPending = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    if (pending.length === 0) return
    controller.enqueue(encoder.encode(pending.join('')))
    pending.length = 0
  }

  const stopPing = (): void => {
    if (pingTimer !== undefined) {
      clearTimeout(pingTimer)
      pingTimer = undefined
    }
  }

  /** 重置心跳计时：上游有动静就不发 ping，沉默满间隔才发并续排。 */
  const armPing = (): void => {
    stopPing()
    if (terminal || pingIntervalMs === 0 || streamController === undefined) return
    pingTimer = setTimeout(() => {
      pingTimer = undefined
      if (terminal || streamController === undefined) return
      try {
        flushPending(streamController)
        emit(streamController, 'ping', { type: 'ping' })
        flushPending(streamController)
      } catch {
        // 下游已取消（enqueue 抛错）：停表，不再打扰
        terminal = true
        return
      }
      armPing()
    }, pingIntervalMs)
    // Node 下 unref，避免心跳表拖住进程退出；Workers 的 timer 是数字、无 unref
    const timer = pingTimer as unknown as { unref?: () => void }
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
  }

  const ensureStart = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    if (started) return
    started = true
    emit(controller, 'message_start', {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        // ⚠️ `input_tokens` 在流式里**先给 0**，真实值在 message_delta 里补
        // —— 这与 Anthropic 官方行为一致（它们在末尾才结算 input）。
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }

  const closeText = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    if (!textOpen) return
    textOpen = false
    emit(controller, 'content_block_stop', { type: 'content_block_stop', index: textIndex })
  }

  const openToolBlock = (
    controller: TransformStreamDefaultController<Uint8Array>,
    state: ToolState,
  ): void => {
    closeText(controller)
    const toolIndex = nextBlockIndex
    nextBlockIndex += 1
    state.blockIndex = toolIndex
    state.open = true
    sawToolUse = true
    emit(controller, 'content_block_start', {
      type: 'content_block_start',
      index: state.blockIndex,
      content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} },
    })
    if (state.bufferedArgs !== '') {
      emit(controller, 'content_block_delta', {
        type: 'content_block_delta',
        index: state.blockIndex,
        delta: { type: 'input_json_delta', partial_json: state.bufferedArgs },
      })
      state.bufferedArgs = ''
    }
  }

  const closeTool = (
    controller: TransformStreamDefaultController<Uint8Array>,
    state: ToolState,
  ): void => {
    if (!state.open) return
    state.open = false
    emit(controller, 'content_block_stop', { type: 'content_block_stop', index: state.blockIndex })
  }

  /**
   * 判定一个 tool_calls 分片归哪个工具状态。
   *
   * 优先级：显式 `index` > `id` > `name`（同名取最近活跃的未关者）>
   * 最近活跃者（纯参数分片）。同 index/id 出现**不同 name** 视为上游
   * 复用了标识发新调用：关旧块、开新状态，不把两个调用拼成一个。
   * 无 index/id 时同名连续调用与「每帧重复 name」不可区分，按后者
   * 合并（注释明示，这是无标识协议的固有歧义）。
   */
  const resolveTool = (
    controller: TransformStreamDefaultController<Uint8Array>,
    td: Record<string, unknown>,
    name: string | undefined,
  ): ToolState => {
    const rawIndex = td.index
    const index = typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0
      ? rawIndex
      : undefined
    const callId = nonEmptyString(td.id)

    let key: string | undefined
    if (index !== undefined) key = `idx:${index}`
    else if (callId !== undefined) key = `id:${callId}`

    let state = key !== undefined ? toolsByKey.get(key) : undefined
    if (state === undefined && key === undefined) {
      // 无 index/id：按 name 找同名未关者；纯参数分片找最近活跃者
      const candidates = [...toolsByKey.values()].filter((s) => s.open || s.blockIndex === -1)
      if (name !== undefined) {
        state = candidates
          .filter((s) => s.name === name)
          .sort((a, b) => b.lastActive - a.lastActive)[0]
      } else {
        state = candidates.sort((a, b) => b.lastActive - a.lastActive)[0]
      }
    }

    if (state !== undefined && name !== undefined && state.name !== '' && state.name !== name) {
      // 标识被复用给另一个工具：关旧块，下面新建状态顶替该 key
      closeTool(controller, state)
      state = undefined
    }

    if (state === undefined) {
      anonymousSeq += 1
      state = {
        blockIndex: -1,
        id: callId ?? `toolu_${anonymousSeq}`,
        name: name ?? '',
        open: false,
        bufferedArgs: '',
        lastActive: 0,
      }
      toolsByKey.set(key ?? `anon:${anonymousSeq}`, state)
    } else {
      if (callId !== undefined && state.id.startsWith('toolu_')) state.id = callId
      if (name !== undefined && state.name === '') state.name = name
    }
    activitySeq += 1
    state.lastActive = activitySeq
    return state
  }

  const processEvent = (
    ev: SseEvent,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): void => {
    if (terminal) return
    const payload = ev.data.trim()
    if (payload === '' || payload === '[DONE]') return
    let chunk: Record<string, unknown>
    try {
      const parsed = JSON.parse(payload) as unknown
      if (!isObject(parsed)) return
      chunk = parsed
    } catch {
      return
    }
    ensureStart(controller)
    const errMsg = detectErrorFrame(chunk)
    if (errMsg !== undefined) {
      terminal = true
      stopPing()
      emit(controller, 'error', {
        type: 'error',
        error: { type: 'api_error', message: redactErrorText(errMsg) },
      })
      return
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    const choice = choices.length > 0 && isObject(choices[0]) ? choices[0] : undefined
    const delta = isObject(choice?.delta) ? choice.delta : undefined
    const piece = delta !== undefined && typeof delta.content === 'string' ? delta.content : ''
    if (piece !== '') {
      if (!textOpen) {
        // 工具块可保持打开（并行交错），文本另开新块，index 不撞
        textIndex = nextBlockIndex
        nextBlockIndex += 1
        textOpen = true
        emit(controller, 'content_block_start', {
          type: 'content_block_start',
          index: textIndex,
          content_block: { type: 'text', text: '' },
        })
      }
      emitTextDelta(textIndex, piece)
    }
    const toolDeltas = delta !== undefined && Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const td of toolDeltas) {
      if (!isObject(td)) continue
      const fn = isObject(td.function) ? td.function : undefined
      const name = nonEmptyString(fn?.name)
      const argsPiece = typeof fn?.arguments === 'string' ? fn.arguments : ''
      if (name === undefined && argsPiece === '' && nonEmptyString(td.id) === undefined
        && td.index === undefined) {
        continue // 空分片不建状态
      }
      const state = resolveTool(controller, td, name)
      if (!state.open && state.name !== '') {
        // 开新工具块前先关文本块（文本段落到此结束）
        openToolBlock(controller, state)
      } else if (state.open && textOpen) {
        // 工具分片续上时关掉中间的文本块，顺序保持合法
        closeText(controller)
      }
      if (argsPiece !== '') {
        if (state.open) {
          emit(controller, 'content_block_delta', {
            type: 'content_block_delta',
            index: state.blockIndex,
            delta: { type: 'input_json_delta', partial_json: argsPiece },
          })
        } else {
          state.bufferedArgs += argsPiece
        }
      }
    }
    if (isObject(chunk.usage)) finalUsage = toAnthropicUsage(chunk.usage)
    if (choice !== undefined && typeof choice.finish_reason === 'string') {
      finishReason = choice.finish_reason
    }
  }

  const failStream = (
    controller: TransformStreamDefaultController<Uint8Array>,
    message: string,
  ): void => {
    if (terminal) return
    terminal = true
    stopPing()
    ensureStart(controller)
    emit(controller, 'error', {
      type: 'error',
      error: { type: 'api_error', message: redactErrorText(message) },
    })
  }

  // TransformStream 提供背压；下游 cancel 经 pipeThrough 传播到上游 reader
  return upstream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      streamController = controller
      // 立即发 message_start，不等上游首帧；随后开始心跳计时
      ensureStart(controller)
      flushPending(controller)
      armPing()
    },
    transform(chunk, controller) {
      armPing() // 上游有动静：重置沉默计时
      try {
        for (const ev of parser.push(decoder.decode(chunk, { stream: true }))) {
          processEvent(ev, controller)
        }
      } catch (error) {
        failStream(controller, error instanceof Error ? error.message : String(error))
      }
      flushPending(controller)
    },
    flush(controller) {
      stopPing()
      if (!terminal) {
        try {
          const events = [...parser.push(decoder.decode()), ...parser.finish()]
          for (const ev of events) processEvent(ev, controller)
        } catch { /* 尾帧损坏按已有内容收尾 */ }
      }
      if (terminal) {
        flushPending(controller) // 尾帧触发的 error 事件也要发出去
        return // 已发 error，不再补 message_stop 伪装成功
      }
      ensureStart(controller)
      closeText(controller)
      // 各工具块独立 stop，按块 index 顺序收尾
      const openTools = [...toolsByKey.values()]
        .filter((s) => s.open)
        .sort((a, b) => a.blockIndex - b.blockIndex)
      for (const state of openTools) closeTool(controller, state)
      emit(controller, 'message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: toAnthropicStopReason(finishReason, sawToolUse),
          stop_sequence: null,
        },
        usage: finalUsage,
      })
      emit(controller, 'message_stop', { type: 'message_stop' })
      terminal = true
      flushPending(controller)
    },
  }))
}

// ─────────────────────────── 入口 ───────────────────────────

/** Anthropic 形状的错误响应。 */
export function anthropicErrorJson(
  message: string,
  status = 400,
  errorType = 'invalid_request_error',
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(
    { type: 'error', error: { type: errorType, message } },
    { status, headers: { 'cache-control': 'no-store', ...(extraHeaders ?? {}) } },
  )
}

/**
 * 把 `readJsonCapped` 的失败响应翻成 Anthropic 形状。
 *
 * `/v1/messages` 与 `count_tokens` 共用：体过大（413）/JSON 非法（400）
 * 都不能把 OpenAI 形状的错误体漏给只认 Anthropic 形状的客户端。
 */
async function anthropicErrorFromCapped(response: Response): Promise<Response> {
  const text = await readTextCapped(response.body, 64 * 1024)
  let message = '请求体不合法'
  try {
    const obj = JSON.parse(text) as { error?: { message?: unknown } }
    if (typeof obj.error?.message === 'string') message = obj.error.message
  } catch {
    // 保留默认文案
  }
  return anthropicErrorJson(message, response.status, 'invalid_request_error')
}

/**
 * 处理 `POST /v1/messages`。
 *
 * 与 `handleResponses` **完全同构**（见文件头的策略说明）。
 */
export async function handleMessages(
  request: Request,
  env: Env,
  realm = 'cn',
  ctx?: ExecutionContext,
  subkey?: SubkeyContext,
): Promise<{ response: Response }> {
  const parsed = await readJsonCapped(request, resolveMaxRequestBytes(env))
  if (!parsed.ok) {
    // ⚠️ 体过大/JSON 非法要翻成 **Anthropic 形状**（客户端只认这个）
    return { response: await anthropicErrorFromCapped(parsed.response) }
  }
  const body = parsed.value
  if (!isObject(body)) {
    return { response: anthropicErrorJson('request body must be a JSON object') }
  }
  const req = body as MessagesRequest

  const model = nonEmptyString(req.model)
  if (model === undefined) return { response: anthropicErrorJson('model 必填') }

  let chatBody: Record<string, unknown>
  try {
    chatBody = messagesToChatBody(req, model)
  } catch (error) {
    if (error instanceof MessagesError) {
      return { response: anthropicErrorJson(error.message, error.status, error.errorType) }
    }
    return {
      response: anthropicErrorJson(error instanceof Error ? error.message : String(error)),
    }
  }

  // ⚠️ 强制流式问上游（本网关的上游只支持流式；Chat 路径同理）。
  chatBody.stream = true

  const wantsStream = req.stream === true
  const id = messageId()

  const chatRequest = new Request(new URL('/v1/chat/completions', request.url), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(chatBody),
    // ⚠️ 必须传客户端取消信号：不传则客户端断开后上游继续生成浪费额度，
    // 且下游 enqueue 抛错可能误罚健康账号。
    signal: request.signal,
  })
  const inner = await handleChatCompletions(chatRequest, env, realm, ctx, subkey)

  if (!inner.response.ok || inner.response.body === null) {
    const text = await readTextCapped(inner.response.body, 64 * 1024)
    let message = text
    try {
      const obj = JSON.parse(text) as { error?: { message?: unknown } }
      if (typeof obj.error?.message === 'string') message = obj.error.message
    } catch {
      // 非 JSON：保留原文
    }
    const retryAfter = inner.response.headers.get('retry-after')
    return {
      response: anthropicErrorJson(
        redactErrorText(message || `上游返回 HTTP ${inner.response.status}`),
        inner.response.status,
        'api_error',
        retryAfter === null ? undefined : { 'retry-after': retryAfter },
      ),
    }
  }

  if (wantsStream) {
    return {
      response: new Response(toAnthropicSse(inner.response.body, model, id), {
        status: 200,
        headers: sseHeaders(),
      }),
    }
  }

  // 非流式：必须收齐才能返回（缓冲是**必需**的，见 `responses.ts` 同处说明）
  const reader = inner.response.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  let totalBytes = 0
  const startedAt = Date.now()
  try {
    for (;;) {
      if (Date.now() - startedAt > 30 * 60_000) {
        return { response: anthropicErrorJson('上游流总时长超过上限（1800 秒），已终止', 504, 'api_error') }
      }
      const { done, value } = await readWithIdleTimeout(reader)
      if (done) break
      if (value === undefined) continue
      totalBytes += value.byteLength
      if (totalBytes > 16 * 1024 * 1024) {
        try { await reader.cancel() } catch { /* 已取消 */ }
        return { response: anthropicErrorJson('上游响应超过上限（16777216 字节），已终止', 502, 'api_error') }
      }
      raw += decoder.decode(value, { stream: true })
    }
    raw += decoder.decode()
  } catch (error) {
    if (request.signal.aborted) {
      return { response: anthropicErrorJson('请求已被客户端取消（连接已断开）。', 499, 'api_error') }
    }
    return {
      response: anthropicErrorJson(
        redactErrorText(`读取上游响应失败：${error instanceof Error ? error.message : String(error)}`),
        502,
        'api_error',
      ),
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略 */ }
  }

  const aggregated = aggregateSse(raw, { model, now: Date.now() })

  // ## 🔴 上游错误必须显式报出，不能回一个「合法但空白」的 200（真实缺陷）
  //
  // 此前这里直接 `toAnthropicMessage(...)` 返回 —— 缺少 chat 路径那套兜底。
  // 上游回 `200 + 流内错误帧` 时，客户端拿到的是
  //   `200 content: []`、`stop_reason:"end_turn"`
  // ⇒ Claude Code 会把它当成「模型什么也没说」，而**完全看不到真实原因**。
  //
  // 判据复用 `findUpstreamError` / `isContentless`（与 chat 路径同一份实现）。
  const upstreamError = findUpstreamError(raw)
  if (upstreamError !== undefined) {
    const { kind } = classify(0, upstreamError)
    const decision = decideError({ kind, phase: 'stream', message: upstreamError })
    return {
      response: anthropicErrorJson(
        `上游错误：${redactErrorText(upstreamError)}`,
        decision.clientStatus,
        'api_error',
        decision.retryAfterMs === undefined
          ? undefined
          : { 'retry-after': String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))) },
      ),
    }
  }
  if (isContentless(aggregated.choices[0])) {
    return {
      response: anthropicErrorJson(
        `上游返回了空响应（既没有正文/思考内容，也没有可识别的错误帧）。`
        + `上游原文片段：${redactErrorText(raw.trim().slice(0, 300)) || '(空)'}`,
        502,
        'api_error',
      ),
    }
  }
  return {
    response: Response.json(toAnthropicMessage(model, aggregated, id), {
      headers: { 'cache-control': 'no-store' },
    }),
  }
}

/**
 * 纯文本的 token 估算（启发式，非精确 tokenizer）。
 *
 * ASCII 约 3.5 字符/token（比英文常见的 4 略保守、宁高不低），
 * 非 ASCII（中文等）约 1 字符/token。按码点遍历，避免代理对误计。
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0
  let nonAscii = 0
  // charCodeAt 循环替代 for...of + codePointAt（迭代器协议开销大）；
  // 计数口径与按码点遍历一致：代理对算 1 个非 ASCII，孤代理也算 1 个。
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 128) {
      ascii += 1
    } else {
      nonAscii += 1
      // 高代理后跟低代理 ⇒ 同一个码点，跳过低代理避免重复计数
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) i += 1
      }
    }
  }
  return Math.ceil(ascii / 3.5) + nonAscii
}

/**
 * 任意 JSON 值的 token 估算（工具 input / input_schema 用）。
 *
 * 只计**语义内容**：字符串值、键名文本、标量各 1；不计 JSON 的
 * 引号/括号/转义等结构字符（旧实现把整个请求体 JSON.stringify 后
 * 按字符估，连 `role`/`content`/`type` 这些协议键名都算了 token）。
 */
function estimateJsonTokens(value: unknown): number {
  if (typeof value === 'string') return estimateTextTokens(value)
  if (typeof value === 'number' || typeof value === 'boolean') return 1
  if (value === null || value === undefined) return 0
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + estimateJsonTokens(item), 0)
  }
  if (isObject(value)) {
    let sum = 0
    for (const [key, item] of Object.entries(value)) {
      sum += estimateTextTokens(key) + estimateJsonTokens(item)
    }
    return sum
  }
  return 0
}

/** 图片固定估算：Anthropic 按像素计（约 w*h/750），无尺寸信息时取典型截图量级。 */
const IMAGE_TOKEN_ESTIMATE = 1600
/** 每条消息的角色/分隔开销估算。 */
const MESSAGE_OVERHEAD_TOKENS = 4
/** 每个工具声明的结构开销估算（name/description/schema 另计）。 */
const TOOL_OVERHEAD_TOKENS = 8

/** 一个 content 块的 token 估算（未知块兜底计其文本值，不抛错）。 */
function estimateBlockTokens(block: unknown): number {
  if (typeof block === 'string') return estimateTextTokens(block)
  if (!isObject(block)) return 0
  const type = block.type
  if (type === 'text') {
    return typeof block.text === 'string' ? estimateTextTokens(block.text) : 0
  }
  if (type === 'thinking') {
    return typeof block.thinking === 'string' ? estimateTextTokens(block.thinking) : 0
  }
  if (type === 'redacted_thinking') {
    // 加密数据不可读：按 base64 长度粗估量级，封顶避免把密文当正文全计
    const data = typeof block.data === 'string' ? block.data : ''
    return Math.min(1024, Math.ceil(data.length / 4))
  }
  if (type === 'image') return IMAGE_TOKEN_ESTIMATE
  if (type === 'document') {
    let sum = 0
    if (typeof block.title === 'string') sum += estimateTextTokens(block.title)
    if (typeof block.context === 'string') sum += estimateTextTokens(block.context)
    const source = isObject(block.source) ? block.source : undefined
    if (source?.type === 'text' && typeof source.data === 'string') {
      sum += estimateTextTokens(source.data)
    } else if (source?.type === 'content') {
      sum += typeof source.content === 'string'
        ? estimateTextTokens(source.content)
        : estimateContentTokens(source.content)
    } else if (source?.type === 'base64' && typeof source.data === 'string') {
      // PDF 等二进制：页数未知，按解码体积粗估（约每 50 字节 1 token），封顶
      sum += Math.min(100_000, Math.ceil((source.data.length * 3) / 4 / 50))
    }
    // url/file 来源不下载、不计正文（/v1/messages 本身会对它们 400）
    return sum
  }
  if (type === 'tool_use') {
    const name = typeof block.name === 'string' ? estimateTextTokens(block.name) : 0
    return name + estimateJsonTokens(block.input)
  }
  if (type === 'tool_result') {
    const body = typeof block.content === 'string'
      ? estimateTextTokens(block.content)
      : estimateContentTokens(block.content)
    return body + (block.is_error === true ? 2 : 0)
  }
  // 未知块（search_result 等）：计其字符串值（跳过协议键与密文/签名），
  // 估算宁可略高也不能把整块当 0；是否支持由 /v1/messages 另行 400。
  let sum = 0
  for (const [key, value] of Object.entries(block)) {
    if (key === 'type' || key === 'id' || key === 'tool_use_id'
      || key === 'cache_control' || key === 'signature' || key === 'data') continue
    sum += estimateJsonTokens(value)
  }
  return sum
}

/** content（字符串或块数组）的 token 估算。 */
function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTextTokens(content)
  if (!Array.isArray(content)) return 0
  return content.reduce((sum, block) => sum + estimateBlockTokens(block), 0)
}

/**
 * 一个 Messages 请求体的 input token 估算（`count_tokens` 用，导出便于测试）。
 *
 * 结构化遍历 system / messages / tools / tool_choice，只计语义文本：
 * 工具 schema 计入（模型确实看得到）、图片按固定值、document 文本计入、
 * 历史 thinking 文本计入；顶层 `thinking` 配置是**输出**预算不是输入，
 * 不计（`budget_tokens` 计进去会把上下文占用虚高一个预算量级）。
 * 形状畸形时尽量估、不抛错（形状校验是入口的职责）。
 */
export function estimateMessagesTokens(body: unknown): number {
  if (!isObject(body)) return 0
  let total = 0

  // system：字符串或 text 块数组（cache_control 不计）
  if (typeof body.system === 'string') {
    total += estimateTextTokens(body.system)
  } else if (Array.isArray(body.system)) {
    total += body.system.reduce((sum, block) => sum + estimateBlockTokens(block), 0)
  }

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isObject(message)) continue
      total += MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message.content)
    }
  }

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!isObject(tool)) continue
      total += TOOL_OVERHEAD_TOKENS
      if (typeof tool.name === 'string') total += estimateTextTokens(tool.name)
      if (typeof tool.description === 'string') total += estimateTextTokens(tool.description)
      total += estimateJsonTokens(tool.input_schema)
    }
  }

  if (isObject(body.tool_choice) && typeof body.tool_choice.name === 'string') {
    total += estimateTextTokens(body.tool_choice.name)
  }

  return Math.max(1, total)
}

/**
 * 处理 `POST /v1/messages/count_tokens`。
 *
 * ## ⚠️ 这是一个**估算**，不是精确计数
 *
 * Anthropic 官方用自家 tokenizer。我们拿不到，也不该假装有。
 * 故这里给一个**保守估值**（见 {@link estimateMessagesTokens}）：
 * 结构化遍历语义文本，不把 JSON 键名/转义全算 token；
 * **宁高不低**：低估会让 Claude Code 以为还有余量，发出超限请求；
 * 高估只是让它更早压缩，代价小得多。
 *
 * ⚠️ Claude Code 主要用它做**提示**，不会因为数值不准而失败。
 * 但错误形状必须统一 Anthropic：`model` 缺失/非法 400、白名单外 403、
 * 体过大/JSON 非法也翻成 Anthropic 形状（与 `/v1/messages` 同口径）。
 */
export async function handleCountTokens(
  request: Request,
  env: Env,
  /**
   * 子密钥上下文（`undefined` = 主密钥）。
   *
   * 🔴 **必须传进来**（2026-12-14 要求 P1）：本端点接受 `model` 参数，
   * 而路由层原先只靠 `guardV1` 的 `peekModel()`（只读前 64 KiB 的正则）
   * 判白名单 —— 那**不是**授权边界。重复键或把 model 放到 64 KiB 之后，
   * 就能让受限子密钥探测「哪些模型存在」。
   *
   * 虽然本端点不产生上游调用（纯本地估算），但白名单必须与其它入口
   * **同一条判据**，否则「一个 API 修了、另一个还能绕」。
   */
  subkey?: SubkeyContext,
): Promise<{ response: Response }> {
  /*
   * ⚠️ 同样必须有请求体上限（安全缺陷，2026-12-13）：
   * 裸 `request.json()` 会绕过 `MAX_REQUEST_BYTES`，一个超大 body 就能
   * 打爆内存 / CPU 预算，而不是回 413。与 `/v1/messages` 保持同口径。
   */
  const capped = await readJsonCapped(request, resolveMaxRequestBytes(env))
  if (!capped.ok) return { response: await anthropicErrorFromCapped(capped.response) }
  const body: unknown = capped.value
  if (!isObject(body)) return { response: anthropicErrorJson('request body must be a JSON object') }

  const model = nonEmptyString(body.model)?.trim()
  if (model === undefined || model === '') {
    return { response: anthropicErrorJson('model 必填（必须是非空字符串）') }
  }
  if (!Array.isArray(body.messages)) {
    return { response: anthropicErrorJson('messages 必须是数组') }
  }

  /*
   * 🔴 **完整解析之后**再校验模型白名单（与 chat/responses 同一条判据）。
   * `peekModel()` 只读前 64 KiB 且取第一个 `model`，重复键时可与实际解析
   * 结果不一致 —— 它只能当预检优化，不能当授权边界。
   */
  if (subkey !== undefined) {
    const allowed = subkey.record.limits.models
    if (allowed.length > 0 && !modelAllowed(model, allowed)) {
      return {
        response: anthropicErrorJson(
          `model ${model} is not allowed for this API key`,
          403,
        ),
      }
    }
  }

  return {
    response: Response.json(
      { input_tokens: estimateMessagesTokens(body) },
      { headers: { 'cache-control': 'no-store' } },
    ),
  }
}
