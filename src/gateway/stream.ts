/**
 * SSE 流翻译：上游 WorkBuddy 流 → OpenAI 兼容 chunk 流。
 *
 * ## 铁律：必须流式，禁止整包缓冲（AGENTS.md §8.2.2）
 *
 * Free 计划只有 **10ms CPU/次调用**。若把整个响应读进内存再解析
 * （`await response.json()` 或 `await response.text()`），长回答会：
 * 1. 超出 CPU 预算被掐；
 * 2. 客户端看到「卡很久然后一次性吐出」而不是逐字输出。
 *
 * ⇒ 必须**逐块透传**：上游来一帧就转一帧、推一帧。
 *
 * ## 上游帧形状
 *
 * 上游是标准 OpenAI SSE（`data: {...}\n\n`），字段名与 OpenAI 一致：
 * `choices[0].delta.content` / `.reasoning_content` / `.tool_calls`。
 *
 * ⚠️ 但**不能假设它永远规范**：Go 侧记录过多种「非预期形状被静默丢弃」
 * 的缺陷（无 `choices`、错误帧没有 `code`/`error`、响应根本不是 SSE）。
 * 故这里的策略是：**能识别的正常转发，识别不了的必须让客户端看到**
 * （通过 `error` 帧），绝不静默吞掉。
 */

/** 一帧的解析结果。 */
export type FrameKind = 'chunk' | 'done' | 'error' | 'ignore'

export interface ParsedFrame {
  kind: FrameKind
  /** `data:` 后面的原始 JSON 文本（`kind==='chunk'` 时）。 */
  data?: string
  /** 错误说明（`kind==='error'` 时）。 */
  error?: string
}

/**
 * 解析一行 SSE。
 *
 * @param line 不含换行符的单行
 */
export function parseSseLine(line: string): ParsedFrame {
  const trimmed = line.trim()
  if (trimmed === '') return { kind: 'ignore' }

  // 注释行（`: heartbeat`）——上游用它保活，直接忽略
  if (trimmed.startsWith(':')) return { kind: 'ignore' }

  if (!trimmed.startsWith('data:')) {
    // `event:` / `id:` / `retry:` 等：本项目不需要，忽略
    return { kind: 'ignore' }
  }

  const payload = trimmed.slice(5).trim() // 去掉 'data:'
  if (payload === '') return { kind: 'ignore' }
  if (payload === '[DONE]') return { kind: 'done' }

  // 校验是 JSON 对象；不是则如实报错（不静默丢）
  if (!payload.startsWith('{')) {
    return { kind: 'error', error: `非预期的 SSE 数据帧（不是 JSON 对象）：${payload.slice(0, 160)}` }
  }

  return { kind: 'chunk', data: payload }
}


/** 一个完整的 SSE 事件（多行 data 已按规范用 `\n` 拼接）。 */
export interface SseEvent {
  data: string
  event?: string
}

/** 单帧上限：异常上游的超长无换行帧不得吃满内存（PR4）。 */
export const MAX_SSE_FRAME_BYTES = 1024 * 1024

/**
 * 统一 SSE 解析器（PR4）：CRLF / CR / LF、多行 `data:`、尾帧不丢。
 *
 * 此前三条路径各写一套：Chat 按行切（多行 data 断裂）、Messages 按
 * `\n\n` 切（CRLF 的 `\r\n\r\n` 切不开、尾帧丢弃）、Responses 按行切
 * 且 flush 不处理残留 buffer。同一件事只能有一个实现。
 *
 * 实现要点：
 * - 内部用 offset 游标而非反复 slice，避免二次方拷贝；
 * - 未完成行/事件超过上限直接抛错（由调用方按错误终态处理）；
 * - `finish()` 冲刷尾帧：流结束时没有结尾空行的最后一帧不丢。
 */
export class SseParser {
  private buffer = ''
  private offset = 0
  private dataLines: string[] = []
  private eventName: string | undefined
  private eventBytes = 0
  private pending: SseEvent[] = []
  private readonly maxFrameBytes: number

  constructor(maxFrameBytes: number = MAX_SSE_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  /** 喂入一段文本，返回其中已完整的事件。 */
  push(text: string): SseEvent[] {
    if (text !== '') {
      // 游标走得太远时才压实一次，摊还 O(1)
      if (this.offset > 65_536) {
        this.buffer = this.buffer.slice(this.offset)
        this.offset = 0
      }
      this.buffer += text
    }
    const events: SseEvent[] = []
    for (;;) {
      const line = this.takeLine()
      if (line === undefined) break
      const ev = this.consumeLine(line)
      if (ev !== undefined) events.push(ev)
      events.push(...this.pending.splice(0))
    }
    if (this.buffer.length - this.offset > this.maxFrameBytes) {
      throw new Error(`上游 SSE 单帧超过上限（${this.maxFrameBytes} 字节）`)
    }
    return events
  }

  /** 流结束：冲刷残留行与未闭合事件（尾帧）。 */
  finish(): SseEvent[] {
    const events: SseEvent[] = []
    const rest = this.buffer.slice(this.offset)
    this.buffer = ''
    this.offset = 0
    if (rest !== '') {
      // 残留可能含多行（最后一行没有换行符）
      for (const line of rest.split(/\r\n|\r|\n/)) {
        const ev = this.consumeLine(line)
        if (ev !== undefined) events.push(ev)
        events.push(...this.pending.splice(0))
      }
    }
    const tail = this.flushEvent()
    if (tail !== undefined) events.push(tail)
    return events
  }

  /** 取一行（处理 CRLF/CR/LF）；没有完整行返回 undefined。 */
  private takeLine(): string | undefined {
    const buf = this.buffer
    for (let i = this.offset; i < buf.length; i += 1) {
      const ch = buf[i]
      if (ch === '\n') {
        const line = buf.slice(this.offset, i)
        this.offset = i + 1
        return line
      }
      if (ch === '\r') {
        // 末尾的 \r 可能是被切开的 \r\n，先等下一块（finish 时走残留路径）
        if (i === buf.length - 1) return undefined
        const line = buf.slice(this.offset, i)
        this.offset = buf[i + 1] === '\n' ? i + 2 : i + 1
        return line
      }
    }
    return undefined
  }

  private consumeLine(line: string): SseEvent | undefined {
    if (line === '') return this.flushEvent()
    if (line.startsWith(':')) return undefined // 注释/心跳
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') {
      // 兼容非规范上游：data 行只用单换行分隔（无空行）。
      // 已累积内容本身是完整 JSON/[DONE] 时，先把它成帧再收新行；
      // 真正的多行 data 片段拼起来才合法，不会被误切。
      if (this.dataLines.length > 0) {
        const acc = this.dataLines.join('\n').trim()
        let complete = acc === '[DONE]'
        if (!complete && (acc.startsWith('{') || acc.startsWith('['))) {
          try { JSON.parse(acc); complete = true } catch { complete = false }
        }
        if (complete) {
          const ev = this.flushEvent()
          if (ev !== undefined) this.pending.push(ev)
        }
      }
      this.dataLines.push(value)
      this.eventBytes += value.length + 1
      if (this.eventBytes > this.maxFrameBytes) {
        throw new Error(`上游 SSE 单帧超过上限（${this.maxFrameBytes} 字节）`)
      }
    } else if (field === 'event') {
      this.eventName = value
    }
    // id/retry 等字段本项目不需要，忽略
    return undefined
  }

