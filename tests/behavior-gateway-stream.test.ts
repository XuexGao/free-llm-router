/**
 * 行为级测试：PR4 网关流与换号。
 *
 * 覆盖单一决策表、错误分类/状态码、全帧错误检查、流终态 exactly-once、
 * 背压与取消、统一 SSE 解析与有界读体。全部用本地替身，不触达真实供应商。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { handleChatCompletions, streamResponse, type StreamTerminal } from '../src/gateway/server.ts'
import { SseParser, mayBeErrorFrame, parseSseText } from '../src/gateway/stream.ts'
import { classify, decideError, redactErrorText } from '../src/upstream/client.ts'
import { toAnthropicSse } from '../src/gateway/messages.ts'
import { toResponsesSse } from '../src/gateway/responses.ts'
import type { Env } from '../src/env.ts'

const enc = new TextEncoder()

function sseStream(frames: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f))
      controller.close()
    },
  })
}

function contentFrame(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`
}

interface HookLog {
  firstContent: number
  terminals: StreamTerminal[]
  hooks: {
    onFirstContent: () => void
    onTerminal: (t: StreamTerminal) => void
    clientGone?: () => boolean
  }
}

function hookLog(clientGone?: () => boolean): HookLog {
  const log: HookLog = {
    firstContent: 0,
    terminals: [],
    hooks: {
      onFirstContent: () => { log.firstContent += 1 },
      onTerminal: (t) => { log.terminals.push(t) },
      ...(clientGone === undefined ? {} : { clientGone }),
    },
  }
  return log
}

// ─────────────────────── 决策表与分类 ───────────────────────

test('PR4 决策表：确定性错误不换号不罚号，限流/额度换号', () => {
  for (const kind of ['invalid_request', 'context_exceeded', 'image_invalid', 'content_filtered'] as const) {
    const d = decideError({ kind })
    assert.equal(d.rotate, false, kind)
    assert.equal(d.punish, false, kind)
    assert.equal(d.clientStatus, 400, kind)
  }
  const rate = decideError({ kind: 'rate_limited' })
  assert.equal(rate.rotate, true)
  assert.equal(rate.clientStatus, 429)
  assert.ok((rate.retryAfterMs ?? 0) > 0)
  const credit = decideError({ kind: 'credit_exhausted' })
  assert.equal(credit.rotate, true)
  assert.equal(credit.clientStatus, 429)
  assert.ok((credit.retryAfterMs ?? 0) >= 3600_000)
  // provider 提示不能把确定性错误翻案（trae 对 400 一律 true 的旧行为）
  assert.equal(decideError({ kind: 'invalid_request', providerRotateHint: true }).rotate, false)
  // unknown 时提示生效
  assert.equal(decideError({ kind: 'unknown', providerRotateHint: true }).rotate, true)
})

test('PR4 决策表：可能已受理不重放，明确未受理可换号', () => {
  const headerTimeout = decideError({ kind: 'network', phase: 'header_timeout' })
  assert.equal(headerTimeout.rotate, false)
  assert.equal(headerTimeout.clientStatus, 504)
  assert.equal(headerTimeout.acceptedUnknown, true)
  const refused = decideError({ kind: 'network', phase: 'network', message: 'connect ECONNREFUSED 127.0.0.1' })
  assert.equal(refused.rotate, true)
  const reset = decideError({ kind: 'network', phase: 'network', message: 'socket hang up: connection reset' })
  assert.equal(reset.rotate, false)
  assert.equal(reset.punish, false)
})

test('PR4 分类：业务码/额度优先于 403/5xx，内容审查独立类别', () => {
  assert.equal(classify(403, '{"code":14018,"msg":"quota exhausted"}').kind, 'credit_exhausted')
  assert.equal(classify(500, '{"code":14017,"msg":"rate limited"}').kind, 'rate_limited')
  assert.equal(classify(400, '{"error":{"message":"content_filter: blocked"}}').kind, 'content_filtered')
  assert.equal(classify(400, '{"error":{"message":"temperature out of range, invalid parameter"}}').kind, 'invalid_request')
  assert.equal(classify(403, '<html>waf</html>').kind, 'waf_blocked')
})

test('PR4 错误脱敏：token/uid 不泄漏，诊断信息保留', () => {
  const out = redactErrorText(
    'model gpt-x failed uid=12345678 access_token=abcdef123456 Bearer secrettoken123 sk-abcdefghijklmnop',
  )
  assert.ok(!out.includes('12345678'))
  assert.ok(!out.includes('abcdef123456'))
  assert.ok(!out.includes('secrettoken123'))
  assert.ok(!out.includes('sk-abcdefghijklmnop'))
  assert.ok(out.includes('gpt-x'))
})

// ─────────────────────── SSE 解析 ───────────────────────

test('PR4 SSE 解析：CRLF、多行 data、尾帧、注释心跳', () => {
  const raw = ': heartbeat\r\n\r\ndata: {"a":\r\ndata: 1}\r\n\r\ndata: {"b":2}'
  const events = parseSseText(raw)
  assert.equal(events.length, 2)
  assert.equal(events[0]?.data, '{"a":\n1}')
  assert.equal(events[1]?.data, '{"b":2}')
  // 单换行分隔的非规范上游：每行完整 JSON 各自成帧
  const lineOriented = parseSseText('data: {"a":1}\ndata: {"b":2}\ndata: [DONE]\n')
  assert.equal(lineOriented.length, 3)
  // 超长帧被拒
  const parser = new SseParser(64)
  assert.throws(() => parser.push(`data: ${'x'.repeat(200)}\n\n`), /超过上限/)
})

test('PR4 全帧错误预筛：第 6 帧以后的错误也能识别', () => {
  assert.equal(mayBeErrorFrame('{"choices":[{"delta":{"content":"ok"}}]}'), false)
  assert.equal(mayBeErrorFrame('{"error":{"message":"积分已耗尽"}}'), true)
  assert.equal(mayBeErrorFrame('{"code":14018,"msg":"quota"}'), true)
})

// ─────────────────────── 流终态 ───────────────────────

test('PR4 流中途错误（第 6 帧）：发 error 帧、不补 DONE、只结算一次', async () => {
  const frames = [1, 2, 3, 4, 5].map((n) => contentFrame(`字${n}`))
  frames.push('data: {"error":{"message":"积分已耗尽"}}\n\n')
  frames.push('data: [DONE]\n\n')
  const log = hookLog()
  const res = await streamResponse(sseStream(frames), log.hooks)
  const text = await res.text()
  assert.ok(text.includes('字5'))
  assert.match(text, /"error"/)
  assert.ok(!text.includes('[DONE]'), '错误后不得补 DONE 伪装正常结束')
  assert.equal(log.firstContent, 1)
  assert.equal(log.terminals.length, 1)
  assert.equal(log.terminals[0]?.status, 'error')
})

test('PR4 首帧即错误：不算成功（onFirstContent 不触发）', async () => {
  const log = hookLog()
  const res = await streamResponse(
    sseStream(['data: {"error":{"message":"content_filter blocked"}}\n\n']),
    log.hooks,
  )
  await res.text()
  assert.equal(log.firstContent, 0)
  assert.equal(log.terminals.length, 1)
  assert.equal(log.terminals[0]?.status, 'error')
  assert.equal(log.terminals[0]?.decision?.punish, false, '内容审查不罚号')
})

test('PR4 流成功：终态一次且携带 usage', async () => {
  const log = hookLog()
  const res = await streamResponse(sseStream([
    contentFrame('你好'),
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
    'data: [DONE]\n\n',
  ]), log.hooks)
  const text = await res.text()
  assert.ok(text.includes('你好'))
  assert.equal(log.terminals.length, 1)
  assert.equal(log.terminals[0]?.status, 'success')
  assert.deepEqual(log.terminals[0]?.usage, { input: 10, output: 3 })
})

test('PR4 客户端取消：传播到上游、终态 cancelled 一次', async () => {
  let upstreamCancelled = false
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(contentFrame('开始')))
    },
    cancel() { upstreamCancelled = true },
  })
  const log = hookLog(() => true)
  const res = await streamResponse(upstream, log.hooks)
  const reader = res.body!.getReader()
  await reader.read()
  await reader.cancel()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(upstreamCancelled, true, 'cancel 必须传播到上游 reader')
  assert.equal(log.terminals.length, 1)
  assert.equal(log.terminals[0]?.status, 'cancelled')
})

test('PR4 背压：慢消费者不让上游无限积压', async () => {
  let pulls = 0
  const upstream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      controller.enqueue(enc.encode(contentFrame(`块${pulls}`)))
    },
  })
  const log = hookLog()
  const res = await streamResponse(upstream, log.hooks)
  const reader = res.body!.getReader()
  await reader.read()
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(pulls <= 4, `下游只读 1 块时上游 pull 应有界，实际 ${pulls}`)
  await reader.cancel()
})

test('PR4 心跳：上游沉默时发注释帧保活', async () => {
  const upstream = new ReadableStream<Uint8Array>({ start() { /* 沉默 */ } })
  const log = hookLog()
  const res = await streamResponse(upstream, log.hooks, undefined, {
    heartbeatMs: 20, idleMs: 5000, maxTotalMs: 5000,
  })
  const reader = res.body!.getReader()
  const first = await Promise.race([
    reader.read(),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('心跳未到')), 2000)),
  ])
  assert.match(new TextDecoder().decode(first.value), /: heartbeat/)
  await reader.cancel()
})

