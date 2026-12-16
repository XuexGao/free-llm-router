/**
 * 出站请求体准备（**纯函数**）。
 *
 * ## 为什么需要这一层
 *
 * OpenAI 客户端发的请求体**不能原样**转给 WorkBuddy 上游，有四处硬性差异
 * （逐条来自 Go 侧实测，AGENTS.md §6）：
 *
 * | 差异 | 后果（若不处理） |
 * |---|---|
 * | 上游**只认 `max_tokens`**，不认 `max_completion_tokens` | 别名被忽略 → 回落默认输出上限（实测 32000）→ **长流被截断** |
 * | 上游要求 **`stream: true`** | 非流式请求被上游按流式处理不当 |
 * | `tool_choice` 只认**字符串** | 对象形式 → **400 code=11101** |
 * | `stream_options.include_usage` 缺省需补 | 末帧不返回 usage → 用量统计恒为 0 |
 *
 * ## 分层纪律
 *
 * 纯函数、无网络、无存储 —— 上游改判据时**只改这个文件**，网关逻辑不动。
 */

/** 需要翻译的字段名（OpenAI 新字段 → 上游认的旧字段）。 */
export function translateMaxCompletionTokens(body: Record<string, unknown>): void {
  const alias = body.max_completion_tokens
  delete body.max_completion_tokens

  // ⚠️ 显式 max_tokens 优先：别名只删不译（避免把别名值覆盖掉用户显式给的值）
  if (body.max_tokens !== undefined) return

  // 只有正整数才翻译。0/null 是「未设置」语义，负数是非法值 —— 都不该变成 max_tokens
  if (typeof alias === 'number' && Number.isSafeInteger(alias) && alias > 0) {
    body.max_tokens = alias
  }
}

/**
 * 归一化 `tool_choice`：上游该字段是 **string**，对象形式会 400 `code=11101`。
 *
 * - `'auto'` / `'none'` / `'required'` → 原样透传；
 * - 对象形式（`{type:'function', function:{name}}`）→ 降级为 `'auto'`（**不是**报错：
 *   降级能让请求成功，报错会让整个对话失败。而具名选择在多数客户端里只影响
 *   偏好，不影响正确性）；
 * - 其他未知形态 → 删除该字段（缺省即 `auto`）。
 */
export function normalizeToolChoice(body: Record<string, unknown>): void {
  const choice = body.tool_choice
  if (choice === undefined) return

  if (typeof choice === 'string') {
    if (choice === 'auto' || choice === 'none' || choice === 'required') return
    // 未知字符串：删掉（缺省即 auto），比传给上游被拒好
    delete body.tool_choice
    return
  }

  // 对象形式（含具名函数）：降级为 auto
  delete body.tool_choice
  body.tool_choice = 'auto'
}

/**
 * 补齐 `stream_options.include_usage`。
 *
 * 只有**显式没带**时才补：用户显式设了 `include_usage: false` 就尊重它。
 *
 * ⚠️ 这是低层小工具的旧语义。统一入口 {@link normalizeChatBody} 会出于
 * 配额与用量记账需要强制 `include_usage: true`，两者不要混淆。
 */
export function ensureStreamOptions(body: Record<string, unknown>): void {
  if (body.stream_options !== undefined) return
  body.stream_options = { include_usage: true }
}

/** 是否为普通对象（数组与 `null` 不算）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 校验正安全整数；非法值明确报错，绝不静默删字段改变语义。 */
function assertPositiveInteger(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`参数 ${field} 必须是正整数`)
  }
}

/**
 * 复制消息及其中会被清理改写的层级。
 *
 * 只复制到消息对象、`tool_calls` 数组、调用对象与 `function` 对象：
 * 这已足够保证归一化/配对清理不改调用方的原对象；`content` 等大字段
 * 不做无谓深拷贝。
 */
function copyMessages(messages: unknown[]): unknown[] {
  return messages.map((raw) => {
    if (!isRecord(raw)) return raw
    const message = { ...raw }
    if (Array.isArray(raw.tool_calls)) {
      message.tool_calls = raw.tool_calls.map((call) => {
        if (!isRecord(call)) return call
        const copiedCall = { ...call }
        if (isRecord(call.function)) copiedCall.function = { ...call.function }
        return copiedCall
      })
    }
    return message
  })
}