  private flushEvent(): SseEvent | undefined {
    if (this.dataLines.length === 0) {
      this.eventName = undefined
      this.eventBytes = 0
      return undefined
    }
    const ev: SseEvent = {
      data: this.dataLines.join('\n'),
      ...(this.eventName === undefined ? {} : { event: this.eventName }),
    }
    this.dataLines = []
    this.eventName = undefined
    this.eventBytes = 0
    return ev
  }
}

/** 把一整段 SSE 文本解析成事件（含尾帧），供非流式聚合复用同一解析器。 */
export function parseSseText(raw: string): SseEvent[] {
  const parser = new SseParser(Math.max(MAX_SSE_FRAME_BYTES, raw.length))
  return [...parser.push(raw), ...parser.finish()]
}

/**
 * 判断一个已解析的 chunk 是否是**错误帧**。
 *
 * ## 为什么必须显式识别
 *
 * Go 侧记录了多个「没有任何报错就中断」的真实缺陷，全部源于解析器不认错误帧：
 * - 网关形态错误帧 `{stackTrace:[...], message, statusCodeValue:400}`
 *   —— **既没有 `code` 也没有 `error`、也没有 `choices`**；
 * - 上游直接回 JSON（完全没有 `data:` 帧）。
 *
 * 若不识别，客户端会看到「干净地停止、无任何报错」—— 这正是最糟的失败形态。
 *
 * @returns 错误说明，或 undefined（不是错误帧）
 */
export function detectErrorFrame(chunk: Record<string, unknown>): string | undefined {
  // 形态 1：OpenAI 标准错误
  const err = chunk.error
  if (err !== null && typeof err === 'object') {
    const e = err as Record<string, unknown>
    const msg = typeof e.message === 'string' ? e.message : JSON.stringify(e).slice(0, 200)
    return msg
  }

  /*
   * 形态 2：业务码非 0。
   *
   * 🔴 **字符串型 `code` 也必须认**（真实缺陷，2026-12-13）。
   *
   * 实测（子代理黑盒复现 + 上游原文）：
   *
   * ```
   * data: {"code":"112","message":"{\"pricingUrl\":\"https://qoder.com/pricing?client=qoder\"}",
   *        "type":"model_error"}
   * ```
   *
   * `code` 是**字符串** `"112"`，而这里原先只判 `typeof code === 'number'`
   * ⇒ 不命中 ⇒ 该帧被当成「普通帧」跳过 ⇒ 最终落到 `nonStreamingResponse`
   * 的通用兜底，用户看到的是
   * **「上游返回了空响应（既没有正文/思考内容，也没有可识别的错误帧）」**，
   * 而真实原因是「Qoder 当日额度已用尽」。
   *
   * 更糟的是连带两件事一起失效（这两条都只在「识别到错误帧」后才发生）：
   * - `hooks.onError` 不被调用 ⇒ **失败不记账**（`errTotal`/`lastErr` 永不更新）；
   * - `shouldRotate` 不被咨询 ⇒ **换号永不生效**（一直卡在没额度的账号上）。
   *
   * ⚠️ 上游在不同端点下发数字与字符串两种编码，这不是「异常输入」而是**既有形态**。
   */
  const code = chunk.code
  const codeText = typeof code === 'number'
    ? String(code)
    : typeof code === 'string' ? code.trim() : ''
  if (codeText !== '' && codeText !== '0') {
    const msg = typeof chunk.msg === 'string'
      ? chunk.msg
      : typeof chunk.message === 'string' ? chunk.message : ''
    return `上游业务错误 code=${codeText}${msg === '' ? '' : ` msg=${msg}`}`
  }

  /*
   * 形态 2b：`type: 'model_error'`（Qoder 的业务错误帧）。
   *
   * ⚠️ 该 `type` 值在全仓库**原先零判据**（grep 无命中）—— 上游用它标记
   * 「这一帧是业务错误，不是增量正文」，而我们把它当正文喂给了聚合器，
   * 于是内容为空、又被判成「空响应」。
   *
   * ⚠️ 判据放在 `code` 之后：带 `code` 的帧已经有更具体的文案，
   * 这里只兜住「有 type 但没有可用 code」的形态。
   */
  if (chunk.type === 'model_error') {
    const msg = typeof chunk.message === 'string' ? chunk.message : JSON.stringify(chunk).slice(0, 200)
    return `上游模型错误：${msg}`
  }

  // 形态 3：网关形态（statusCodeValue / stackTrace）—— 最容易被漏掉的一类
  const statusCodeValue = chunk.statusCodeValue
  if (typeof statusCodeValue === 'number' && statusCodeValue >= 400) {
    const msg = typeof chunk.message === 'string' ? chunk.message : '网关错误'
    return `${msg}（statusCodeValue=${statusCodeValue}）`
  }
  if (Array.isArray(chunk.stackTrace) && chunk.choices === undefined) {
    const msg = typeof chunk.message === 'string' ? chunk.message : '上游返回了堆栈信息'
    return msg
  }

  // 形态 4：华为云风格 `{error_code, error_msg}`（CodeArts 在用）。
  //
  // ⚠️ 实测踩到：CodeArts 模型名不对时上游回的是
  // `{"text":"[DONE]","error_code":"InferHub.002002009.404",
  //   "error_msg":"The model is not registered, please request other model"}`
  // —— 这一帧**既没有 `error`、也没有 `code`**（它是 `error_code`），
  // 于是被当成普通帧丢掉，最终给客户端一个 **`content:''` + `finish_reason:'stop'`
  // 的空回答**。用户看到的是「模型返回了空」，完全看不出是模型名错了。
  //
  // 这类「静默空回答」比报错更糟：用户会以为模型不行，而不是自己选错了模型。
  const errorCode = chunk.error_code
  if (typeof errorCode === 'string' && errorCode !== '') {
    const msg = typeof chunk.error_msg === 'string' ? chunk.error_msg : ''
    return `上游错误 ${errorCode}${msg === '' ? '' : `：${msg}`}`
  }

  // 形态 5：既没有 choices 也没有已知错误字段 —— 可疑但可能是 usage 帧
  return undefined
}

