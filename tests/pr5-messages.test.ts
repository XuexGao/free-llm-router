/**
 * PR5：Messages 字段保真行为测试。
 *
 * 口径：能映射就映射（thinking/document/is_error/strict/并行开关），
 * 不能映射明确 400（服务端工具/search_result/未知块/未知 tool_choice），
 * 只有 cache_control 与 redacted_thinking 有据降级（剥离/占位，内容不丢）。
 * 流式重点：并行工具交错分片不串、message_start 先于首帧、ping 心跳。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MessagesError,
  estimateMessagesTokens,
  handleCountTokens,
  messagesToChat,
  messagesToChatBody,
  thinkingToReasoningEffort,
  toAnthropicSse,
  toolsToChat,
} from '../src/gateway/messages.ts'

/** 断言抛 MessagesError 且状态码为 400。 */
function assert400(fn: () => unknown, label: string): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof MessagesError && error.status === 400,
    label,
  )
}

function chatBody(extra: Record<string, unknown>): Record<string, unknown> {
  return messagesToChatBody(
    { messages: [{ role: 'user', content: 'hi' }], max_tokens: 4096, ...extra },
    'm',
  )
}

// ─────────────────────── thinking ───────────────────────

test('thinking enabled：budget 分档映射 reasoning_effort', () => {
  assert.equal(thinkingToReasoningEffort({ type: 'enabled', budget_tokens: 1024 }), 'low')
  assert.equal(thinkingToReasoningEffort({ type: 'enabled', budget_tokens: 8192 }), 'medium')
  assert.equal(thinkingToReasoningEffort({ type: 'enabled', budget_tokens: 31999 }), 'high')
  assert.equal(chatBody({ thinking: { type: 'enabled', budget_tokens: 8192 } }).reasoning_effort, 'medium')
})

test('thinking disabled → none（保留关思考意图，不删除）；adaptive → medium/effort', () => {
  assert.equal(thinkingToReasoningEffort({ type: 'disabled' }), 'none')
  assert.equal(thinkingToReasoningEffort({ type: 'adaptive' }), 'medium')
  assert.equal(
    thinkingToReasoningEffort({ type: 'adaptive' }, { effort: 'high' }),
    'high',
  )
  assert.equal(
    thinkingToReasoningEffort({ type: 'adaptive' }, { effort: 'max' }),
    'high',
    'max 压到 Chat 最高档',
  )
})

test('thinking 未知 type / budget 非法 → 400；budget>=max_tokens 仍映射不打断', () => {
  assert400(() => thinkingToReasoningEffort({ type: 'turbo' }), '未知 type')
  assert400(() => thinkingToReasoningEffort({ type: 'enabled' }), '缺 budget')
  assert400(() => thinkingToReasoningEffort({ type: 'enabled', budget_tokens: 0 }), 'budget=0')
  assert400(() => thinkingToReasoningEffort({ type: 'enabled', budget_tokens: 1.5 }), 'budget 非整数')
  assert400(() => thinkingToReasoningEffort('enabled'), 'thinking 非对象')
  assert400(
    () => thinkingToReasoningEffort({ type: 'adaptive' }, { effort: 'ultra' }),
    '未知 effort',
  )
  // 官方要求 max_tokens > budget，但旧行为可跑：映射档位、不新增 400
  const chat = messagesToChatBody(
    {
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 8192 },
    },
    'm',
  )
  assert.equal(chat.reasoning_effort, 'medium')
  assert.equal(chat.max_tokens, 4096, '不擅自抬高 max_tokens')
})

test('历史 thinking 块 → reasoning_content；redacted 占位降级不 400', () => {
  const msgs = messagesToChat([
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先想想', signature: 'sig' },
        { type: 'redacted_thinking', data: '加密数据' },
        { type: 'text', text: '答案' },
      ],
    },
    { role: 'user', content: '继续' },
  ]) as Array<Record<string, unknown>>
  assert.equal(msgs[0]?.content, '答案')
  assert.match(String(msgs[0]?.reasoning_content), /先想想/)
  assert.match(String(msgs[0]?.reasoning_content), /\[redacted_thinking omitted\]/)
  assert.ok(!JSON.stringify(msgs).includes('加密数据'), '密文不转发')
  // thinking 出现在 user 里是放错位置 → 400
  assert400(
    () => messagesToChat([{ role: 'user', content: [{ type: 'thinking', thinking: 'x' }] }]),
    'user 里的 thinking',
  )
})

