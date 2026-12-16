/**
 * PR5 Responses 字段保真单测。
 *
 * 原则：不能兑现的语义明确 400（ResponsesError），能兑现的必须映射 + 回显，
 * 不许静默丢弃。流式侧覆盖终态单发、content_filter、refusal、annotations。
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  toChatBody, toResponsesObject, toResponsesSse, ResponsesError,
  type ResponsesRequest,
} from '../src/gateway/responses.ts'

/** 断言抛 ResponsesError 且状态 400。 */
function assert400(fn: () => unknown, label: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ResponsesError, `${label}：应抛 ResponsesError`)
    assert.equal((err as ResponsesError).status, 400, `${label}：状态应为 400`)
    return true
  }, label)
}

/** 构造一个最小非流式聚合结果。 */
function aggregated(message: Record<string, unknown>, finishReason = 'stop'): never {
  return {
    id: 'x', object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: '', ...message }, finish_reason: finishReason }],
  } as never
}

/** 把上游 Chat SSE 帧喂给 toResponsesSse，返回解析出的事件列表。 */
async function streamEvents(
  frames: string[],
  request: ResponsesRequest = { input: 'hi' },
): Promise<Array<Record<string, unknown>>> {
  const enc = new TextEncoder()
  const upstream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(enc.encode(f))
      controller.close()
    },
  })
  const text = await new Response(toResponsesSse(upstream, request, 'm', 'resp_1')).text()
  const events: Array<Record<string, unknown>> = []
  for (const block of text.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (line !== undefined) events.push(JSON.parse(line.slice('data:'.length)) as Record<string, unknown>)
  }
  return events
}

const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const deltaFrame = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  frame({ choices: [{ delta, finish_reason: finishReason }] })

// ─────────────────────────── text.format ───────────────────────────

test('text.format text/json_object 映射 response_format 并回显', () => {
  const a = toChatBody({ input: 'hi', text: { format: { type: 'text' } } }, 'm')
  assert.deepEqual(a.response_format, { type: 'text' })
  const b = toChatBody({ input: 'hi', text: { format: { type: 'json_object' } } }, 'm')
  assert.deepEqual(b.response_format, { type: 'json_object' })
  const obj = toResponsesObject(
    { input: 'hi', text: { format: { type: 'json_object' } } }, 'm',
    aggregated({ content: '{}' }), 'r',
  )
  assert.deepEqual(obj.text, { format: { type: 'json_object' } }, '回显请求格式，不恒 text')
})

test('text.format json_schema 扁平转 Chat 嵌套并回显（含 strict/description）', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }
  const format = { type: 'json_schema', name: 'out', schema, strict: true, description: '输出' }
  const chat = toChatBody({ input: 'hi', text: { format } }, 'm')
  assert.deepEqual(chat.response_format, {
    type: 'json_schema',
    json_schema: { name: 'out', schema, strict: true, description: '输出' },
  })
  const obj = toResponsesObject({ input: 'hi', text: { format } }, 'm', aggregated({ content: '{}' }), 'r')
  assert.deepEqual(obj.text, { format }, '回显 Responses 扁平形状')
})

test('text.format json_schema 缺 name/schema、strict 非 boolean、未知 format 均 400', () => {
  assert400(() => toChatBody({ input: 'hi', text: { format: { type: 'json_schema', schema: {} } } }, 'm'), '缺 name')
  assert400(() => toChatBody({ input: 'hi', text: { format: { type: 'json_schema', name: 'x' } } }, 'm'), '缺 schema')
  assert400(() => toChatBody({
    input: 'hi', text: { format: { type: 'json_schema', name: 'x', schema: {}, strict: 'yes' } },
  }, 'm'), 'strict 非 boolean')
  assert400(() => toChatBody({ input: 'hi', text: { format: { type: 'yaml' } } }, 'm'), '未知 format')
  assert400(() => toChatBody({ input: 'hi', text: 'json' }, 'm'), 'text 非对象')
  assert400(() => toChatBody({ input: 'hi', text: { format: { type: 'text' }, verbosity: 'loud' } }, 'm'), 'verbosity 非法')
})