/**
 * 把上游的一帧转成给客户端的输出。
 *
 * @returns 要写给客户端的内容（含 `data:` 前缀与结尾空行），或空串表示不写
 */
export function translateFrame(rawData: string): string {
  // ⚠️ 单帧版本（无状态）：每帧都判断 + 净化。
  //
  // ## 🔴 为什么生产路径**不用**这个函数（实测的性能铁律）
  //
  // 8000 帧 / 10ms 配额 ⇒ **每帧只有 1.25 微秒**。而实测每帧的代价：
  //
  // | 做法 | 8000 帧的 CPU |
  // |---|---|
  // | JSON 往返 | 26.7ms |
  // | 单次正则判断（`needsNormalize`） | 7.4ms |
  // | 单次 `String.includes` | 7.4ms |
  // | 正则替换 | 35.7ms |
  //
  // ⇒ **任何「每帧扫描整帧字符串」的做法都超预算**，长回答必被切断
  //（用户报「思考 78 秒又断了」）。
  //
  // 根因是量级：一条 20 分钟的生成会有 **2 万帧**，逐帧开销乘上去必然爆。
  //
  // ✅ **生产路径用 {@link createFrameTranslator}**：首帧判断**一次**，
  // 之后全程沿用同一决定（不再逐帧扫描），实测同场景降到 **5.2ms**。
  //
  // ⚠️ 本函数保留给**单帧场景**（测试、非流式聚合），语义与有状态版一致。
  return createFrameTranslator().translate(rawData)
}

/**
 * 创建一个**有状态**的帧转换器（生产路径用它）。
 *
 * ## 🔴 为什么要「首帧决定一次」（实测的性能铁律）
 *
 * 逐帧扫描整帧字符串**必然超预算**：8000 帧时单次 `includes` 就要 **7.4ms**，
 * 而 Free 计划只有 **10ms/次调用**；长回答有 **2 万帧**时更不可能。
 *
 * ⇒ 改成**首帧判断一次**，此后同一流的所有帧沿用该决定：
 * 需要净化就一路净化（不再判断），不需要就一路原样透传。
 * 实测同场景 **35.7ms → 5.2ms**。
 *
 * ## 为什么「首帧」可以代表整个流
 *
 * 实测：需要净化的**只有腾讯那两家**（`buddy` / `workbuddy`）——
 * 它们的**首帧**就带 `reasoning_content:""` 等空值标记，且**整条流都有**。
 * 而 cline / raccoon / qoder 等供应商的帧本来就干净，从不出现空值字段。
 * ⇒ 首帧的形态足以判定整条流，不会漏。
 *
 * ⚠️ 这也覆盖工具调用：buddy 的工具帧与普通帧来自同一个上游，
 * 首帧判为「需净化」后，后续的工具帧（空 `name`）同样会被净化。
 */
export function createFrameTranslator(): { translate: (rawData: string) => string } {
  // `undefined` = 还没遇到首帧；`true`/`false` = 已决定整条流的策略。
  let normalize: boolean | undefined
  // 首帧**学到的**空值字面量（见 `learnEmptyRun`）：后续帧用它做定点替换，快 5 倍。
  let learned: string | undefined

  return {
    translate(rawData: string): string {
      if (normalize === undefined) {
        // ⚠️ **整个流只做这一次判断 + 一次学习**（见上方说明）。
        normalize = needsNormalize(rawData)
        if (normalize) learned = learnEmptyRun(rawData)
      }
      if (!normalize) return `data: ${rawData}\n\n`
      return `data: ${dropEmptyFields(rawData, learned)}\n\n`
    },
  }
}

/**
 * 从**首帧**提取「连续空值段」的字面量，供后续帧定点替换。
 *
 * ## 为什么值得这么做（实测）
 *
 * 通用正则（按字段粒度 + 交替分支）在 20000 帧下要 **51ms**，而
 * **Free 计划只有 10ms/次调用**。改用「首帧学到的字面量 + `replaceAll`」
 * 后同场景 **9.8ms**（快 5 倍）。
 *
 * ## 为什么首帧的字面量对整条流成立
 *
 * 实测同一流里空值字段的**集合是稳定的** —— 只有这几种组合：
 * `(reasoning_content, function_call, refusal, tool_calls, extra_fields)`、
 * 少一个 `extra_fields`、只有前两个、只有一个……
 * 它们在**同一帧里总是连续**，故首帧提取的连续段对后续帧同样成立。
 *
 * ⚠️ **匹配失败时返回 `undefined`**，`dropEmptyFields` 会回落到通用正则
 * （慢但正确）—— 绝不因为「学不到」就漏净化。
 */
export function learnEmptyRun(rawData: string): string | undefined {
  // 从第一个空值字段开始，贪心吃到最后一个空值字段结束。
  const m = /,"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:"",|null,|\[\],)/.exec(rawData)
  if (m === null) return undefined
  const rest = rawData.slice(m.index + m[0].length)
  // 继续吃**紧接着**的空值字段（连续段的其余部分）
  let total = m[0]
  let tail = rest
  for (;;) {
    const n = /^"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:"",|null,|\[\],)/.exec(tail)
    if (n === null) break
    total += n[0]
    tail = tail.slice(n[0].length)
  }
  // 去掉末尾多余的逗号（保留给下一个非空字段）
  return total.endsWith(',') ? total.slice(0, -1) : total
}
/**
 * 用**字符串替换**删除帧里的非规范空值字段（不解析 JSON）。
 *
 * 覆盖字段与位置：
 * - `reasoning_content` / `refusal` / `function_call` / `tool_calls` / `extra_fields`
 *   的空值 —— **删除**（前有逗号 或 后有逗号 两种位置都处理）；
 * - `finish_reason: ""` —— **替换**成 `null`（不能删，客户端依赖它）。
 *
 * ⚠️ 工具片段里的 `"name":""` 由 `needsNormalize` 捕获，但**这里不删** ——
 * 它嵌在 `tool_calls` 数组的对象里，字符串替换无法安全定位
 *（同名键可能在别处出现）。那条路径仍走 `normalizeFrame` 的对象层净化。
 */