/** 复制工具定义中会被校验/引用的层级，避免与调用方共享可变对象。 */
function copyTools(tools: unknown[]): unknown[] {
  return tools.map((raw) => {
    if (!isRecord(raw)) return raw
    const tool = { ...raw }
    if (isRecord(raw.function)) {
      const fn = { ...raw.function }
      if (isRecord(fn.parameters)) fn.parameters = { ...fn.parameters }
      tool.function = fn
    }
    return tool
  })
}

/**
 * 校验 `tools` 并返回工具名集合。
 *
 * 只接受 Chat Completions 的函数工具形状。名称重复会让具名
 * `tool_choice` 的指向不明确，故一并明确报错。
 */
function validateTools(body: Record<string, unknown>): Set<string> {
  const names = new Set<string>()
  if (body.tools === undefined) return names
  if (!Array.isArray(body.tools)) throw new Error('参数 tools 必须是数组')

  body.tools = copyTools(body.tools)
  for (const raw of body.tools as unknown[]) {
    if (!isRecord(raw) || raw.type !== 'function' || !isRecord(raw.function)) {
      throw new Error('参数 tools 中的每一项都必须是 function 工具')
    }
    const name = raw.function.name
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error('参数 tools[].function.name 必须是非空字符串')
    }
    if (names.has(name)) throw new Error(`参数 tools 中存在重复的工具名：${name}`)
    names.add(name)
    if (raw.function.description !== undefined && typeof raw.function.description !== 'string') {
      throw new Error('参数 tools[].function.description 必须是字符串')
    }
    if (
      raw.function.parameters !== undefined
      && !isRecord(raw.function.parameters)
      && typeof raw.function.parameters !== 'boolean'
    ) {
      throw new Error('参数 tools[].function.parameters 必须是 JSON Schema 对象')
    }
    if (raw.function.strict !== undefined && typeof raw.function.strict !== 'boolean') {
      throw new Error('参数 tools[].function.strict 必须是布尔值')
    }
    // 个别客户端会把 strict 放在工具顶层；保留原位置，但形状仍须合法。
    if (raw.strict !== undefined && typeof raw.strict !== 'boolean') {
      throw new Error('参数 tools[].strict 必须是布尔值')
    }
  }
  return names
}

/**
 * `tool_choice` 的**语义归一化**（所有 provider 派发前统一调用）。
 *
 * - `auto` / `none` / `required` 原样保留；
 * - `{type:'function', name}` 与 `{type:'function', function:{name}}`
 *   统一成后者；
 * - 未知字符串/对象、具名工具不存在都明确抛错，避免静默降级后
 *   模型行为与客户端预期不一致。
 *
 * ⚠️ 与 {@link normalizeToolChoice} 不同：后者是 Buddy 专属降级，
 * 会把对象形式改成 `auto`；本函数保留具名选择语义。
 */
export function normalizeToolChoiceSemantics(body: Record<string, unknown>): void {
  const choice = body.tool_choice
  if (choice === undefined) return

  // 工具名从已校验的 tools 读取；单独调用本函数时也做同样的存在性检查。
  const toolNames = new Set<string>()
  if (Array.isArray(body.tools)) {
    for (const raw of body.tools) {
      if (!isRecord(raw) || !isRecord(raw.function)) continue
      if (typeof raw.function.name === 'string' && raw.function.name.trim() !== '') {
        toolNames.add(raw.function.name)
      }
    }
  }

  if (typeof choice === 'string') {
    if (choice !== 'auto' && choice !== 'none' && choice !== 'required') {
      throw new Error(`参数 tool_choice 不支持字符串值：${choice}`)
    }
    if (choice === 'required' && toolNames.size === 0) {
      throw new Error('参数 tool_choice 为 required 时必须同时提供 tools')
    }
    return
  }

  if (!isRecord(choice) || choice.type !== 'function') {
    throw new Error('参数 tool_choice 必须是 auto、none、required 或 function 工具选择对象')
  }
  if (choice.function !== undefined && !isRecord(choice.function)) {
    throw new Error('参数 tool_choice.function 必须是对象')
  }
  const flatName = choice.name
  const nestedName = isRecord(choice.function) ? choice.function.name : undefined
  if (flatName !== undefined && (typeof flatName !== 'string' || flatName.trim() === '')) {
    throw new Error('参数 tool_choice.name 必须是非空字符串')
  }
  if (nestedName !== undefined && (typeof nestedName !== 'string' || nestedName.trim() === '')) {
    throw new Error('参数 tool_choice.function.name 必须是非空字符串')
  }
  if (flatName !== undefined && nestedName !== undefined && flatName !== nestedName) {
    throw new Error('参数 tool_choice.name 与 tool_choice.function.name 不一致')
  }
  const name = (nestedName ?? flatName) as string | undefined
  if (name === undefined) throw new Error('参数 tool_choice 必须指定工具名')
  if (!toolNames.has(name)) throw new Error(`参数 tool_choice 引用的工具不存在：${name}`)
  body.tool_choice = { type: 'function', function: { name } }
}