test('text.verbosity 映射并回显；缺省 text 回显 text 且不发 response_format', () => {
  const chat = toChatBody({ input: 'hi', text: { verbosity: 'low' } }, 'm')
  assert.equal(chat.verbosity, 'low')
  const obj = toResponsesObject({ input: 'hi', text: { verbosity: 'low' } }, 'm', aggregated({ content: 'a' }), 'r')
  assert.deepEqual(obj.text, { format: { type: 'text' }, verbosity: 'low' })
  const plain = toChatBody({ input: 'hi' }, 'm')
  assert.equal(plain.response_format, undefined)
})

// ─────────────────────── parallel_tool_calls ───────────────────────

test('parallel_tool_calls 映射并回显；非 boolean 400；缺省回显 true', () => {
  const chat = toChatBody({ input: 'hi', parallel_tool_calls: false }, 'm')
  assert.equal(chat.parallel_tool_calls, false)
  const obj = toResponsesObject({ input: 'hi', parallel_tool_calls: false }, 'm', aggregated({ content: 'a' }), 'r')
  assert.equal(obj.parallel_tool_calls, false)
  const dflt = toResponsesObject({ input: 'hi' }, 'm', aggregated({ content: 'a' }), 'r')
  assert.equal(dflt.parallel_tool_calls, true)
  assert400(() => toChatBody({ input: 'hi', parallel_tool_calls: 'yes' }, 'm'), 'parallel 非 boolean')
})

// ─────────────────────────── tools ───────────────────────────

test('tools function 保留 strict；strict 非 boolean / 缺 name / 非 function 均 400', () => {
  const chat = toChatBody({
    input: 'hi',
    tools: [{ type: 'function', name: 'f', parameters: { type: 'object' }, strict: true }],
  }, 'm')
  const fn = (chat.tools as Array<Record<string, unknown>>)[0]!.function as Record<string, unknown>
  assert.equal(fn.strict, true, 'strict 必须保留到 chat function.strict')
  assert400(() => toChatBody({
    input: 'hi', tools: [{ type: 'function', name: 'f', strict: 'yes' }],
  }, 'm'), 'strict 非 boolean')
  assert400(() => toChatBody({ input: 'hi', tools: [{ type: 'function', parameters: {} }] }, 'm'), '缺 name 不丢弃')
  assert400(() => toChatBody({ input: 'hi', tools: [{ type: 'web_search' }] }, 'm'), '非 function 工具')
  assert400(() => toChatBody({ input: 'hi', tools: ['f'] }, 'm'), 'tools 条目非对象')
})

// ─────────────────────────── tool_choice ───────────────────────────

test('tool_choice 字符串与两种 function 对象写法归一化；未知 400；回显扁平形状', () => {
  for (const v of ['auto', 'none', 'required']) {
    assert.equal(toChatBody({ input: 'hi', tool_choice: v }, 'm').tool_choice, v)
  }
  const flat = toChatBody({ input: 'hi', tool_choice: { type: 'function', name: 'f' } }, 'm')
  assert.deepEqual(flat.tool_choice, { type: 'function', function: { name: 'f' } })
  const nested = toChatBody({ input: 'hi', tool_choice: { type: 'function', function: { name: 'f' } } }, 'm')
  assert.deepEqual(nested.tool_choice, { type: 'function', function: { name: 'f' } })
  const obj = toResponsesObject(
    { input: 'hi', tool_choice: { type: 'function', function: { name: 'f' } } }, 'm',
    aggregated({ content: 'a' }), 'r',
  )
  assert.deepEqual(obj.tool_choice, { type: 'function', name: 'f' }, '回显 Responses 扁平形状')
  assert400(() => toChatBody({ input: 'hi', tool_choice: 'sometimes' }, 'm'), '未知字符串')
  assert400(() => toChatBody({ input: 'hi', tool_choice: { type: 'web_search' } }, 'm'), '非 function 选择')
  assert400(() => toChatBody({ input: 'hi', tool_choice: { type: 'function' } }, 'm'), 'function 缺 name')
  assert400(() => toChatBody({ input: 'hi', tool_choice: 42 }, 'm'), 'tool_choice 非法类型')
})