export function dropEmptyFields(rawData: string, learned?: string): string {
  // ⚠️ **这条路径目前是「休眠」的** —— 实测上游已不再发这些空值字段
  //（44 万帧抓取里只有 31 帧含空值，全部来自 2026-10-05 上午，
  // 之后**再没出现过**）。故这里优先保证**正确**，性能只要不退化成
  // 二次方即可：真触发时说明上游又改了形状，届时按实测重做优化。
  //
  // ## 历史教训（不要再犯）
  //
  // 我为这条路径连续优化了三轮（JSON 往返 → 正则 → 循环收敛 → 字面量），
  // 每轮都以为找到了「长回答被切断」的根因，**但都没命中** ——
  // 因为这条路径对用户的实际场景**根本不触发**。
  // **正确顺序是：先确认路径会不会走到，再决定要不要优化它。**
  //
  // ## 为什么不能假设「空值段长度固定」
  //
  // 实测真实帧里的空值段长度是**变化的**：
  // ```
  // (reasoning_content, function_call, refusal, tool_calls, extra_fields)  ← 5 个
  // (reasoning_content, function_call, refusal, tool_calls)                 ← 4 个
  // (reasoning_content, function_call)                                      ← 2 个
  // (reasoning_content)                                                     ← 1 个
  // ```
  // ⇒ 任何「整段字面量」替换都会**漏帧**。必须按**字段粒度**处理。
  //
  // ## 实现：一次 `replace`（单次 `g` 扫描），不做循环
  //
  // 正则的交替分支同时覆盖「前置逗号」与「后置逗号」，删除时**只吃一侧逗号** ——
  // 相邻字段各吃自己那侧，故**不会产生新的相邻空值**，一次扫描即收敛。
  // 循环（第一版写法）会在每轮重新扫描整帧，帧数一多就是**二次方**开销。
  let out = rawData

  // ① 首帧学到的字面量（若有）：定点替换，比通用正则快。
  // ⚠️ 学不到就跳过，由 ② 兜底 —— **绝不因为「学不到」而漏净化**。
  if (learned !== undefined && learned !== '') out = out.replaceAll(learned, '')

  // ② 通用兜底：按字段粒度删（覆盖学到的字面量没匹配上的帧，如形状中途变化）。
  out = out.replace(EMPTY_FIELD_PATTERN, '')
  // ③ 工具片段里的空 `name` / `arguments`（字段名不同）。
  out = out.replace(EMPTY_TOOL_FIELD_PATTERN, '')
  // ④ `finish_reason` 是**替换**而不是删除：客户端靠它判断流结束。
  return out.replace('"finish_reason":""', '"finish_reason":null')
}
/**
 * 匹配**一个**非规范空值字段 + 它的一个相邻逗号（前置**或**后置）。
 *
 * ⚠️ 必须按**字段粒度**（不能假设空值段长度固定，见 `dropEmptyFields` 的说明）。
 * ⚠️ 只吃**一侧**逗号：相邻字段各吃自己那侧，故一次扫描即可收敛。
 *    `(?=})` 分支覆盖「字段是对象最后一个成员」的情况。
 */
const EMPTY_FIELD_PATTERN = new RegExp(
  ',"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\])'
  + '|"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\]),'
  + '|,"(?:reasoning_content|refusal|function_call|tool_calls|extra_fields)":(?:""|null|\\[\\])(?=\\})',
  'g',
)

/**
 * 工具片段里的空 `name` / `arguments` + 一个相邻逗号。
 *
 * ⚠️ 与上面的区别只是**字段名不同**（`name` / `arguments` 只在
 * `tool_calls[].function` 里出现，OpenAI 帧没有 `delta.name`）。
 */
const EMPTY_TOOL_FIELD_PATTERN = new RegExp(
  '"(?:name|arguments)":"",|,"(?:name|arguments)":""|,"(?:name|arguments)":""(?=\\})',
  'g',
)








/**
 * 这一帧**是否需要净化**（含非规范空值）。
 *
 * ⚠️ 判据必须**只匹配「空值」形态**，而且必须用**一条正则**。
 *
 * ## 这是实测出来的性能铁律（我第一版写错了，造成线上故障）
 *
 * ### 错误一：判据太宽 —— 见到键名就解析
 *
 * 第一版写 `rawData.includes('"reasoning_content"')`。但真实思考帧是
 * ```json
 * {"delta":{"content":"","reasoning_content":"The"}}   // ← 有真实内容
 * ```
 * 它**根本不需要净化**，却照样付了 `JSON.parse` + `JSON.stringify`。
 * 实测后果：`deep-model` 长思考 **8000 帧** ⇒ 每帧 JSON 往返合计
 * **26.7ms CPU**，而 **Free 计划只有 10ms/次调用** ⇒ Worker 被强制终止
 * ⇒ 用户看到「思考超过 40 秒突然停止、没有任何输出」。
 *
 * ### 错误二：用 N 次 `includes` 拼判据 —— 仍然超预算
 *
 * 改成只匹配空值后，若写成 7 次 `String.includes`，实测 **19.05ms** ——
 * 依然超 10ms（`includes` 每次都要从头扫描整个字符串）。
 *
 * ### 正确写法：一条正则
 *
 * 同一条请求下实测：**2.41ms**（比 7 次 includes 快近 8 倍）。
 * 正则在引擎里是单次扫描，而多个 `includes` 是多次全串扫描。
 *
 * ## ⚠️ 字面量匹配是安全的
 *
 * JSON 会把字符串内的引号转义成 `\"`，故键位置的引号**不会**出现在字符串值里
 * （已用「正文含伪文本」用例验证）。
 *
 * ⚠️ `finish_reason` 只匹配**空串**：`null` 是规范的合法值（思考期间就是它），
 * 若把 `null` 也算进来，等于每帧都解析 —— 又是同一个陷阱。
 */
export function needsNormalize(rawData: string): boolean {
  return EMPTY_VALUE_PATTERN.test(rawData)
}

