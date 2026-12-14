/**
 * 行为级测试：**等响应头超时**与**流式请求体上限**。
 *
 * ## 为什么必须是行为测试
 *
 * 本轮要求明确写了「不能仅用正则表达式检查源码来证明此问题已修复」。
 * 上面那些源码断言只能防「改回去」，不能证明**运行时真的正确**。
 *
 * 这里用真实的 `ReadableStream` / `fetch` 替身驱动**真实实现**，
 * 断言的是可观测行为：
 *
 * 1. 上游永不返回响应头 ⇒ 60 秒（测试里缩短为几十毫秒）触发超时；
 * 2. 上游先返回响应头、再慢慢输出超过超时时长 ⇒ **不能被切断**；
 * 3. 客户端主动 abort ⇒ 立刻中断；
 * 4. 请求体超限 ⇒ 立刻停止读取（reader 的 `cancel` 被调用）且回 413；
 * 5. 缺 `content-length` 的分块请求 ⇒ 同样按实际字节数拦。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { readJsonCapped } from '../src/gateway/http.ts'
import { UPSTREAM_HEADER_TIMEOUT_MS, upstreamSignal } from '../src/gateway/server.ts'

/** 造一个只返回响应头、body 可慢慢推的 fetch 替身。 */
function slowStreamFetch(plan: { headerDelayMs: number, chunks: number, chunkDelayMs: number, chunkBytes?: number }) {
  return async (_url: string, init: RequestInit): Promise<Response> => {
    // 模拟「等响应头」
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, plan.headerDelayMs)
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'))
      }, { once: true })
    })
    const chunk = new Uint8Array(plan.chunkBytes ?? 8).fill(120)
    let sent = 0
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller },
      async pull(controller) {
        if (sent >= plan.chunks) { controller.close(); return }
        await new Promise((r) => setTimeout(r, plan.chunkDelayMs))
        sent += 1
        try { controller.enqueue(chunk) } catch { /* 已被 abort */ }
      },
    })
    /*
     * ⚠️ **真实 fetch 会在 signal abort 时把响应体也置为错误**。
     * 测试替身必须复刻这一点，否则「客户端取消」这条根本测不出来
     *（本轮第一版就漏了：abort 后流照旧推完，断言 2532ms 才结束）。
     */
    init.signal?.addEventListener('abort', () => {
      try { streamController?.error(init.signal?.reason ?? new DOMException('aborted', 'AbortError')) } catch { /* ignore */ }
    }, { once: true })
    return new Response(body, { status: 200 })
  }
}

test('🔴 行为：上游永不返回响应头 ⇒ 超时触发', async () => {
  const request = new Request('https://example.com', { method: 'POST' })
  const wait = upstreamSignal(request, 40)
  const fetchImpl = slowStreamFetch({ headerDelayMs: 10_000, chunks: 1, chunkDelayMs: 1 })

  const started = Date.now()
  await assert.rejects(
    async () => { await fetchImpl('x', { signal: wait.signal }) },
    (error: unknown) => {
      // 我们主动 abort → 抛出的 reason 应是 TimeoutError
      const name = (error as { name?: string })?.name
      return name === 'TimeoutError' || name === 'AbortError'
    },
  )
  const elapsed = Date.now() - started
  wait.clear()
  assert.ok(elapsed < 2000, `应在超时时间附近失败，实际 ${elapsed}ms`)
})

test('🔴 行为：拿到响应头后 clear() ⇒ 超过超时时长的流**不被切断**', async () => {
  /*
   * 这是本轮最关键的行为断言。
   *
   * 场景：超时 60ms；上游 5ms 就回了响应头；随后 body 每 30ms 推一块，
   * 共 6 块 = 180ms **远超** 60ms 的超时。
   *
   * - 修复前（`AbortSignal.timeout` 永不清除）：第 60ms 整体 abort ⇒ 读体失败。
   * - 修复后（收到头就 clear）：流完整读完 6 块。
   */
  const request = new Request('https://example.com', { method: 'POST' })
  const wait = upstreamSignal(request, 60)
  const fetchImpl = slowStreamFetch({ headerDelayMs: 5, chunks: 6, chunkDelayMs: 30 })

  const response = await fetchImpl('x', { signal: wait.signal })
  // ⚠️ 关键：拿到响应头后立刻清除等待计时器
  wait.clear()

  const reader = response.body!.getReader()
  let chunks = 0
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks += 1
    bytes += value?.byteLength ?? 0
  }
  assert.equal(chunks, 6, '流必须被完整读完（不能在超时点被切断）')
  assert.equal(bytes, 48)
})