// ─────────────────────────── truncation ───────────────────────────

test("truncation disabled/缺省可接受并回显 disabled；auto 与其他值 400", () => {
  toChatBody({ input: 'hi', truncation: 'disabled' }, 'm')
  toChatBody({ input: 'hi' }, 'm')
  const obj = toResponsesObject({ input: 'hi', truncation: 'disabled' }, 'm', aggregated({ content: 'a' }), 'r')
  assert.equal(obj.truncation, 'disabled')
  assert400(() => toChatBody({ input: 'hi', truncation: 'auto' }, 'm'), 'auto 不能静默')
  assert400(() => toChatBody({ input: 'hi', truncation: 'yes' }, 'm'), '其他值')
})

// ─────────────────────────── input content ───────────────────────────

test('input content 文件块/未知块/input_image 缺 image_url 均 400', () => {
  const wrap = (part: unknown): ResponsesRequest => ({
    input: [{ role: 'user', content: [part] }],
  })
  assert400(() => toChatBody(wrap({ type: 'input_file', file_id: 'file_1' }), 'm'), 'input_file')
  assert400(() => toChatBody(wrap({ type: 'file', file_id: 'file_1' }), 'm'), 'file')
  assert400(() => toChatBody(wrap({ type: 'input_audio', audio: 'x' }), 'm'), '未知语义块')
  assert400(() => toChatBody(wrap({ type: 'input_image', file_id: 'file_1' }), 'm'), 'input_image 只有 file_id')
  assert400(() => toChatBody(wrap({ type: 'input_image' }), 'm'), 'input_image 缺 image_url')
  assert400(() => toChatBody(wrap('纯字符串块'), 'm'), 'content 块非对象')
  assert400(() => toChatBody({ input: [{ role: 'user', content: 42 }] }, 'm'), 'content 非字符串/数组')
})

test('input_image detail 映射；assistant 历史图片块明确 400 不静默丢', () => {
  const chat = toChatBody({
    input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'low' }] }],
  }, 'm')
  const msg = (chat.messages as Array<Record<string, unknown>>)[0]!
  assert.deepEqual(msg.content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA', detail: 'low' } }])
  assert400(() => toChatBody({
    input: [{ role: 'assistant', content: [{ type: 'input_image', image_url: 'data:x' }] }, { role: 'user', content: 'hi' }],
  }, 'm'), 'assistant 图片块')
})

test('function_call_output 数组未知块/文件块/图片块 400；文本块正常拼接', () => {
  const wrap = (output: unknown): ResponsesRequest => ({
    input: [
      { role: 'user', content: 'hi' },
      { type: 'function_call_output', call_id: 'c1', output },
    ],
  })
  const chat = toChatBody(wrap([{ type: 'input_text', text: '结果' }]), 'm')
  assert.equal((chat.messages as Array<Record<string, unknown>>)[1]!.content, '结果')
  assert400(() => toChatBody(wrap([{ type: 'input_file', file_id: 'f' }]), 'm'), 'output 文件块')
  assert400(() => toChatBody(wrap([{ type: 'mystery', text: 'x' }]), 'm'), 'output 未知块')
  assert400(() => toChatBody(wrap([{ type: 'input_image', image_url: 'data:x' }]), 'm'), 'output 图片块')
  assert400(() => toChatBody(wrap(42), 'm'), 'output 非字符串/数组')
})

// ─────────────────────────── reasoning ───────────────────────────