/**
 * 匹配帧里的**非规范空值**（紧凑序列化后的逐字形态），用于**判定**是否需要净化。
 *
 * ⚠️ 这一条只管「有没有」（判定用），**不做替换** ——
 * 替换由 `EMPTY_FIELD_PATTERN` / `EMPTY_TOOL_FIELD_PATTERN` 负责。
 */
const EMPTY_VALUE_PATTERN = /"(?:reasoning_content|refusal|finish_reason|name)":""|"(?:function_call|extra_fields)":null|"tool_calls":\[\]/

/**
 * 这一帧**可能含错误**吗（全帧廉价预筛，命中才做 `JSON.parse`）。
 *
 * ## 🔴 为什么不能只查前 5 帧（PR4 修正）
 *
 * 旧实现只查前 5 帧，理由是「上游拒绝必然在开头」。但**中途**错误真实
 * 存在：额度在生成中途耗尽、内容审查在输出一段后触发、上游节点中途
 * 故障 —— 这些帧被当正文转发/丢弃，流被伪装成正常结束，用量与账号
 * 健康双双失真。
 *
 * ## CPU 预算下怎么全帧查
 *
 * 每帧全串扫描超预算（见下方 usage 判据的实测）。关键观察：正常 chunk
 * 的 `choices` 键出现在帧头附近（id/object/created/model 之后），而
 * 错误帧**没有 choices**。故只看**帧头 512 字符**（有界扫描）：
 * - 头部含 error/error_code/statusCodeValue/stackTrace/model_error ⇒ 解析确认；
 * - 头部含 `"choices"` ⇒ 正常帧，跳过；
 * - 两者都没有（choices 排得很靠后或无 choices）⇒ 解析确认（宁慢不丢，
 *   这类帧在正常流里极少）。
 *
 * 正文内容里出现 "error" 字样不会误触发：它在 choices 之后，
 * 且头部判据先命中 choices 时直接放行（error 键在帧头才算）。
 */
const ERROR_KEY_PATTERN = /"error"|"error_code"|"statusCodeValue"|"stackTrace"|"model_error"/
/** 错误键的超集提示：命中才做精确匹配；正常帧绝大多数在此被廉价放行。 */
const ERROR_HINT_PATTERN = /error|stackTrace|statusCodeValue/

export function mayBeErrorFrame(data: string): boolean {
  const head = data.length <= 512 ? data : data.slice(0, 512)
  // 提示正则是精确模式的超集（五个键都含 error/stackTrace/statusCodeValue 之一），
  // 提示未命中 ⇒ 精确模式必然未命中，语义与直接跑精确模式完全等价；
  // 实测 2000 帧 0.89ms → 0.57ms。
  if (ERROR_HINT_PATTERN.test(head) && ERROR_KEY_PATTERN.test(head)) return true
  if (head.includes('"choices"')) return false
  return true
}

/** 心跳注释帧：保活中间层连接，客户端解析器按规范忽略。 */
export function heartbeatFrame(): string {
  return ': heartbeat\n\n'
}

/**
 * 这一帧**真的带 usage 数据**吗（O(1) 尾判，不做全串扫描）。
 *
 * ## 🔴 这是原实现的真实缺陷（实测定位）
 *
 * 原判据 `includes('"usage"')` **每帧都命中** —— 因为上游**每一帧**都带
 * `"usage":null`，只有末帧才是真对象：
 *
 * ```json
 * {"choices":[…],"usage":null}                       ← 每帧都是这个形状
 * {"choices":[…],"usage":{…,"prompt_tokens":33,…}}   ← 只有末帧有真数据
 * ```
 *
 * 于是每帧都 `JSON.parse` 整个帧 ⇒ 实测 6521 帧 **18.32ms CPU** ⇒ 超 10ms ⇒ 流被切断。
 *
 * 改成 `"usage":{` 后降到 3.93ms；但 2 万帧时**仍要 8.1ms**（还是全串扫描）。
 *
 * ## 最终方案：判**尾部**
 *
 * 实测该上游的帧**必然以 `"usage":null}` 结尾**（紧凑序列化、usage 是最后一个键）：
 * - 普通帧 `…,"usage":null}`
 * - 末帧   `…,"usage":{…}}`（结尾是两层 `}`）
 *
 * 故用 `endsWith` 做 **O(1)** 判断：**尾串不是 `"usage":null}` 才需要解析**。
 * 实测 8.1ms → **2.2ms**。
 *
 * ⚠️ **判错方向是安全的**：若某天上游改了字段顺序（不再是 usage 结尾），
 * 这个判据会对**所有帧**都返回「需要解析」——
 * 即**退化成原来的行为**（能拿到 usage，只是慢），**不会丢数据**。
 * 这是刻意选的失败方向：「宁慢不丢」。
 *
 * ⚠️ 注意 usage 帧的结尾是 `}}` 而不是 `"usage":null}`，故判据写成
 * 「**不以 `"usage":null}` 结尾** ⇒ 可能是真 usage」。
 */
export function mayHaveUsage(rawData: string): boolean {
  return !rawData.endsWith('"usage":null}')
}


/**
 * 把上游帧**净化成严格 OpenAI 形状**（就地修改）。
 *
 * ## ⚠️ 为什么必须做（用户报障实测）
 *
 * 用户把本 API 接入 **ZCode 客户端**后：「buddy 的 v4.1-flash 一直显示
 * 思考一段时间，每次思考只有 1 个单词」。根因是 buddy 上游**每帧都带**
 * 这些**非标准字段**（即使是空值）：
 *
 * ```json
 * {"delta":{"role":"assistant","content":"","reasoning_content":"",
 *           "function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},
 *  "finish_reason":""}
 * ```
 *
 * 严格客户端看到 `delta` 里**存在** `reasoning_content` 键就认为「这是思考内容」，
 * 于是把每帧那一个字的 `content` 当成思考显示 → **一直停在"思考中"**。
 * 而 OpenAI 规范里：不需要的字段**应当省略**，不是给空值。
 *
 * ## 净化规则（逐条对应规范）
 *
 * | 字段 | 上游给的 | 规范要求 | 处理 |
 * |---|---|---|---|
 * | `reasoning_content` | `""` | 无此字段（非官方扩展） | 空串时**删除** |
 * | `function_call` | `null` | 已废弃 | `null` 时删除 |
 * | `refusal` | `""` | 只有真拒绝时才有 | 空串时删除 |
 * | `tool_calls` | `[]` | 只在有工具调用时出现 | 空数组时删除 |
 * | `extra_fields` | `null` | 非规范字段 | 一律删除 |
 * | `finish_reason` | `""` | `null` 或具体值 | 空串 → `null` |
 *
 * ⚠️ **只删「空值」，不删有内容的字段** —— 真在思考的模型（`reasoning_content`
 * 非空）必须原样保留，那是有效信息。
 */