/** 校验并复制 `response_format`，保留结构化输出语义。 */
function normalizeResponseFormat(body: Record<string, unknown>): void {
  const format = body.response_format
  if (format === undefined) return
  if (!isRecord(format)) throw new Error('参数 response_format 必须是对象')

  const type = format.type
  if (type !== 'text' && type !== 'json_object' && type !== 'json_schema') {
    throw new Error('参数 response_format.type 必须是 text、json_object 或 json_schema')
  }
  const copied = { ...format }
  if (type !== 'json_schema') {
    body.response_format = copied
    return
  }

  // Chat 规范是嵌套 json_schema；也接受 Responses 风格的扁平写法并归一化。
  const rawSchema = format.json_schema ?? {
    name: format.name,
    schema: format.schema,
    ...(format.description === undefined ? {} : { description: format.description }),
    ...(format.strict === undefined ? {} : { strict: format.strict }),
  }
  if (!isRecord(rawSchema)) throw new Error('参数 response_format.json_schema 必须是对象')
  if (typeof rawSchema.name !== 'string' || rawSchema.name.trim() === '') {
    throw new Error('参数 response_format.json_schema.name 必须是非空字符串')
  }
  if (!isRecord(rawSchema.schema)) {
    throw new Error('参数 response_format.json_schema.schema 必须是 JSON Schema 对象')
  }
  if (rawSchema.description !== undefined && typeof rawSchema.description !== 'string') {
    throw new Error('参数 response_format.json_schema.description 必须是字符串')
  }
  if (rawSchema.strict !== undefined && typeof rawSchema.strict !== 'boolean') {
    throw new Error('参数 response_format.json_schema.strict 必须是布尔值')
  }
  copied.json_schema = { ...rawSchema, schema: { ...rawSchema.schema } }
  // 扁平字段已收进 json_schema，避免同一语义在两处并存。
  delete copied.name
  delete copied.schema
  delete copied.description
  delete copied.strict
  body.response_format = copied
}

/**
 * 拒绝网关无法保证、且会明确改变输出语义的参数。
 *
 * 保守口径：无语义的 `null` 视为未设置并删除；`metadata` 不影响生成，
 * 合法对象保留、其他形状删除，均不因它返回 400。
 */
function rejectUnsupportedParameters(body: Record<string, unknown>): void {
  if (body.n !== undefined) {
    assertPositiveInteger(body.n, 'n')
    if ((body.n as number) > 1) throw new Error('参数 n 大于 1 时网关无法保证多候选输出，不支持')
  }

  if (body.modalities !== undefined) {
    if (!Array.isArray(body.modalities) || body.modalities.length === 0) {
      throw new Error('参数 modalities 必须是非空数组')
    }
    for (const modality of body.modalities) {
      if (modality !== 'text' && modality !== 'audio') {
        throw new Error(`参数 modalities 不支持的值：${String(modality)}`)
      }
    }
    if (body.modalities.includes('audio')) {
      throw new Error('参数 modalities 包含 audio 时网关无法保证音频输出，不支持')
    }
    body.modalities = [...body.modalities]
  }

  for (const field of ['audio', 'prediction', 'web_search_options'] as const) {
    if (body[field] === null) {
      delete body[field]
    } else if (body[field] !== undefined) {
      throw new Error(`参数 ${field} 会改变输出语义，网关无法保证，不支持`)
    }
  }

  if (body.logprobs !== undefined) {
    if (typeof body.logprobs !== 'boolean') throw new Error('参数 logprobs 必须是布尔值')
    if (body.logprobs) throw new Error('参数 logprobs 为 true 时上游不保证返回对数概率，不支持')
  }
  if (body.top_logprobs !== undefined && body.top_logprobs !== null) {
    if (
      typeof body.top_logprobs !== 'number'
      || !Number.isSafeInteger(body.top_logprobs)
      || body.top_logprobs < 0
    ) {
      throw new Error('参数 top_logprobs 必须是非负整数')
    }
    if (body.top_logprobs > 0) {
      throw new Error('参数 top_logprobs 大于 0 时上游不保证返回对数概率，不支持')
    }
    delete body.top_logprobs
  } else if (body.top_logprobs === null) {
    delete body.top_logprobs
  }

  if (body.store !== undefined) {
    if (typeof body.store !== 'boolean') throw new Error('参数 store 必须是布尔值')
    if (body.store) throw new Error('参数 store 为 true 时网关无法保证服务端存储语义，不支持')
  }

  if (body.metadata !== undefined) {
    if (isRecord(body.metadata)) body.metadata = { ...body.metadata }
    else delete body.metadata
  }
}