test('PR4 超长帧/总字节超限：错误终态', async () => {
  const log1 = hookLog()
  const res1 = await streamResponse(
    sseStream([contentFrame('x'.repeat(500))]),
    log1.hooks, undefined, { maxFrameBytes: 128 },
  )
  await res1.text()
  assert.equal(log1.terminals[0]?.status, 'error')

  const log2 = hookLog()
  const res2 = await streamResponse(
    sseStream([contentFrame('a'.repeat(200)), contentFrame('b'.repeat(200))]),
    log2.hooks, undefined, { maxBytes: 256 },
  )
  await res2.text()
  assert.equal(log2.terminals[0]?.status, 'error')
})

test('PR4 非流式：超大响应截断报错；中途错误不伪装成功且带 Retry-After', async () => {
  const log1 = hookLog()
  const res1 = await streamResponse(
    sseStream([contentFrame('x'.repeat(500))]),
    log1.hooks, { model: 'm' }, { maxBytes: 128 },
  )
  assert.equal(res1.status, 502)
  assert.equal(log1.terminals.length, 1)
  assert.equal(log1.terminals[0]?.status, 'error')

  const log2 = hookLog()
  const res2 = await streamResponse(sseStream([
    contentFrame('半截'),
    'data: {"error":{"message":"积分已耗尽 quota exhausted"}}\n\n',
  ]), log2.hooks, { model: 'm' })
  assert.equal(res2.status, 429)
  assert.ok(res2.headers.get('retry-after') !== null)
  assert.equal(log2.terminals[0]?.status, 'error')
  assert.equal(log2.firstContent, 0, '非流式错误不得记成功')
})