export function normalizeFrame(frame: Record<string, unknown>): void {
  const choices = frame['choices']
  if (!Array.isArray(choices)) return
  for (const choice of choices) {
    if (choice === null || typeof choice !== 'object') continue
    const c = choice as Record<string, unknown>

    // `finish_reason: ""` → `null`（规范里只有 null 或具体值）
    if (c['finish_reason'] === '') c['finish_reason'] = null

    const delta = c['delta']
    if (delta === null || typeof delta !== 'object') continue
    const d = delta as Record<string, unknown>

    // ⚠️ 空串/空数组/null 一律**删除**，而不是保留空值 ——
    // 「字段存在」本身就是客户端判断的依据（这正是本次缺陷的根源）。
    if (d['reasoning_content'] === '') delete d['reasoning_content']
    if (d['refusal'] === '') delete d['refusal']
    if (d['function_call'] === null) delete d['function_call']
    delete d['extra_fields']

    if (Array.isArray(d['tool_calls'])) {
      if (d['tool_calls'].length === 0) {
        delete d['tool_calls']
      } else {
        normalizeToolCalls(d['tool_calls'])
      }
    }

    // 空的 `role` 也没什么用，但它只在首帧出现且规范里合法 —— 保留。
  }
}

/**
 * 净化流式 `tool_calls` 片段（**agent 工具能否工作就看这里**）。
 *
 * ## ⚠️ 实测缺陷：后续片段的 `function.name` 是**空串**
 *
 * 上游流式工具调用的真实形状（实测抓取）：
 *
 * ```jsonc
 * // 首帧：id / type / name 齐全
 * {"id":"call_00_bkAcI…","type":"function",
 *  "function":{"name":"get_weather","arguments":""},"index":0}
 * // 后续帧：name 是**空串**，只有 arguments 在增量
 * {"function":{"name":"","arguments":"{"},"index":0}
 * {"function":{"name":"","arguments":"\""},"index":0}
 * ```
 *
 * OpenAI 规范要求后续片段**省略** `name`，而不是给空串。
 * 严格客户端（ZCode 这类 agent 工具）在累加片段时若用**赋值**
 *（`call.function.name = frag.function.name`）而不是「非空才覆盖」，
 * 工具名会被空串**覆盖掉** → 调用失败，而报错完全不指向真正原因。
 *
 * ## 处理
 *
 * - `function.name === ''` → 删除该键（保留 `arguments` 增量）；
 * - `function.arguments === ''` → 删除（首帧那个空串同样有害）；
 * - 其余片段原样保留。
 *
 * ⚠️ **不能因为 `name` 为空就丢弃整个片段** —— 那些片段承载着
 * `arguments` 的增量，丢了参数就拼不完整。
 */
export function normalizeToolCalls(toolCalls: unknown[]): void {
  for (const item of toolCalls) {
    if (item === null || typeof item !== 'object') continue
    const call = item as Record<string, unknown>
    const fn = call['function']
    if (fn === null || typeof fn !== 'object') continue
    const f = fn as Record<string, unknown>
    if (f['name'] === '') delete f['name']
    if (f['arguments'] === '') delete f['arguments']
  }
}

/** 生成一个错误帧（OpenAI 兼容形状），让客户端能看到失败原因。 */
export function errorFrame(message: string): string {
  const payload = JSON.stringify({
    error: { message, type: 'upstream_error' },
  })
  return `data: ${payload}\n\n`
}

/** SSE 结束标记。 */
export function doneFrame(): string {
  return 'data: [DONE]\n\n'
}

/** OpenAI 兼容的响应头。 */
export function sseHeaders(): Record<string, string> {
  return {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store',
    connection: 'keep-alive',
    // 关掉 nginx 类中间层的缓冲（虽是 CF 边缘，但保持语义正确）
    'x-accel-buffering': 'no',
  }
}


// ─────────────────── 非流式聚合（客户端要 stream:false 时用） ───────────────────

/** 聚合后的单次补全（OpenAI 非流式形状）。 */
export interface AggregatedCompletion {
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: Array<{
    index: number
    message: {
      role: 'assistant'
      content: string
      reasoning_content?: string
      refusal?: string
      annotations?: unknown[]
      tool_calls?: unknown[]
    }
    finish_reason: string | null
  }>
  usage?: unknown
}

/** 单个 choice 的聚合状态；多 choice 绝不共用正文或工具调用。 */
interface AggregatedChoiceState {
  index: number
  content: string
  reasoning: string
  refusal: string
  annotations: unknown[]
  annotationKeys: Set<string>
  toolCalls: Map<number, Record<string, unknown>>
  nextToolIndex: number
  finishReason: string | null
}

function newAggregatedChoice(index: number): AggregatedChoiceState {
  return {
    index,
    content: '',
    reasoning: '',
    refusal: '',
    annotations: [],
    annotationKeys: new Set(),
    toolCalls: new Map(),
    nextToolIndex: 0,
    finishReason: null,
  }
}

/** 收集 annotations，并按 JSON 形状去重（同一引用帧重复出现时不翻倍）。 */
function collectAnnotations(state: AggregatedChoiceState, value: unknown): void {
  if (!Array.isArray(value)) return
  for (const annotation of value) {
    let key: string
    try {
      key = JSON.stringify(annotation) ?? String(annotation)
    } catch {
      key = String(annotation)
    }
    if (state.annotationKeys.has(key)) continue
    state.annotationKeys.add(key)
    state.annotations.push(annotation)
  }
}

/**
 * 合并 id/name 这类标识字段的分片。
 *
 * 上游有两种发法：首帧给完整值、后续重复完整值；或把值拆成片段。
 * 前缀关系可区分两者：新值以旧值为前缀则取新值，旧值以新值为前缀则保留，
 * 否则按片段拼接。arguments 不走这里，它始终是增量拼接。
 */