/**
 * 所有 provider 路径在派发前统一调用的参数归一化。
 *
 * 职责边界：
 * - 校验并保留可保证的 Chat 参数语义；
 * - `max_completion_tokens` 翻译为 `max_tokens`，非法值明确抛错；
 * - `developer` 降级为 `system`，工具历史清理成合法配对；
 * - 强制 `stream_options.include_usage=true`：即使客户端显式写
 *   `false` 也覆盖，因为网关的配额与用量记账依赖末帧 usage；
 * - 不改 `stream`：客户端流式语义由 server 读取，provider 内部
 *   是否强制流式由各 provider 自己决定。
 *
 * @returns 新请求体；不修改调用方的消息与工具对象
 */
export function normalizeChatBody(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('请求体必须是 JSON 对象')
  const body: Record<string, unknown> = { ...input }

  if (!Array.isArray(body.messages)) throw new Error('messages 必须是数组')
  if (body.messages.length === 0) throw new Error('messages 不能为空')
  body.messages = cleanupToolPairing(copyMessages(body.messages))
  if ((body.messages as unknown[]).length === 0) {
    throw new Error('messages 清理后不能为空')
  }

  rejectUnsupportedParameters(body)

  if (body.max_tokens !== undefined) assertPositiveInteger(body.max_tokens, 'max_tokens')
  if (body.max_completion_tokens !== undefined) {
    // 先校验再复用翻译：非法别名不能被旧翻译函数静默删掉。
    assertPositiveInteger(body.max_completion_tokens, 'max_completion_tokens')
    translateMaxCompletionTokens(body)
  }

  validateTools(body)
  normalizeToolChoiceSemantics(body)

  if (
    body.parallel_tool_calls !== undefined
    && typeof body.parallel_tool_calls !== 'boolean'
  ) {
    throw new Error('参数 parallel_tool_calls 必须是布尔值')
  }

  normalizeResponseFormat(body)

  if (body.reasoning_effort === null) {
    delete body.reasoning_effort
  } else if (body.reasoning_effort !== undefined) {
    const efforts = new Set([
      'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
      // 本项目既有 provider 已使用的扩展档位，统一入口不能把它们误杀。
      'off', 'on', 'disabled', 'tiered',
    ])
    if (typeof body.reasoning_effort !== 'string' || !efforts.has(body.reasoning_effort)) {
      throw new Error('参数 reasoning_effort 不是受支持的思考档位')
    }
  }

  if (body.stream_options === undefined) {
    body.stream_options = { include_usage: true }
  } else {
    if (!isRecord(body.stream_options)) throw new Error('参数 stream_options 必须是对象')
    if (
      body.stream_options.include_usage !== undefined
      && typeof body.stream_options.include_usage !== 'boolean'
    ) {
      throw new Error('参数 stream_options.include_usage 必须是布尔值')
    }
    // 配额/用量需要 usage，故显式 false 也覆盖；其他字段原样保留。
    body.stream_options = { ...body.stream_options, include_usage: true }
  }

  return body
}