test('🔴 行为：客户端 abort ⇒ 立刻中断（即使流还在推）', async () => {
  const controller = new AbortController()
  const request = new Request('https://example.com', { method: 'POST', signal: controller.signal })
  const wait = upstreamSignal(request, 60_000) // 头超时很长，确保是「客户端取消」先到
  const fetchImpl = slowStreamFetch({ headerDelayMs: 5, chunks: 100, chunkDelayMs: 20 })

  const response = await fetchImpl('x', { signal: wait.signal })
  wait.clear()

  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.equal(first.done, false)

  const started = Date.now()
  controller.abort()
  let ended = false
  try {
    for (;;) {
      const { done } = await reader.read()
      if (done) { ended = true; break }
    }
  } catch {
    ended = true
  }
  const elapsed = Date.now() - started
  assert.ok(ended, 'abort 后读循环必须结束')
  assert.ok(elapsed < 1000, `abort 应立刻生效，实际 ${elapsed}ms`)
})

/** 造一个分块推送请求体的 Request（可控 total 与是否带 content-length）。 */
function makeChunkedRequest(parts: Uint8Array[], options: { contentLength?: string } = {}): Request {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
  const headers = new Headers({ 'content-type': 'application/json' })
  if (options.contentLength !== undefined) headers.set('content-length', options.contentLength)
  return new Request('https://example.com', { method: 'POST', body, headers, duplex: 'half' } as RequestInit)
}

test('🔴 行为：请求体超限 ⇒ 413，且**不依赖 content-length**', async () => {
  // 三段各 100 字节 = 300 字节，上限 200
  const parts = [new Uint8Array(100).fill(32), new Uint8Array(100).fill(32), new Uint8Array(100).fill(32)]
  const request = makeChunkedRequest(parts) // ⚠️ 故意不设 content-length
  const result = await readJsonCapped(request, 200)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 413)
  const body = await result.response.text()
  assert.match(body, /413|过大|too large|超出/i)
})

test('🔴 行为：超限时必须 cancel 流（不是静默继续读）', async () => {
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(300))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = new Request('https://example.com', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
    duplex: 'half',
  } as RequestInit)
  const result = await readJsonCapped(request, 100)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 413)
  assert.equal(cancelled, true, '超限后必须取消读取（否则数据继续被推入，内存继续涨）')
})

test('⚠️ 行为：谎报的 content-length 也要被实际字节数拦住', async () => {
  const parts = [new Uint8Array(300).fill(32)]
  const request = makeChunkedRequest(parts, { contentLength: '10' }) // 谎报 10 字节
  const result = await readJsonCapped(request, 100)
  assert.equal(result.ok, false)
  assert.equal(result.response.status, 413)
})

test('⚠️ 行为：合法请求体正常解析（流式读取不能破坏正常路径）', async () => {
  const json = new TextEncoder().encode(JSON.stringify({ hello: '世界', n: 42 }))
  const request = makeChunkedRequest([json])
  const result = await readJsonCapped(request, 10_000)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { hello: '世界', n: 42 })
})

test('⚠️ 行为：中文按 UTF-8 字节计（不是字符数）', async () => {
  // 100 个汉字 = 300 字节。上限 200 ⇒ 必须拒绝。
  const json = new TextEncoder().encode(JSON.stringify({ text: '汉'.repeat(100) }))
  const request = makeChunkedRequest([json])
  const result = await readJsonCapped(request, 200)
  assert.equal(result.ok, false, '100 个汉字（300 字节）必须超过 200 字节上限')
  assert.equal(result.response.status, 413)
})

test('⚠️ 超时常量是 60 秒（与文档一致）', () => {
  assert.equal(UPSTREAM_HEADER_TIMEOUT_MS, 60_000)
})