function mergeIdentifier(current: string, incoming: string): string {
  if (incoming === '') return current
  if (current === '' || incoming.startsWith(current)) return incoming
  if (current.startsWith(incoming)) return current
  return current + incoming
}

/** 把一个 delta/message 载荷并入指定 choice。 */
function mergeAggregatedPayload(
  state: AggregatedChoiceState,
  payload: Record<string, unknown>,
): void {
  const content = payload['content']
  if (typeof content === 'string') {
    state.content += content
  } else if (Array.isArray(content)) {
    // 非流式 message 的 content 可能是部件数组；只提取文本/拒绝部件。
    for (const part of content) {
      if (part === null || typeof part !== 'object') continue
      const item = part as Record<string, unknown>
      if ((item['type'] === 'text' || item['type'] === 'output_text') && typeof item['text'] === 'string') {
        state.content += item['text']
      }
      if (item['type'] === 'refusal' && typeof item['refusal'] === 'string') {
        state.refusal += item['refusal']
      }
      collectAnnotations(state, item['annotations'])
    }
  }

  const reasoning = typeof payload['reasoning_content'] === 'string'
    ? payload['reasoning_content']
    : payload['reasoning']
  if (typeof reasoning === 'string') state.reasoning += reasoning
  if (typeof payload['refusal'] === 'string') state.refusal += payload['refusal']
  collectAnnotations(state, payload['annotations'])

  const toolCalls = payload['tool_calls']
  if (!Array.isArray(toolCalls)) return
  for (const rawCall of toolCalls) {
    if (rawCall === null || typeof rawCall !== 'object') continue
    const call = rawCall as Record<string, unknown>
    const rawIndex = call['index']
    const index = typeof rawIndex === 'number' && Number.isSafeInteger(rawIndex) && rawIndex >= 0
      ? rawIndex
      : state.nextToolIndex
    state.nextToolIndex = Math.max(state.nextToolIndex, index + 1)

    let slot = state.toolCalls.get(index)
    if (slot === undefined) {
      slot = { index, id: '', type: 'function', function: { name: '', arguments: '' } }
      state.toolCalls.set(index, slot)
    }
    if (typeof call['id'] === 'string') {
      slot['id'] = mergeIdentifier(String(slot['id'] ?? ''), call['id'])
    }
    if (typeof call['type'] === 'string' && call['type'] !== '') slot['type'] = call['type']
    // 保留调用上的扩展字段，但核心字段已在上方按分片语义合并。
    for (const [key, value] of Object.entries(call)) {
      if (key !== 'index' && key !== 'id' && key !== 'type' && key !== 'function') slot[key] = value
    }

    const rawFunction = call['function']
    if (rawFunction === null || typeof rawFunction !== 'object') continue
    const fn = slot['function'] as Record<string, unknown>
    const incoming = rawFunction as Record<string, unknown>
    if (typeof incoming['name'] === 'string') {
      fn['name'] = mergeIdentifier(String(fn['name'] ?? ''), incoming['name'])
    }
    if (typeof incoming['arguments'] === 'string') {
      fn['arguments'] = String(fn['arguments'] ?? '') + incoming['arguments']
    } else if (incoming['arguments'] !== undefined && fn['arguments'] === '') {
      // 个别非流式帧把 arguments 给成对象；转回规范要求的 JSON 字符串。
      try { fn['arguments'] = JSON.stringify(incoming['arguments']) } catch { /* 忽略不可序列化值 */ }
    }
    for (const [key, value] of Object.entries(incoming)) {
      if (key !== 'name' && key !== 'arguments') fn[key] = value
    }
  }
}

/**
 * 把上游 SSE 流聚合成**一个**非流式补全。
 *
 * ## ⚠️ 为什么必须做（实测踩到的严重缺陷）
 *
 * 上游**只支持流式**（`AGENTS.md §6.x`：请求体必须 `stream: true`），
 * 故我们一律以流式请求上游。但**客户端**可能要非流式（`stream: false`。
 *
 * 原来的实现**从不检查客户端要什么**，一律把 SSE 转发回去 ——
 * 于是非流式客户端拿到 `data: {...}` 这样的文本，试图 `JSON.parse` 就报
 * `Unexpected JSON token at offset 5: Expected EOF after parsing, but had : instead`
 *（offset 5 正是 `data:` 的冒号）。
 *
 * 修法：客户端要非流式时，在这里把 SSE 帧合并成一条完整回复。
 *
 * ⚠️ 与流式路径的取舍不同：这里**必须缓冲**（非流式的语义就是「一次给完」）。
 * 故它只用于非流式请求；流式路径仍然逐帧透传（10ms CPU 纪律）。
 *
 * 保真规则：多 choice 按 index 分开；稀疏 tool_call index 输出紧凑数组；
 * 上游没给 finish_reason 时保持 `null`，绝不编造 `stop`/`tool_calls`。
 */