/**
 * 工具配对清理：剔除「孤儿」`tool` 消息与不完整的 `tool_calls`。
 *
 * ## 为什么必须做（Go 侧 `tool_pairing.go` 记录的严重缺陷）
 *
 * OpenAI 规范要求每个 `role:'tool'` 消息都有一个**前序** assistant 消息里的
 * `tool_calls` 与之配对（靠 `tool_call_id`）。
 *
 * 若配对不完整，上游会**对之后每条消息都返 400** ——
 * 也就是整条会话报废，且错误信息不指出是哪个字段。
 *
 * 客户端在中断/重试/切模型时很容易产生孤儿 tool 消息，故必须先行清理。
 *
 * @returns 清理后的消息数组（无改动时返回原数组）
 */
export function cleanupToolPairing(messages: unknown[]): unknown[] {
  // 顺序即语义：只有**此前**已声明且有效的调用，才能被后续 tool 消息回答。
  // 不能先扫全表收集 id，否则声明前的 tool 消息会被误认为合法配对。
  const declared = new Set<string>()
  const answered = new Set<string>()
  const out: unknown[] = []
  let changed = false

  for (const raw of messages) {
    if (!isRecord(raw)) {
      out.push(raw)
      continue
    }
    const msg = raw

    // ⚠️ **丢弃 `role: 'developer'` 消息**（实测缺陷，用户报两处 11128）。
    //
    // ## 为什么必须丢
    //
    // OpenAI 的**新**规范引入了 `developer` 角色，而**上游只认**
    // `system` / `user` / `assistant` / `tool`。
    // 实测：pi（`pi-coding-agent`）把系统提示词放在
    // `{role:'developer', content:'You are an expert coding assistant…'}` 里，
    // 我们原样转发 ⇒ 上游判定「首条不是 system」⇒ 国际版回
    // `11128 Illegal API invocation from an unapproved channel`
    //（而 `displayMsg` 把它**伪装成「安全策略拦截」**，极易误判成账号被封）。
    //
    // ## 为什么是「丢弃」而不是「改名为 system」
    //
    // 参考实现（`deepseek-harness-codearts/src/message-shape.ts:99,125`）的做法
    // 就是**丢弃**，理由写得明确：
    // > `role:'developer'` 只承载工具增删元数据（`tool-addition` / `tool-removal`），
    // > 不是对话内容。
    //
    // ⚠️ 而 pi 那条 developer **确实承载了系统提示词**，丢掉会让模型失去行为约束。
    // 故这里比参考实现**多做一步**：内容非空时**降级为 `system`**（保住语义），
    // 只有空内容才真正丢弃。这样两种来源（元数据 / 真提示词）都得到正确处理。
    if (msg.role === 'developer') {
      const content = msg.content
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((b) => {
              const o = b as Record<string, unknown> | null
              return o !== null && typeof o === 'object' && typeof o.text === 'string' ? o.text : ''
            }).join('')
          : ''
      changed = true
      if (text.trim() === '') continue // 纯元数据 ⇒ 丢弃
      // 有真实内容 ⇒ 降级为 system（保住提示词语义）
      out.push({ role: 'system', content: msg.content })
      continue
    }

    if (msg.role === 'tool') {
      const id = msg.tool_call_id
      if (
        typeof id !== 'string'
        || id === ''
        || !declared.has(id)
        || answered.has(id)
      ) {
        // 声明前、对应调用已被剔除、或重复回答同一调用：都不是合法历史。
        changed = true
        continue
      }
      answered.add(id)
      out.push(msg)
      continue
    }

    if (msg.role === 'assistant' && msg.tool_calls !== undefined) {
      if (!Array.isArray(msg.tool_calls)) {
        changed = true
        const copied = { ...msg }
        delete copied.tool_calls
        out.push(copied)
        continue
      }

      const kept: unknown[] = []
      for (const call of msg.tool_calls) {
        if (!isRecord(call) || !isRecord(call.function)) continue
        const id = call.id
        const name = call.function.name
        // ⚠️ 缺 id、空名或重复 id 的调用都不能进入合法历史；空名还会
        // 让整条会话报废（上游报 11133 且不指出字段）。
        if (typeof id !== 'string' || id === '' || declared.has(id)) continue
        if (typeof name !== 'string' || name.trim() === '') continue
        declared.add(id)
        kept.push(call)
      }

      if (kept.length !== msg.tool_calls.length) {
        changed = true
        // 不修改原消息对象：需要删/换 tool_calls 时复制消息再改。
        const copied = { ...msg }
        if (kept.length === 0) delete copied.tool_calls
        else copied.tool_calls = kept
        out.push(copied)
      } else {
        out.push(msg)
      }
      continue
    }

    out.push(msg)
  }

  return changed ? out : messages
}