test('reasoning effort 合法档位映射；未知档位/summary/未知字段 400', () => {
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(toChatBody({ input: 'hi', reasoning: { effort } }, 'm').reasoning_effort, effort)
  }
  toChatBody({ input: 'hi', reasoning: { effort: 'high', summary: null } }, 'm')
  toChatBody({ input: 'hi', reasoning: null }, 'm')
  assert400(() => toChatBody({ input: 'hi', reasoning: { effort: 'ultra' } }, 'm'), '未知档位')
  assert400(() => toChatBody({ input: 'hi', reasoning: { effort: 3 } }, 'm'), 'effort 非字符串')
  for (const summary of ['auto', 'detailed', 'concise']) {
    assert400(() => toChatBody({ input: 'hi', reasoning: { summary } }, 'm'), `summary=${summary} 不能保证`)
  }
  assert400(() => toChatBody({ input: 'hi', reasoning: { generate_summary: 'auto' } }, 'm'), '未知字段')
  assert400(() => toChatBody({ input: 'hi', reasoning: 'high' }, 'm'), 'reasoning 非对象')
})

// ─────────────────── 非流式 refusal/annotations/content_filter ───────────────────

test('非流式 refusal 成 refusal part；annotations 保留不恒 []', () => {
  const ann = { type: 'url_citation', url: 'https://example.com', title: '例', start_index: 0, end_index: 2 }
  const obj = toResponsesObject({ input: 'hi' }, 'm', aggregated({
    content: '正文', refusal: '不能回答', annotations: [ann],
  }), 'r')
  const content = (obj.output as Array<Record<string, unknown>>)[0]!.content as Array<Record<string, unknown>>
  assert.deepEqual(content[0], { type: 'output_text', text: '正文', annotations: [ann] })
  assert.deepEqual(content[1], { type: 'refusal', refusal: '不能回答' })

  const refusalOnly = toResponsesObject({ input: 'hi' }, 'm', aggregated({ refusal: '拒绝' }), 'r')
  const rc = (refusalOnly.output as Array<Record<string, unknown>>)[0]!.content as Array<Record<string, unknown>>
  assert.deepEqual(rc, [{ type: 'refusal', refusal: '拒绝' }], '纯 refusal 不发空 output_text')
})

test('非流式 content parts 数组形态的 refusal/annotations 也保留', () => {
  const ann = { type: 'file_citation', file_id: 'f1', index: 0 }
  const obj = toResponsesObject({ input: 'hi' }, 'm', aggregated({
    content: [
      { type: 'text', text: '答', annotations: [ann] },
      { type: 'refusal', refusal: '部分拒绝' },
    ],
  }), 'r')
  const content = (obj.output as Array<Record<string, unknown>>)[0]!.content as Array<Record<string, unknown>>
  assert.deepEqual(content[0], { type: 'output_text', text: '答', annotations: [ann] })
  assert.deepEqual(content[1], { type: 'refusal', refusal: '部分拒绝' })
})

test('非流式 content_filter → incomplete + reason content_filter；length 仍 max_output_tokens', () => {
  const cf = toResponsesObject({ input: 'hi' }, 'm', aggregated({ content: '半截' }, 'content_filter'), 'r')
  assert.equal(cf.status, 'incomplete')
  assert.deepEqual(cf.incomplete_details, { reason: 'content_filter' })
  const len = toResponsesObject({ input: 'hi' }, 'm', aggregated({ content: '半截' }, 'length'), 'r')
  assert.equal(len.status, 'incomplete')
  assert.deepEqual(len.incomplete_details, { reason: 'max_output_tokens' })
})

// ─────────────────────────── 流式 ───────────────────────────

test('流式终态单发：错误帧后 flush 不再发 completed，后续帧忽略', async () => {
  const events = await streamEvents([
    deltaFrame({ content: 'hi' }),
    frame({ error: { message: 'upstream boom' } }),
    deltaFrame({ content: 'late' }, 'stop'),
  ])
  const types = events.map((e) => e.type)
  assert.equal(types.filter((t) => t === 'response.failed').length, 1, 'failed 只发一次')
  assert.ok(!types.includes('response.completed'), 'failed 后不补 completed')
  assert.ok(!types.includes('response.incomplete'))
})