export function aggregateSse(
  rawSse: string,
  meta: { model: string; now: number },
): AggregatedCompletion {
  const result: AggregatedCompletion = {
    id: '',
    object: 'chat.completion',
    created: Math.floor(meta.now / 1000),
    model: meta.model,
    choices: [],
  }
  const states = new Map<number, AggregatedChoiceState>()

  // ⚠️ **必须复用统一 SSE 解析器**，不能自己写一套 `data: ` 前缀判断。
  // 部分上游发 `data:{...}`（不带空格），手写判断会把每一帧都跳过，
  // 聚合结果恒为 content:''，而流式路径却正常。
  for (const ev of parseSseText(rawSse)) {
    if (ev.data === '[DONE]') continue
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(ev.data) as Record<string, unknown>
    } catch {
      continue // 非 JSON 帧不参与聚合（错误识别走 findUpstreamError）
    }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) continue

    // 顶层 id / usage 取最后一次出现的值
    if (typeof frame['id'] === 'string' && frame['id'] !== '') result.id = frame['id']
    if (frame['usage'] !== undefined && frame['usage'] !== null) result.usage = frame['usage']

    const choices = frame['choices']
    if (!Array.isArray(choices)) continue
    for (let position = 0; position < choices.length; position += 1) {
      const rawChoice = choices[position]
      if (rawChoice === null || typeof rawChoice !== 'object') continue
      const choice = rawChoice as Record<string, unknown>
      const rawIndex = choice['index']
      const index = typeof rawIndex === 'number' && Number.isSafeInteger(rawIndex) && rawIndex >= 0
        ? rawIndex
        : position
      let state = states.get(index)
      if (state === undefined) {
        state = newAggregatedChoice(index)
        states.set(index, state)
      }

      // delta 是流式增量；message 是非流式帧混入时的完整载荷；
      // 个别上游还会把 message 嵌在 delta 下，三者都按同一规则聚合。
      const delta = choice['delta']
      if (delta !== null && typeof delta === 'object' && !Array.isArray(delta)) {
        const deltaRecord = delta as Record<string, unknown>
        mergeAggregatedPayload(state, deltaRecord)
        const nestedMessage = deltaRecord['message']
        if (nestedMessage !== null && typeof nestedMessage === 'object' && !Array.isArray(nestedMessage)) {
          mergeAggregatedPayload(state, nestedMessage as Record<string, unknown>)
        }
      }
      const message = choice['message']
      if (message !== null && typeof message === 'object' && !Array.isArray(message)) {
        mergeAggregatedPayload(state, message as Record<string, unknown>)
      }
      // annotations 有时挂在 choice 本身而不是 delta/message 上。
      collectAnnotations(state, choice['annotations'])

      const finishReason = choice['finish_reason']
      if (typeof finishReason === 'string' && finishReason !== '') {
        state.finishReason = finishReason
      }
    }
  }

  // 空流/只有 usage 帧时仍给一个 index 0 的空 choice，finish_reason 保持 null。
  if (states.size === 0) states.set(0, newAggregatedChoice(0))

  result.choices = [...states.values()]
    .sort((a, b) => a.index - b.index)
    .map((state) => {
      const message: AggregatedCompletion['choices'][number]['message'] = {
        role: 'assistant',
        content: state.content,
      }
      if (state.reasoning !== '') message.reasoning_content = state.reasoning
      if (state.refusal !== '') message.refusal = state.refusal
      if (state.annotations.length > 0) message.annotations = state.annotations
      if (state.toolCalls.size > 0) {
        // Map 按 index 排序后天然紧凑，不会留下稀疏数组的 null 洞；
        // 每项仍保留自己的 index 字段供客户端对应。
        message.tool_calls = [...state.toolCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, call]) => call)
      }
      return { index: state.index, message, finish_reason: state.finishReason }
    })

  if (result.id === '') result.id = `chatcmpl-${Math.random().toString(36).slice(2, 15)}`
  return result
}

/**
 * 从**已读完的**原始 SSE 文本里找出上游的真实错误。
 *
 * ## 🔴 为什么要抽成公共函数（真实缺陷，2026-11-27）
 *
 * 这段逻辑原先**只存在于** `server.ts` 的 chat 非流式路径里。而
 * `/v1/responses` 与 `/v1/messages` 两个新适配器各自 `aggregateSse` 后
 * 直接 `Response.json(...)` —— **没有**这套兜底。
 *
 * 后果：上游回 `200 + 流内错误帧` 时，两个端点给客户端的是
 * **合法但完全空白**的结果：
 * - `/v1/responses` → `200 status:"completed"`、`output[0].content[0].text == ""`
 * - `/v1/messages`  → `200 content: []`、`stop_reason:"end_turn"`
 *
 * ⚠️ 这正是 AGENTS 反复强调的「**空回复比报错更糟**」：用户以为模型不行，
 * 实际是上游拒绝了这次请求，而真实原因被完整吞掉。
 *
 * ## 判据要点（都是踩过的坑）
 *
 * 1. **整包裸 JSON** 也要认：某些上游（CodeArts 经华为 APIG）在 HTTP 200 下
 *    直接回裸 JSON 错误体，没有任何 `data:` 前缀；
 * 2. **必须用 `parseSseLine`**，不能自己 `startsWith('data: ')` ——
 *    上游存在 `data:{...}`（**无空格**）形态，手写判断会漏；
 * 3. 找不到任何错误帧时返回 `undefined`，由**调用方**决定兜底文案
 *    （调用方更清楚这个端点的语义）。
 *
 * @param raw 完整的响应原文
 * @returns 上游错误文案；没有可识别的错误帧时 `undefined`
 */
export function findUpstreamError(raw: string): string | undefined {
  // ① 整包就是一个 JSON 对象/数组（没有 SSE 前缀）
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const whole = JSON.parse(trimmed) as Record<string, unknown>
      const wholeErr = detectErrorFrame(whole)
      if (wholeErr !== undefined) return wholeErr
    } catch {
      // 不是合法 JSON：交给下面的逐帧扫描
    }
  }

  // ② 逐事件扫 SSE 帧（统一解析器：CRLF/多行 data/尾帧都不漏）
  for (const ev of parseSseText(raw)) {
    if (ev.data === '[DONE]') continue
    if (!ev.data.trimStart().startsWith('{')) {
      return `非预期的 SSE 数据帧（不是 JSON 对象）：${ev.data.slice(0, 160)}`
    }
    try {
      const parsed = JSON.parse(ev.data) as Record<string, unknown>
      const err = detectErrorFrame(parsed)
      if (err !== undefined) return err
    } catch {
      // 非 JSON 帧，继续找
    }
  }
  return undefined
}

/**
 * 判定一次聚合结果是否属于「**没有任何内容**」。
 *
 * ⚠️ 三条纪律（都踩过）：
 * 1. 判据**只看有没有内容**，`usage` 不参与 —— `usage` 只说明「上游计了费」，
 *    与「有没有产出」无关，而「消耗了 token 却没内容」恰恰最该报错；
 * 2. **必须排除工具调用**：只调用工具时 `content` 也是 `''`，
 *    把它判成空响应是**假阳性**，而工具调用是 agent 场景的主路径；
 * 3. 思考内容（`reasoning_content`）也算内容 —— 只有思考没有正文时，
 *    用户至少看到模型在推理，不该报「空响应」。
 */
export function isContentless(choice: {
  message?: { content?: unknown; reasoning_content?: unknown; refusal?: unknown; tool_calls?: unknown }
} | undefined): boolean {
  if (choice === undefined) return true
  const message = choice.message
  if (message === undefined) return true
  const content = typeof message.content === 'string' ? message.content : ''
  if (content !== '') return false
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
  if (reasoning !== '') return false
  const refusal = typeof message.refusal === 'string' ? message.refusal : ''
  if (refusal !== '') return false
  const toolCalls = message.tool_calls
  if (Array.isArray(toolCalls) && toolCalls.length > 0) return false
  return true
}