// ─────────────────────── 适配器 ───────────────────────

test('PR4 Messages 适配器：error 后不补 message_stop；cancel 传播', async () => {
  const out = toAnthropicSse(sseStream([
    contentFrame('hi'),
    'data: {"error":{"message":"upstream boom"}}\n\n',
  ]), 'm', 'msg_1')
  const text = await new Response(out).text()
  assert.match(text, /event: error/)
  assert.ok(!text.includes('message_stop'), '错误终态不得伪装正常结束')

  let cancelled = false
  const upstream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(enc.encode(contentFrame('hi'))) },
    cancel() { cancelled = true },
  })
  const reader = toAnthropicSse(upstream, 'm', 'msg_2').getReader()
  await reader.read()
  await reader.cancel()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(cancelled, true)
})

test('PR4 Responses 适配器：failed 后不发 completed；尾帧不丢', async () => {
  const out = toResponsesSse(sseStream([
    contentFrame('hi'),
    'data: {"error":{"message":"upstream boom"}}\n\n',
  ]), {} as never, 'm', 'resp_1')
  const text = await new Response(out).text()
  assert.match(text, /response\.failed/)
  assert.ok(!text.includes('response.completed'))

  const tail = toResponsesSse(
    sseStream([contentFrame('尾').replace(/\n\n$/, '')]),
    {} as never, 'm', 'resp_2',
  )
  const tailText = await new Response(tail).text()
  assert.ok(tailText.includes('尾'), '无结尾空行的尾帧不得丢')
})

