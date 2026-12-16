/**
 * PR5 协议保真单测：统一参数归一化、合法工具历史、SSE 聚合。
 *
 * 这些断言锁的是「不能静默改变语义」：非法参数明确抛错，合法参数
 * 原样保留；工具结果只能回答此前有效的调用；聚合不编造结束原因。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanupToolPairing,
  normalizeChatBody,
  normalizeToolChoiceSemantics,
  prepareChatBody,
} from '../src/gateway/payload.ts'
import { aggregateSse, isContentless } from '../src/gateway/stream.ts'

const user = { role: 'user', content: '你好' }
const weatherTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: '查天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } } },
    strict: true,
  },
}

function body(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: 'm', messages: [{ ...user }], ...extra }
}

// ─────────────────────── D1：统一参数归一化 ───────────────────────

test('normalizeChatBody 校验 messages 非空且不修改原消息/tool_calls', () => {
  assert.throws(() => normalizeChatBody({ messages: [] }), /messages 不能为空/)
  assert.throws(() => normalizeChatBody({ messages: 'x' }), /messages 必须是数组/)
  assert.throws(() => normalizeChatBody(null), /请求体必须是 JSON 对象/)

  const messages = [
    { role: 'user', content: '查天气' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: '', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: '晴' },
    { role: 'tool', tool_call_id: 'c2', content: '不应保留' },
  ]
  const input = { model: 'm', messages }
  const out = normalizeChatBody(input)
  assert.notEqual(out.messages, messages, 'messages 数组必须复制')
  const outAssistant = (out.messages as Array<Record<string, unknown>>)[1]!
  assert.notEqual(outAssistant, messages[1], '消息对象必须复制')
  assert.equal((outAssistant.tool_calls as unknown[]).length, 1)
  assert.equal(messages[1]?.tool_calls?.length, 2, '原 tool_calls 不得被清理改动')
  assert.equal(messages.length, 4, '原 messages 不得被删行')
})

test('max_completion_tokens 翻译且非法别名/max_tokens 明确抛错', () => {
  const out = normalizeChatBody(body({ max_completion_tokens: 4096 }))
  assert.equal(out.max_tokens, 4096)
  assert.equal('max_completion_tokens' in out, false)

  const explicit = normalizeChatBody(body({ max_tokens: 100, max_completion_tokens: 999 }))
  assert.equal(explicit.max_tokens, 100, '显式 max_tokens 优先')

  for (const bad of [0, -1, 1.5, '100', null]) {
    assert.throws(
      () => normalizeChatBody(body({ max_completion_tokens: bad })),
      /max_completion_tokens 必须是正整数/,
      `非法别名 ${String(bad)} 不能静默删除`,
    )
    assert.throws(
      () => normalizeChatBody(body({ max_tokens: bad })),
      /max_tokens 必须是正整数/,
    )
  }
  // 即使显式 max_tokens 合法，非法别名也不能被悄悄吞掉。
  assert.throws(
    () => normalizeChatBody(body({ max_tokens: 100, max_completion_tokens: 0 })),
    /max_completion_tokens/,
  )
})

test('tool_choice 语义归一化保留具名选择，未知值与不存在工具抛错', () => {
  for (const value of ['auto', 'none', 'required']) {
    const out = normalizeChatBody(body({ tools: [weatherTool], tool_choice: value }))
    assert.equal(out.tool_choice, value)
  }

  const flat = normalizeChatBody(body({
    tools: [weatherTool],
    tool_choice: { type: 'function', name: 'get_weather' },
  }))
  assert.deepEqual(flat.tool_choice, {
    type: 'function',
    function: { name: 'get_weather' },
  })

  const nested = normalizeChatBody(body({
    tools: [weatherTool],
    tool_choice: { type: 'function', function: { name: 'get_weather' } },
  }))
  assert.deepEqual(nested.tool_choice, flat.tool_choice)

  assert.throws(() => normalizeChatBody(body({ tool_choice: 'sometimes' })), /tool_choice/)
  assert.throws(() => normalizeChatBody(body({ tool_choice: { type: 'allowed_tools' } })), /tool_choice/)
  assert.throws(
    () => normalizeChatBody(body({
      tools: [weatherTool],
      tool_choice: { type: 'function', name: 'missing' },
    })),
    /引用的工具不存在：missing/,
  )
  assert.throws(() => normalizeChatBody(body({ tool_choice: 'required' })), /必须同时提供 tools/)

  // 单独调用语义函数也应完成同样的归一化。
  const direct: Record<string, unknown> = {
    tools: [weatherTool],
    tool_choice: { type: 'function', name: 'get_weather' },
  }
  normalizeToolChoiceSemantics(direct)
  assert.deepEqual(direct.tool_choice, {
    type: 'function',
    function: { name: 'get_weather' },
  })
})

test('parallel_tool_calls/response_format/reasoning_effort 校验后保留', () => {
  const out = normalizeChatBody(body({
    parallel_tool_calls: false,
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'answer',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        strict: true,
      },
    },
    reasoning_effort: 'xhigh',
  }))
  assert.equal(out.parallel_tool_calls, false)
  assert.deepEqual(out.response_format, {
    type: 'json_schema',
    json_schema: {
      name: 'answer',
      schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      strict: true,
    },
  })
  assert.equal(out.reasoning_effort, 'xhigh')

  for (const format of [{ type: 'text' }, { type: 'json_object' }]) {
    assert.deepEqual(normalizeChatBody(body({ response_format: format })).response_format, format)
  }
  assert.throws(() => normalizeChatBody(body({ parallel_tool_calls: 'no' })), /parallel_tool_calls/)
  assert.throws(() => normalizeChatBody(body({ response_format: { type: 'yaml' } })), /response_format\.type/)
  assert.throws(
    () => normalizeChatBody(body({ response_format: { type: 'json_schema', json_schema: { schema: {} } } })),
    /json_schema\.name/,
  )
  assert.throws(
    () => normalizeChatBody(body({
      response_format: { type: 'json_schema', json_schema: { name: 'x', schema: 'no' } },
    })),
    /json_schema\.schema/,
  )
  assert.throws(
    () => normalizeChatBody(body({
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'x', schema: {}, strict: 'yes' },
      },
    })),
    /json_schema\.strict/,
  )
  assert.throws(() => normalizeChatBody(body({ reasoning_effort: 'ultra' })), /reasoning_effort/)
})

test('stream_options 强制 include_usage=true 且保留其他字段，不改 stream', () => {
  const out = normalizeChatBody(body({
    stream: false,
    stream_options: { include_usage: false, chunk_strategy: 'auto' },
  }))
  assert.deepEqual(out.stream_options, { include_usage: true, chunk_strategy: 'auto' })
  assert.equal(out.stream, false, '客户端 stream 语义不在统一归一化里改写')

  assert.deepEqual(normalizeChatBody(body()).stream_options, { include_usage: true })
  assert.throws(() => normalizeChatBody(body({ stream_options: true })), /stream_options 必须是对象/)
  assert.throws(
    () => normalizeChatBody(body({ stream_options: { include_usage: 'yes' } })),
    /include_usage 必须是布尔值/,
  )
})

test('无法保证的参数明确抛错，metadata 与无语义值不误杀', () => {
  const rejected: Array<[Record<string, unknown>, RegExp]> = [
    [{ n: 2 }, /参数 n/],
    [{ n: 0 }, /参数 n/],
    [{ modalities: ['text', 'audio'] }, /modalities/],
    [{ audio: { voice: 'alloy' } }, /参数 audio/],
    [{ prediction: { type: 'content', content: 'x' } }, /参数 prediction/],
    [{ web_search_options: {} }, /web_search_options/],
    [{ logprobs: true }, /logprobs/],
    [{ top_logprobs: 5 }, /top_logprobs/],
    [{ store: true }, /参数 store/],
  ]
  for (const [extra, pattern] of rejected) {
    assert.throws(() => normalizeChatBody(body(extra)), pattern)
  }

  const kept = normalizeChatBody(body({
    n: 1,
    modalities: ['text'],
    logprobs: false,
    store: false,
    metadata: { trace: 'abc' },
  }))
  assert.equal(kept.n, 1)
  assert.deepEqual(kept.modalities, ['text'])
  assert.equal(kept.logprobs, false)
  assert.equal(kept.store, false)
  assert.deepEqual(kept.metadata, { trace: 'abc' })

  const cleaned = normalizeChatBody(body({ metadata: 'not-object', audio: null, top_logprobs: 0 }))
  assert.equal('metadata' in cleaned, false, 'metadata 形状不对只删除，不返回 400')
  assert.equal('audio' in cleaned, false)
  assert.equal('top_logprobs' in cleaned, false)
})

test('tools 校验 function/name/strict 与重复名', () => {
  assert.deepEqual(normalizeChatBody(body({ tools: [weatherTool] })).tools, [weatherTool])
  assert.throws(() => normalizeChatBody(body({ tools: 'x' })), /tools 必须是数组/)
  assert.throws(
    () => normalizeChatBody(body({ tools: [{ type: 'custom', function: { name: 'x' } }] })),
    /function 工具/,
  )
  assert.throws(
    () => normalizeChatBody(body({ tools: [{ type: 'function', function: { name: '' } }] })),
    /function\.name/,
  )
  assert.throws(
    () => normalizeChatBody(body({
      tools: [{ type: 'function', function: { name: 'x', strict: 'yes' } }],
    })),
    /function\.strict/,
  )
  assert.throws(
    () => normalizeChatBody(body({ tools: [weatherTool, weatherTool] })),
    /重复的工具名/,
  )
})

test('developer 经统一归一化降级为 system', () => {
  const out = normalizeChatBody({
    messages: [
      { role: 'developer', content: '系统提示' },
      { role: 'user', content: 'hi' },
    ],
  })
  assert.deepEqual((out.messages as unknown[])[0], { role: 'system', content: '系统提示' })
})

test('prepareChatBody 复用统一归一化后只做 Buddy 特化', () => {
  const result = prepareChatBody({
    model: 'm',
    messages: [{ ...user }],
    tools: [weatherTool],
    tool_choice: { type: 'function', name: 'get_weather' },
    max_completion_tokens: 100,
    stream_options: { include_usage: false },
  })
  const out = JSON.parse(result.body) as Record<string, unknown>
  assert.equal(out.stream, true)
  assert.equal(out.max_tokens, 100)
  assert.deepEqual(out.stream_options, { include_usage: true })
  assert.equal(out.tool_choice, 'auto', 'Buddy 上游只认字符串，具名选择在此降级')
  assert.ok(result.applied.includes('stream=true'))
  assert.ok(result.applied.includes('max_completion_tokens→max_tokens'))
  assert.ok(result.applied.includes('stream_options.include_usage'))
  assert.ok(result.applied.includes('tool_choice→auto'))

  // 统一入口的明确错误不能被 Buddy 降级路径吞掉。
  assert.throws(() => prepareChatBody(body({ tool_choice: 'sometimes' })), /tool_choice/)
  assert.throws(() => prepareChatBody(body({ n: 2 })), /参数 n/)
})

// ─────────────────────── D2：合法工具历史 ───────────────────────

test('cleanupToolPairing 只认此前有效声明，重复结果与重复 id 都清理', () => {
  const messages = [
    { role: 'tool', tool_call_id: 'early', content: '声明前' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'early', type: 'function', function: { name: 'f', arguments: '{}' } },
        { id: 'early', type: 'function', function: { name: 'f', arguments: '{}' } },
        { type: 'function', function: { name: 'no_id', arguments: '{}' } },
        { id: 'empty', type: 'function', function: { name: '', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'early', content: '第一次回答' },
    { role: 'tool', tool_call_id: 'early', content: '重复回答' },
    { role: 'tool', tool_call_id: 'empty', content: '对应调用已被剔除' },
    { role: 'assistant', content: '完成' },
  ]
  const cleaned = cleanupToolPairing(messages) as Array<Record<string, unknown>>
  assert.equal(cleaned.length, 3)
  assert.equal((cleaned[0]!.tool_calls as unknown[]).length, 1, '重复/缺 id/空名调用只留第一个有效项')
  assert.equal(cleaned[1]!.content, '第一次回答')
  assert.equal(cleaned[2]!.content, '完成')
  assert.equal(messages.length, 6, '原数组不修改')
  assert.equal(messages[1]?.tool_calls?.length, 4, '原消息对象不修改')
  assert.notEqual(cleaned[0], messages[1], '被改写的消息必须复制')
})

test('cleanupToolPairing 全剔除删字段、无改动返回原引用、developer 保留降级', () => {
  const allBad = [{ role: 'assistant', content: 'x', tool_calls: [{ function: { name: 'f' } }] }]
  const cleaned = cleanupToolPairing(allBad) as Array<Record<string, unknown>>
  assert.equal('tool_calls' in cleaned[0]!, false)
  assert.equal('tool_calls' in allBad[0]!, true, '原对象不得被删字段')

  const legal = [
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ]
  assert.equal(cleanupToolPairing(legal), legal, '无改动返回原数组引用')

  const developer = cleanupToolPairing([
    { role: 'developer', content: '提示' },
    { role: 'developer', content: '' },
    { role: 'user', content: 'hi' },
  ]) as Array<Record<string, unknown>>
  assert.deepEqual(developer, [
    { role: 'system', content: '提示' },
    { role: 'user', content: 'hi' },
  ])
})

// ─────────────────────── D3：aggregateSse 保真 ───────────────────────

test('aggregateSse 多 choices 按 index 分开聚合并排序', () => {
  const sse = [
    'data: {"id":"x","choices":[{"index":1,"delta":{"content":"乙","reasoning_content":"想乙","refusal":"拒乙"},"finish_reason":null},{"index":0,"delta":{"content":"甲","reasoning_content":"想甲"},"finish_reason":null}]}',
    'data: {"id":"x","choices":[{"index":0,"delta":{"content":"一","annotations":[{"type":"url","url":"https://example.com"}]},"finish_reason":"stop"},{"index":1,"delta":{"content":"二","annotations":[{"type":"file","id":"f1"}]},"finish_reason":"length"}]}',
    'data: [DONE]',
  ].join('\n')
  const out = aggregateSse(sse, { model: 'm', now: 0 })
  assert.deepEqual(out.choices.map((c) => c.index), [0, 1])
  assert.equal(out.choices[0]!.message.content, '甲一')
  assert.equal(out.choices[0]!.message.reasoning_content, '想甲')
  assert.deepEqual(out.choices[0]!.message.annotations, [{ type: 'url', url: 'https://example.com' }])
  assert.equal(out.choices[0]!.finish_reason, 'stop')
  assert.equal(out.choices[1]!.message.content, '乙二')
  assert.equal(out.choices[1]!.message.reasoning_content, '想乙')
  assert.equal(out.choices[1]!.message.refusal, '拒乙')
  assert.deepEqual(out.choices[1]!.message.annotations, [{ type: 'file', id: 'f1' }])
  assert.equal(out.choices[1]!.finish_reason, 'length')
})

test('aggregateSse 稀疏 tool_calls 紧凑排序并合并分片', () => {
  const sse = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":2,"id":"call_2","type":"function","function":{"name":"second","arguments":"{\\"b\\":"}}]},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_","type":"function","function":{"name":"get_","arguments":"{\\"a\\":"}}]},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":2,"function":{"arguments":"2}"}},{"index":0,"id":"0","function":{"name":"weather","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}',
  ].join('\n')
  const out = aggregateSse(sse, { model: 'm', now: 0 })
  const calls = out.choices[0]!.message.tool_calls as Array<Record<string, unknown>>
  assert.equal(calls.length, 2, '稀疏 index 不能留下 null 洞')
  assert.deepEqual(calls.map((c) => c.index), [0, 2])
  assert.equal(calls[0]!.id, 'call_0')
  assert.deepEqual(calls[0]!.function, { name: 'get_weather', arguments: '{"a":1}' })
  assert.deepEqual(calls[1]!.function, { name: 'second', arguments: '{"b":2}' })
  assert.equal(calls[1]!.type, 'function')
})

test('aggregateSse 无 finish_reason 不编造，空流保持 null', () => {
  const partial = aggregateSse(
    'data: {"choices":[{"index":0,"delta":{"content":"未完"},"finish_reason":null}]}',
    { model: 'm', now: 0 },
  )
  assert.equal(partial.choices[0]!.message.content, '未完')
  assert.equal(partial.choices[0]!.finish_reason, null)

  const toolPartial = aggregateSse(
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"f","arguments":"{}"}}]}}]}',
    { model: 'm', now: 0 },
  )
  assert.equal(toolPartial.choices[0]!.finish_reason, null, '有工具调用也不能编造 tool_calls')

  const empty = aggregateSse('', { model: 'm', now: 0 })
  assert.equal(empty.choices[0]!.message.content, '')
  assert.equal(empty.choices[0]!.finish_reason, null)
})

test('aggregateSse 聚合 message 形态的 content/refusal/annotations/tool_calls', () => {
  const annotation = { type: 'url_citation', url: 'https://example.com' }
  const frame = {
    id: 'x',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: '完整回答',
        refusal: '部分拒绝',
        annotations: [annotation, annotation],
        tool_calls: [{
          index: 3,
          id: 'c3',
          type: 'function',
          function: { name: 'lookup', arguments: '{"q":"x"}' },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  }
  const out = aggregateSse(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]`, { model: 'm', now: 0 })
  const message = out.choices[0]!.message
  assert.equal(message.content, '完整回答')
  assert.equal(message.refusal, '部分拒绝')
  assert.deepEqual(message.annotations, [annotation], '重复 annotations 去重')
  assert.equal((message.tool_calls as Array<Record<string, unknown>>)[0]!.index, 3)
  assert.equal(out.choices[0]!.finish_reason, 'tool_calls')
  assert.equal(isContentless({ message: { content: '', refusal: '拒绝' } }), false)
})