test('流式终态单发：尾帧（无结尾空行）是错误帧时只发 failed', async () => {
  const events = await streamEvents([
    deltaFrame({ content: 'hi' }),
    'data: {"error":{"message":"tail boom"}}', // 无结尾空行，flush 时才处理
  ])
  const types = events.map((e) => e.type)
  assert.equal(types.filter((t) => t === 'response.failed').length, 1)
  assert.ok(!types.includes('response.completed'), 'flush 尾帧 failed 后不再 completed')
})

test('流式 content_filter 发 response.incomplete 且 snapshot reason 对应；length 同理', async () => {
  const cf = await streamEvents([deltaFrame({ content: '半截' }, 'content_filter')])
  const cfTypes = cf.map((e) => e.type)
  assert.ok(cfTypes.includes('response.incomplete'))
  assert.ok(!cfTypes.includes('response.completed'))
  const cfFinal = cf[cf.length - 1]!.response as Record<string, unknown>
  assert.equal(cfFinal.status, 'incomplete')
  assert.deepEqual(cfFinal.incomplete_details, { reason: 'content_filter' })

  const len = await streamEvents([deltaFrame({ content: '半截' }, 'length')])
  const lenFinal = len[len.length - 1]!.response as Record<string, unknown>
  assert.equal(len[len.length - 1]!.type, 'response.incomplete')
  assert.deepEqual(lenFinal.incomplete_details, { reason: 'max_output_tokens' })
})

test('流式 refusal delta 发 refusal part 与 delta/done 事件，output 同步', async () => {
  const events = await streamEvents([
    deltaFrame({ refusal: '不能' }),
    deltaFrame({ refusal: '回答' }, 'stop'),
  ])
  const types = events.map((e) => e.type)
  assert.equal(types.filter((t) => t === 'response.refusal.delta').length, 2)
  assert.ok(types.includes('response.refusal.done'))
  const done = events.find((e) => e.type === 'response.refusal.done')!
  assert.equal(done.refusal, '不能回答')
  assert.equal(done.content_index, 0, 'refusal 先到占 content_index 0')
  const final = events[events.length - 1]!.response as Record<string, unknown>
  const content = (final.output as Array<Record<string, unknown>>)[0]!.content as Array<Record<string, unknown>>
  assert.deepEqual(content, [{ type: 'refusal', refusal: '不能回答' }])
})

test('流式 annotations 保留：annotation.added 事件 + part done + snapshot', async () => {
  const ann = { type: 'url_citation', url: 'https://example.com', title: '例', start_index: 0, end_index: 2 }
  const events = await streamEvents([
    deltaFrame({ content: '正文', annotations: [ann] }),
    deltaFrame({ annotations: [ann] }, 'stop'), // 上游重发累积列表应去重
  ])
  const added = events.filter((e) => e.type === 'response.output_text.annotation.added')
  assert.equal(added.length, 1, '重复 annotations 去重')
  assert.deepEqual(added[0]!.annotation, ann)
  const partDone = events.find(
    (e) => e.type === 'response.content_part.done'
      && (e.part as Record<string, unknown>).type === 'output_text',
  )!
  assert.deepEqual((partDone.part as Record<string, unknown>).annotations, [ann])
  const final = events[events.length - 1]!.response as Record<string, unknown>
  const content = (final.output as Array<Record<string, unknown>>)[0]!.content as Array<Record<string, unknown>>
  assert.deepEqual(content[0]!.annotations, [ann])
})

test('流式 snapshot 回显 text.format/parallel/truncation/tool_choice', async () => {
  const request: ResponsesRequest = {
    input: 'hi',
    text: { format: { type: 'json_object' } },
    parallel_tool_calls: false,
    truncation: 'disabled',
    tool_choice: { type: 'function', name: 'f' },
  }
  const events = await streamEvents([deltaFrame({ content: 'a' }, 'stop')], request)
  for (const e of events) {
    const resp = e.response as Record<string, unknown> | undefined
    if (resp === undefined) continue
    assert.deepEqual(resp.text, { format: { type: 'json_object' } })
    assert.equal(resp.parallel_tool_calls, false)
    assert.equal(resp.truncation, 'disabled')
    assert.deepEqual(resp.tool_choice, { type: 'function', name: 'f' })
  }
})