// ─────────────────────── Buddy 换号行为 ───────────────────────

interface BuddyHarness {
  env: Env
  fetchCalls: () => number
  failures: () => unknown[]
}

function buddyHarness(responses: Array<() => Response>): BuddyHarness {
  let calls = 0
  const failures: unknown[] = []
  const uids = ['uid-a', 'uid-b', 'uid-c', 'uid-d']
  const pool = new Proxy({}, {
    get(_t: unknown, prop: string) {
      return async (arg?: unknown) => {
        if (prop === 'wafGateActive') return false
        if (prop === 'getProviderSettings') return { disabled: [] }
        if (prop === 'getDisabledModels') return []
        if (prop === 'getSession') return ''
        if (prop === 'pick') {
          const exclude = (arg as { exclude?: string[] } | undefined)?.exclude ?? []
          const uid = uids.find((u) => !exclude.includes(u))
          return uid === undefined ? undefined : { uid }
        }
        if (prop === 'getCredential') return { accessToken: 'dummy-token' }
        if (prop === 'applyFailure') { failures.push(arg); return undefined }
        if (prop === 'noteWaf') return false
        return undefined
      }
    },
  })
  const env = {
    ACCOUNT_POOL: {
      idFromName: (name: string) => name,
      get: () => pool,
    },
  } as unknown as Env
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    const make = responses[Math.min(calls, responses.length - 1)]!
    calls += 1
    return make()
  }) as typeof fetch
  // 测试结束恢复（node:test 无全局 teardown，靠 finally 包装调用方）
  ;(buddyHarness as { restore?: () => void }).restore = () => { globalThis.fetch = originalFetch }
  return { env, fetchCalls: () => calls, failures: () => failures }
}

async function buddyChat(h: BuddyHarness): Promise<Response> {
  try {
    const result = await handleChatCompletions(new Request('https://example.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'buddy/test-model',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }), h.env, 'cn')
    return result.response
  } finally {
    ;(buddyHarness as { restore?: () => void }).restore?.()
  }
}

test('PR4 Buddy：确定性参数错误只打 1 个账号、不罚号、回 400', async () => {
  const h = buddyHarness([
    () => new Response('{"error":{"message":"invalid parameter: temperature out of range"}}', { status: 400 }),
  ])
  const res = await buddyChat(h)
  assert.equal(res.status, 400)
  assert.equal(h.fetchCalls(), 1, '确定性错误不得换号放大')
  assert.equal(h.failures().length, 0, '参数错误不罚号')
})

test('PR4 Buddy：内容审查只打 1 个账号、不罚号', async () => {
  const h = buddyHarness([
    () => new Response('{"error":{"message":"content_filter: prompt blocked"}}', { status: 400 }),
  ])
  const res = await buddyChat(h)
  assert.equal(res.status, 400)
  assert.equal(h.fetchCalls(), 1)
  assert.equal(h.failures().length, 0)
})

test('PR4 Buddy：限流换号后成功；403 额度业务码也换号', async () => {
  const okSse = () => new Response(sseStream([contentFrame('成功'), 'data: [DONE]\n\n']), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
  const h1 = buddyHarness([
    () => new Response('{"code":14017,"msg":"rate limited"}', { status: 429 }),
    okSse,
  ])
  const res1 = await buddyChat(h1)
  assert.equal(res1.status, 200)
  assert.ok((await res1.text()).includes('成功'))
  assert.equal(h1.fetchCalls(), 2, '限流应换号')

  const h2 = buddyHarness([
    () => new Response('{"code":14018,"msg":"quota exhausted"}', { status: 403 }),
    okSse,
  ])
  const res2 = await buddyChat(h2)
  assert.equal(res2.status, 200)
  assert.equal(h2.fetchCalls(), 2, '403 额度不得误判 auth 卡死')
})

test('PR4 Buddy：全部限流时回 429 + Retry-After', async () => {
  const h = buddyHarness([
    () => new Response('{"code":14017,"msg":"rate limited"}', { status: 429 }),
  ])
  const res = await buddyChat(h)
  assert.equal(res.status, 429)
  assert.ok(res.headers.get('retry-after') !== null)
  assert.ok(h.fetchCalls() > 1, '限流应轮转多个账号')
})