// ─────────────────────── cache_control 降级 ───────────────────────

test('cache_control：system/text/tool/tool_result 内容保留、字段剥离', () => {
  const chat = messagesToChatBody(
    {
      system: [{ type: 'text', text: 'SYS', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'f', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'c1', content: '结果', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: '继续', cache_control: { type: 'ephemeral' } },
          ],
        },
      ],
      max_tokens: 100,
      tools: [{
        name: 'f',
        description: '工具',
        input_schema: { type: 'object', properties: {} },
        cache_control: { type: 'ephemeral' },
      }],
      cache_control: { type: 'ephemeral' },
    },
    'm',
  )
  const serialized = JSON.stringify(chat)
  assert.ok(!serialized.includes('cache_control'), '缓存提示剥离、不假装生效')
  assert.ok(serialized.includes('SYS') && serialized.includes('结果') && serialized.includes('继续'),
    '内容一块不丢')
  assert.equal((chat.tools as unknown[]).length, 1)
})

test('cache_control 形状非法 → 400', () => {
  assert400(
    () => chatBody({ system: [{ type: 'text', text: 'x', cache_control: { type: 'persistent' } }] }),
    '未知 cache_control.type',
  )
  assert400(
    () => chatBody({ system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1d' } }] }),
    '未知 ttl',
  )
  assert400(() => chatBody({ cache_control: 'ephemeral' }), '顶层 cache_control 非对象')
})

// ─────────────────────── document / 未知块 ───────────────────────

test('document 纯文本来源映射为文本（text 与 content 两种）', () => {
  const msgs = messagesToChat([{
    role: 'user',
    content: [
      {
        type: 'document',
        title: '说明',
        source: { type: 'text', media_type: 'text/plain', data: '文档正文' },
      },
      { type: 'document', source: { type: 'content', content: [{ type: 'text', text: '第二份' }] } },
    ],
  }]) as Array<Record<string, unknown>>
  assert.match(String(msgs[0]?.content), /文档正文/)
  assert.match(String(msgs[0]?.content), /说明/, 'title 元数据保留')
  assert.match(String(msgs[0]?.content), /第二份/)
})

test('document base64/url/file 与 search_result/未知块 → 400 不跳过', () => {
  const doc = (source: unknown) => () => messagesToChat([{
    role: 'user',
    content: [{ type: 'document', source }],
  }])
  assert400(doc({ type: 'base64', media_type: 'application/pdf', data: 'AAAA' }), 'PDF base64')
  assert400(doc({ type: 'url', url: 'https://example.com/a.pdf' }), 'url 不下载')
  assert400(doc({ type: 'file', file_id: 'file_1' }), 'file 来源')
  assert400(
    () => messagesToChat([{
      role: 'user',
      content: [{ type: 'search_result', title: 't', source: 's', content: [] }],
    }]),
    'search_result',
  )
  assert400(
    () => messagesToChat([{ role: 'user', content: [{ type: 'mystery_block', text: 'x' }] }]),
    '未知块',
  )
})

// ─────────────────────── tool_result.is_error ───────────────────────

test('tool_result.is_error=true：[tool_error] 前缀 + is_error 字段；false 不加', () => {
  const msgs = messagesToChat([{
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'c1', content: '命令失败', is_error: true },
      { type: 'tool_result', tool_use_id: 'c2', content: '正常结果', is_error: false },
    ],
  }]) as Array<Record<string, unknown>>
  assert.equal(msgs[0]?.content, '[tool_error] 命令失败')
  assert.equal(msgs[0]?.is_error, true)
  assert.equal(msgs[1]?.content, '正常结果')
  assert.ok(msgs[1] !== undefined && !('is_error' in msgs[1]), 'false 不加标记')
  assert400(
    () => messagesToChat([{
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'x', is_error: 'yes' }],
    }]),
    'is_error 非布尔',
  )
})

// ─────────────────────── tools / tool_choice ───────────────────────