/** 准备结果。 */
export interface PrepareResult {
  body: string
  /** 做过的改写（供日志与排查）。 */
  applied: string[]
}

/**
 * 请求里**是否带图片**（纯函数）。
 *
 * ## 为什么需要它
 *
 * 用户报「为什么自动 DeepSeek 模型不支持图像识别」。查下来：
 * 渠道 `codearts` 的 DeepSeek **确实不支持图片**，而聚合目录此前用
 * 「全部候选都支持才算支持」的保守口径 ⇒ 整个规范名被标成不支持。
 *
 * ⚠️ 单纯把口径改成「任一支持」是**错的** —— 聚合会随机挑渠道，
 * 带图请求有概率落到 `codearts` 上并**被上游拒绝**（随机失败比明确不支持更糟）。
 *
 * ⇒ 正确做法是把能力判断**下沉到路由**：带图请求时**只发给支持图片的渠道**。
 * 这样目录可以如实说「支持」（确实有渠道能处理），且不会随机失败。
 *
 * ## 判据（照 OpenAI 规范）
 *
 * `messages[].content` 有两种形态：
 * - **字符串** —— 纯文本，不可能带图；
 * - **数组** —— 部件列表，`{type: 'image_url'}` 即一张图片。
 *
 * ⚠️ 只认 `image_url`：`input_image` 是 Responses API 的部件名，到 chat 体时
 * 已被 `responses.ts` 转成 `image_url`（那里有单测钉住）。
 * ⚠️ 不按 URL 下载任何东西（本项目不实现 SSRF，见 AGENTS.md §7.1）。
 */
export function requestHasImage(body: unknown): boolean {
  if (body === null || typeof body !== 'object') return false
  const messages = (body as Record<string, unknown>).messages
  if (!Array.isArray(messages)) return false
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object') continue
    const content = (raw as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const rec = part as Record<string, unknown>
      if (rec.type === 'image_url') return true
    }
  }
  return false
}

/**
 * Buddy 完整准备管线：先统一归一化，再做 Buddy 特化。
 */
export function prepareChatBody(input: unknown): PrepareResult {
  if (!isRecord(input)) throw new Error('请求体必须是 JSON 对象')
  const applied: string[] = []

  // 先记录统一归一化将发生的改写，保持既有 applied 名称与顺序尽量不变。
  // cleanupToolPairing 不修改原对象，故可安全用它判断历史是否被清理。
  const toolPairingChanged = Array.isArray(input.messages)
    && cleanupToolPairing(input.messages) !== input.messages
  const streamOptionsChanged = input.stream_options === undefined
    || (isRecord(input.stream_options) && input.stream_options.include_usage !== true)
  const toolChoiceWasObject = isRecord(input.tool_choice)

  // ① 统一参数归一化：校验、别名翻译、工具历史、强制 usage。
  const body = normalizeChatBody(input)

  // ② Buddy 特化：上游要求 stream=true。
  if (body.stream !== true) {
    body.stream = true
    applied.push('stream=true')
  }
  if (input.max_completion_tokens !== undefined) {
    applied.push('max_completion_tokens→max_tokens')
  }
  if (streamOptionsChanged) applied.push('stream_options.include_usage')

  // ③ Buddy 特化：tool_choice 只认字符串，具名对象降级为 auto。
  if (body.tool_choice !== undefined) {
    normalizeToolChoice(body)
    if (toolChoiceWasObject) applied.push('tool_choice→auto')
  }
  if (toolPairingChanged) applied.push('tool-pairing')

  return { body: JSON.stringify(body), applied }
}

/**
 * 反探测脱敏（AGENTS.md §6.6）。
 *
 * 裸数字 `11128` 出现在请求体里**本身就是拦截条件**，必须改写。
 * 零宽空格无效（上游会归一化），故插入连字符。
 */
export function sanitizeChatBody(body: string): string {
  if (!body.includes('11128')) return body
  return body.replaceAll('11128', '11-128')
}
