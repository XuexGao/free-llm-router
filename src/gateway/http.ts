/**
 * HTTP 响应助手（OpenAI 兼容形状）。
 *
 * 单独一个文件是为了避免**循环 import**：`server.ts` 需要 `jsonError`，
 * 而 `models.ts` 也需要它 —— 若放在 `server.ts` 里就会形成环。
 */

/** JSON 响应。 */
export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** JSON 错误响应（OpenAI 兼容形状：`{error:{message,type,code}}`）。 */
export function jsonError(
  status: number,
  message: string,
  code: string,
  options?: { retryAfterMs?: number },
): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }
  // 限流/额度类必须带 Retry-After：SDK 靠它退避，缺了会立刻重试撞墙
  if (options?.retryAfterMs !== undefined && options.retryAfterMs > 0) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)))
  }
  return new Response(JSON.stringify({ error: { message, type: code, code } }), {
    status,
    headers,
  })
}

/**
 * 解析标准 `Retry-After` 头 → 毫秒。
 *
 * ## 为什么放在共享层而不是某个 provider 里
 *
 * 它是 **HTTP 标准头**，与任何供应商无关。原先它只存在于 `opencode.ts`，
 * 而**别处也需要**（网关的模型级冷却要据此对齐上游墙钟）。
 * 放在 provider 里会逼着网关去 import 一个供应商模块 —— 层次颠倒。
 *
 * ## ⚠️ 只放行**纯数字**秒数
 *
 * `Date.parse('900')` 会得到 1970 年的时刻，算出巨大负数，
 * 再被 `Math.max(0, …)` 夹成 0 ⇒ 刚被限流的账号**马上又被选中**，
 * 形成无限空转。故先判纯数字，再退回 `Date` 解析（HTTP-date 形式）。
 */
export function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
  const raw = headers?.get('retry-after')
  if (raw === undefined || raw === null || raw === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined
}

/**
 * 读请求体为 JSON，并**强制请求体上限**。
 *
 * ## 为什么必须显式设上限（真实风险）
 *
 * `await request.json()` 会**完整读入并解析**整个体。对超大请求体：
 * - 免费档 Workers 的内存是 128 MB，超大体会在解析时被平台掐断；
 * - CPU 只计「实际执行」的时间，而 JSON 解析是**纯 CPU** ——
 *   一个几十 MB 的体会直接撞爆 10ms 预算；
 * - 更糟的是**报错形态**：平台给出的错误与本服务语义无关，用户看到的是
 *   一个莫名其妙的 500/1101，完全看不出是「body 太大」。
 *
 * ⇒ 在**读之前**用 `content-length` 拦一道（廉价、零 CPU），
 * 再在**读的过程中**用实际字节数兜一道（有些客户端不发/谎报 `content-length`，
 * 也可能是 chunked 编码）。
 *
 * ## 🔴 为什么必须**流式**计数（真实缺陷，2026-12-14）
 *
 * 原实现是 `await request.text()` 之后才看长度 —— 也就是说，
 * **一个 100 MB 的请求体会先被完整读进内存**，然后才被判超限。
 * 那等于「限制」只挡住了后续处理，没挡住内存分配：
 * Worker 的 128 MB 上限会在检查之前就被打爆，表现为 1101/1102
 * 而不是一个可读的 413。
 *
 * ⇒ 改成逐块读取 + 实时累计字节数，**一旦超限立刻 `cancel()` 停止读取**。
 *   这样超限请求的内存占用被压在「上限 + 一个 chunk」以内。
 *
 * ⚠️ 必须按**字节**而不是字符数累计：中文一个字 3 字节，
 *   `text.length` 会低估三分之一。
 *
 * @param limit 字节上限；`0` = 不限制（`MAX_REQUEST_BYTES=0` 的合法配置）
 * @returns 解析结果，或一个**可直接返回**的错误响应（调用方 `return result.response`）
 */
export async function readJsonCapped(
  request: Request,
  limit: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  // ① 廉价前置：`content-length` 可信时直接拒（零 CPU、零内存）
  if (limit > 0) {
    const declared = request.headers.get('content-length')
    if (declared !== null && /^\d+$/.test(declared.trim())) {
      const declaredBytes = Number.parseInt(declared.trim(), 10)
      if (Number.isSafeInteger(declaredBytes) && declaredBytes > limit) {
        return { ok: false, response: bodyTooLarge(limit, declaredBytes) }
      }
    }
  }

  // ② 流式读 + 实时累计
  const bytes = await readBodyCapped(request, limit)
  if (!bytes.ok) return { ok: false, response: bytes.response }

  let text: string
  try {
    // ⚠️ 用 `stream: false` 一次性解码：分块边界可能切开一个多字节字符，
    // 逐块 `decode(chunk, {stream:true})` 也能做，但一次性解码更简单且不会错。
    text = new TextDecoder('utf-8').decode(bytes.value)
  } catch {
    return {
      ok: false,
      response: jsonError(400, '无法读取请求体（编码异常）', 'invalid_request_error'),
    }
  }

  if (text.trim() === '') {
    return { ok: false, response: jsonError(400, '请求体不能为空', 'invalid_request_error') }
  }

  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return {
      ok: false,
      response: jsonError(400, '请求体必须是合法 JSON', 'invalid_request_error'),
    }
  }
}

/**
 * 流式读取请求体并**实时累计字节数**，超限立即取消。
 *
 * ⚠️ 三件事必须同时做到，少一件就等于没做：
 * 1. 每块都累加 `byteLength`（按字节，不是字符）；
 * 2. 超限时 `reader.cancel()` —— 只 `return` 不取消的话，
 *    底层连接会继续把剩余数据推进来（Workers 上表现为资源不释放）；
 * 3. 拼接时按**总长度**一次分配，避免 `chunks.join()` 那种隐式字符串化
 *   （对二进制不安全，且会多一次完整拷贝）。
 */
export async function readBodyCapped(
  request: Request,
  limit: number,
): Promise<{ ok: true; value: Uint8Array } | { ok: false; response: Response }> {
  const body = request.body
  if (body === null) return { ok: true, value: new Uint8Array(0) }

  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = body.getReader()
  } catch {
    // body 已被读过 / 不可读
    return {
      ok: false,
      response: jsonError(400, '无法读取请求体（连接中断或已被消费）', 'invalid_request_error'),
    }
  }

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (limit > 0 && total > limit) {
        // ⚠️ 必须取消：否则剩余数据仍会被推过来，内存继续涨
        try { await reader.cancel() } catch { /* 已被取消 */ }
        return { ok: false, response: bodyTooLarge(limit, total) }
      }
      chunks.push(value)
    }
  } catch {
    try { await reader.cancel() } catch { /* ignore */ }
    return {
      ok: false,
      response: jsonError(400, '无法读取请求体（连接中断或编码异常）', 'invalid_request_error'),
    }
  }

  if (chunks.length === 1) return { ok: true, value: chunks[0] ?? new Uint8Array(0) }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, value: merged }
}

/**
 * 413 响应。
 *
 * ⚠️ 文案必须同时给出**三个**信息：实际多大、上限多少、**怎么改**。
 * 只说「请求体过大」的话，用户既不知道差多少，也不知道该调哪个环境变量。
 */
export function bodyTooLarge(limit: number, actual: number): Response {
  const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(2)} MiB`
  return jsonError(
    413,
    `请求体过大：${mb(actual)}（上限 ${mb(limit)}）。`
      + '如需更大，请设置环境变量 MAX_REQUEST_BYTES（单位是**字节**），或用更小的图片/更短的上下文。',
    'request_too_large',
  )
}