test('tools：服务端工具/缺 input_schema → 400；strict 保留', () => {
  assert400(
    () => toolsToChat([{ type: 'web_search_20250305', name: 'web_search' }]),
    '服务端工具不丢弃、明确拒绝',
  )
  assert400(() => toolsToChat([{ name: 'f', description: '缺 schema' }]), '缺 input_schema')
  assert400(() => toolsToChat([{ input_schema: { type: 'object' } }]), '缺 name')
  const tools = toolsToChat([{
    name: 'f',
    input_schema: { type: 'object', properties: {} },
    strict: true,
  }]) as Array<{ function: Record<string, unknown> }>
  assert.equal(tools[0]?.function.strict, true)
})

test('tool_choice：disable_parallel_tool_use → parallel_tool_calls=false；未知/缺 name → 400', () => {
  const chat = chatBody({
    tools: [{ name: 'f', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
  })
  assert.equal(chat.tool_choice, 'auto')
  assert.equal(chat.parallel_tool_calls, false)
  const chat2 = chatBody({ tool_choice: { type: 'any', disable_parallel_tool_use: false } })
  assert.ok(!('parallel_tool_calls' in chat2), 'false 不强行开启并行')
  assert400(() => chatBody({ tool_choice: { type: 'sometimes' } }), '未知 tool_choice.type')
  assert400(() => chatBody({ tool_choice: { type: 'tool' } }), 'tool 缺 name')
})

// ─────────────────────── 流式 ───────────────────────

const enc = new TextEncoder()

function sseUpstream(frames: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) controller.enqueue(enc.encode(frame))
      controller.close()
    },
  })
}

function chunkFrame(delta: unknown, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`
}

interface SseEventParsed { event: string; data: Record<string, unknown> }

function parseEvents(text: string): SseEventParsed[] {
  return text.split('\n\n').filter((part) => part.trim() !== '').map((part) => {
    const event = /^event: (.+)$/m.exec(part)?.[1] ?? ''
    const data = JSON.parse(/^data: (.+)$/m.exec(part)?.[1] ?? '{}') as Record<string, unknown>
    return { event, data }
  })
}

/** 按块 index 拼回每个工具的参数与名字。 */
function collectTools(events: SseEventParsed[]): Map<number, { name: string; args: string }> {
  const tools = new Map<number, { name: string; args: string }>()
  for (const { event, data } of events) {
    if (event === 'content_block_start') {
      const block = data.content_block as Record<string, unknown>
      if (block.type === 'tool_use') {
        tools.set(Number(data.index), { name: String(block.name), args: '' })
      }
    }
    if (event === 'content_block_delta') {
      const delta = data.delta as Record<string, unknown>
      const tool = tools.get(Number(data.index))
      if (tool !== undefined && delta.type === 'input_json_delta') {
        tool.args += String(delta.partial_json)
      }
    }
  }
  return tools
}

test('流式并行工具：index 交错分片各开块、参数不串、各自 stop', async () => {
  const out = toAnthropicSse(sseUpstream([
    chunkFrame({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'fa', arguments: '{"x":' } }] }),
    chunkFrame({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'fb', arguments: '{"y":' } }] }),
    chunkFrame({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
    chunkFrame({ tool_calls: [{ index: 1, function: { name: '', arguments: '2}' } }] }),
    chunkFrame({}, 'tool_calls'),
  ]), 'm', 'msg_par', { pingIntervalMs: 0 })
  const events = parseEvents(await new Response(out).text())
  assert.equal(events[0]?.event, 'message_start')
  assert.equal(events.at(-1)?.event, 'message_stop')
  const tools = [...collectTools(events).values()]
  assert.deepEqual(tools, [
    { name: 'fa', args: '{"x":1}' },
    { name: 'fb', args: '{"y":2}' },
  ])
  const starts = events.filter((e) => e.event === 'content_block_start')
  const stops = events.filter((e) => e.event === 'content_block_stop')
  assert.equal(starts.length, 2, '两个工具各开一块（同 index 空 name 不重开）')
  assert.deepEqual(
    stops.map((e) => e.data.index).sort(),
    starts.map((e) => e.data.index).sort(),
    '每块都有独立 stop',
  )
  const delta = events.find((e) => e.event === 'message_delta')
  assert.equal((delta?.data.delta as Record<string, unknown>).stop_reason, 'tool_use')
})

test('流式同 index 重复 name 不重开；无 index 按 id 推断不串', async () => {
  const repeated = parseEvents(await new Response(toAnthropicSse(sseUpstream([
    chunkFrame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":' } }] }),
    chunkFrame({ tool_calls: [{ index: 0, function: { name: 'f', arguments: '1}' } }] }),
  ]), 'm', 'msg_rep', { pingIntervalMs: 0 })).text())
  assert.equal(
    repeated.filter((e) => e.event === 'content_block_start').length,
    1,
    '重复 name 是同一调用的后续分片',
  )

  const byId = parseEvents(await new Response(toAnthropicSse(sseUpstream([
    chunkFrame({ tool_calls: [{ id: 'c1', function: { name: 'fa', arguments: '{"x":' } }] }),
    chunkFrame({ tool_calls: [{ id: 'c2', function: { name: 'fb', arguments: '{"y":' } }] }),
    chunkFrame({ tool_calls: [{ id: 'c1', function: { arguments: '1}' } }] }),
    chunkFrame({ tool_calls: [{ id: 'c2', function: { arguments: '2}' } }] }),
  ]), 'm', 'msg_id', { pingIntervalMs: 0 })).text())
  assert.deepEqual([...collectTools(byId).values()], [
    { name: 'fa', args: '{"x":1}' },
    { name: 'fb', args: '{"y":2}' },
  ])
})

test('流式文本与工具交错：块顺序合法、index 不撞', async () => {
  const events = parseEvents(await new Response(toAnthropicSse(sseUpstream([
    chunkFrame({ content: '先说一句' }),
    chunkFrame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }] }),
    chunkFrame({ content: '工具后的话' }),
    chunkFrame({}, 'stop'),
  ]), 'm', 'msg_mix', { pingIntervalMs: 0 })).text())
  const starts = events.filter((e) => e.event === 'content_block_start')
  assert.equal(starts.length, 3, '文本/工具/文本三块')
  assert.deepEqual(starts.map((e) => e.data.index), [0, 1, 2])
  const stops = events.filter((e) => e.event === 'content_block_stop')
  assert.equal(stops.length, 3, '每块都关')
  // 文本块必须在工具块开启前关闭（顺序合法）
  const firstTextStop = events.findIndex(
    (e) => e.event === 'content_block_stop' && e.data.index === 0,
  )
  const toolStart = events.findIndex(
    (e) => e.event === 'content_block_start' && e.data.index === 1,
  )
  assert.ok(firstTextStop >= 0 && firstTextStop < toolStart)
})

test('message_start 在首帧前立即发送（上游沉默也能先读到）', async () => {
  let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) { upstreamController = controller },
  })
  const reader = toAnthropicSse(upstream, 'm', 'msg_early', { pingIntervalMs: 0 }).getReader()
  const first = await Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('message_start 未到')), 2000)),
  ])
  assert.match(new TextDecoder().decode(first.value), /event: message_start/)
  upstreamController?.close()
  await reader.read().then(async () => { await reader.cancel() })
})

test('ping 心跳：沉默时发 event: ping，终态后停且 error 后不补 message_stop', async () => {
  let upstreamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) { upstreamController = controller },
  })
  const reader = toAnthropicSse(upstream, 'm', 'msg_ping', { pingIntervalMs: 20 }).getReader()
  const decoder = new TextDecoder()
  let received = ''
  const deadline = Date.now() + 3000
  while (!received.includes('event: ping') && Date.now() < deadline) {
    const { value, done } = await reader.read()
    if (done) break
    received += decoder.decode(value, { stream: true })
  }
  assert.match(received, /event: message_start/)
  assert.match(received, /event: ping/, '沉默满间隔应发 ping')
  // 随后上游报错：应发 error、不得补 message_stop，流随之结束（心跳停表）
  upstreamController?.enqueue(enc.encode('data: {"error":{"message":"boom"}}\n\n'))
  upstreamController?.close()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    received += decoder.decode(value, { stream: true })
  }
  assert.match(received, /event: error/)
  assert.ok(!received.includes('message_stop'), 'error 后不伪装正常结束')
})

// ─────────────────────── count_tokens ───────────────────────

test('count_tokens 估算：结构化遍历，不计 JSON 协议键名', () => {
  // 一条 'hi' 消息：消息开销 4 + 文本 1；旧实现把 role/content/type 等
  // 键名与转义全算进去会明显更高。
  assert.equal(
    estimateMessagesTokens({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    5,
  )
  const base = estimateMessagesTokens({
    model: 'm',
    messages: [{ role: 'user', content: 'hello world, this is a test message' }],
  })
  const withSystem = estimateMessagesTokens({
    model: 'm',
    system: [{ type: 'text', text: 'you are a helpful assistant', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'hello world, this is a test message' }],
  })
  assert.ok(withSystem > base, 'system 计入')
  const withTools = estimateMessagesTokens({
    model: 'm',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{
      name: 'get_weather',
      description: '查询某个城市的天气情况',
      input_schema: {
        type: 'object',
        properties: { city: { type: 'string', description: '城市名称' } },
        required: ['city'],
      },
    }],
  })
  const withoutTools = estimateMessagesTokens({
    model: 'm',
    messages: [{ role: 'user', content: 'hello' }],
  })
  assert.ok(withTools > withoutTools + 10, '工具 schema 计入')
})

test('count_tokens 估算：图片固定值、document 文本计入、thinking 预算不计', () => {
  const image = (data: string) => estimateMessagesTokens({
    model: 'm',
    messages: [{
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }],
    }],
  })
  assert.equal(image('AAAA'), image('A'.repeat(100_000)), '图片不按 base64 长度计')
  assert.ok(image('AAAA') >= 1600, '图片按固定量级计')

  const withDoc = estimateMessagesTokens({
    model: 'm',
    messages: [{
      role: 'user',
      content: [{
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: '文档正文'.repeat(100) },
      }],
    }],
  })
  assert.ok(withDoc > 300, 'document 文本计入')

  const plain = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
  assert.equal(
    estimateMessagesTokens({ ...plain, thinking: { type: 'enabled', budget_tokens: 31999 } }),
    estimateMessagesTokens(plain),
    'thinking budget 是输出预算，不计入 input',
  )
  const withThinkingHistory = estimateMessagesTokens({
    model: 'm',
    messages: [
      { role: 'assistant', content: [{ type: 'thinking', thinking: '思考'.repeat(50) }, { type: 'text', text: '答' }] },
      { role: 'user', content: '继续' },
    ],
  })
  assert.ok(withThinkingHistory > 100, '历史 thinking 文本计入')
})

test('count_tokens 入口：model 缺失/非法 JSON/messages 非数组 → Anthropic 形状 400；白名单 403', async () => {
  const env = {} as never
  const post = (body: string) => new Request('https://x/v1/messages/count_tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })

  const noModel = await handleCountTokens(post('{"messages":[]}'), env)
  assert.equal(noModel.response.status, 400)
  const noModelBody = await noModel.response.json() as Record<string, unknown>
  assert.equal(noModelBody.type, 'error', 'Anthropic 错误形状')
  assert.equal((noModelBody.error as Record<string, unknown>).type, 'invalid_request_error')

  const badJson = await handleCountTokens(post('{坏 JSON'), env)
  assert.equal(badJson.response.status, 400)
  assert.equal((await badJson.response.json() as Record<string, unknown>).type, 'error')

  const badMessages = await handleCountTokens(post('{"model":"m","messages":"hi"}'), env)
  assert.equal(badMessages.response.status, 400)

  const subkey = { record: { limits: { models: ['allowed'] } } } as never
  const forbidden = await handleCountTokens(
    post('{"model":"forbidden","messages":[{"role":"user","content":"hi"}]}'),
    env,
    subkey,
  )
  assert.equal(forbidden.response.status, 403, '白名单保持 403')

  const ok = await handleCountTokens(
    post('{"model":"allowed","messages":[{"role":"user","content":"hello world"}]}'),
    env,
    subkey,
  )
  assert.equal(ok.response.status, 200)
  assert.ok(((await ok.response.json()) as { input_tokens: number }).input_tokens > 0)
})
