// JS 热点优化的等价性回归：优化前后语义/输出字节必须一致。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mayBeErrorFrame } from '../src/gateway/stream.ts'
import { estimateTextTokens, toAnthropicSse } from '../src/gateway/messages.ts'
import { toResponsesSse } from '../src/gateway/responses.ts'

/** 优化前的 mayBeErrorFrame 参考实现。 */
function mayBeErrorFrameRef(data: string): boolean {
  const head = data.length <= 512 ? data : data.slice(0, 512)
  if (/"error"|"error_code"|"statusCodeValue"|"stackTrace"|"model_error"/.test(head)) return true
  if (head.includes('"choices"')) return false
  return true
}

test('mayBeErrorFrame 与优化前实现等价（正常/错误/边界帧）', () => {
  const frames = [
    '{"choices":[{"delta":{"content":"普通"}}]}',
    '{"code":6004,"msg":"限流"}',
    '{"error":{"message":"x"}}',
    '{"error_code":14018}',
    '{"statusCodeValue":500}',
    '{"stackTrace":"at foo"}',
    '{"model_error":"bad"}',
    '{"id":"x","choices":[{"delta":{"content":"正文提到 error 和 stackTrace 字样"}}]}',
    '{"id":"x","choices":[{"delta":{"content":"say \\"error\\" now"}}]}',
    '{"id":"x","object":"chat.completion.chunk","choices":[]}',
    '{"usage":{"prompt_tokens":1}}',
    '',
    'not json',
    // choices 在 512 字符之后：头部无 choices 也无错误键 ⇒ 解析确认
    `{"pad":"${'x'.repeat(600)}","choices":[]}`,
    // 错误键在 512 字符之后：头部看不到 ⇒ 按 choices 判定
    `{"choices":[],"pad":"${'x'.repeat(600)}","error":{}}`,
    // 提示词命中但精确键不命中（error 只是正文子串）
    '{"choices":[{"delta":{"content":"terror errors"}}]}',
  ]
  for (const frame of frames) {
    assert.equal(mayBeErrorFrame(frame), mayBeErrorFrameRef(frame), frame.slice(0, 80))
  }
})

/** 优化前的 estimateTextTokens 参考实现（按码点遍历）。 */
function estimateTextTokensRef(text: string): number {
  let ascii = 0
  let nonAscii = 0
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) < 128) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(ascii / 3.5) + nonAscii
}

test('estimateTextTokens 与优化前实现等价（ASCII/CJK/emoji/代理对）', () => {
  const texts = [
    '',
    'hello world',
    '中文文本测试',
    'mixed 中文 and English 12345',
    '😀😀😀 emoji',
    'a😀b中文c',
    '\uD800 lone high surrogate',
    '\uDC00 lone low surrogate',
    '𐍈𐍈 gothic',
    '这是一段用于 token 估算的大文本，包含中文、英文 words 和数字 12345。'.repeat(50),
  ]
  for (const text of texts) {
    assert.equal(estimateTextTokens(text), estimateTextTokensRef(text), JSON.stringify(text.slice(0, 30)))
  }
})

function sseUpstream(frames: string[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(frames.map((f) => `data: ${f}\n\n`).join('') + 'data: [DONE]\n\n')
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

test('Responses delta 事件字节与模板拼装前一致（含转义）', async () => {
  const frame = JSON.stringify({
    choices: [{ delta: { content: '引号"反斜杠\\换行\n中文😀' }, finish_reason: 'stop' }],
  })
  const text = await new Response(toResponsesSse(sseUpstream([frame]), {}, 'm', 'resp_1')).text()
  const deltaLine = text.split('\n').find((line) => line.includes('response.output_text.delta') && line.startsWith('data:'))
  assert.ok(deltaLine !== undefined)
  const parsed = JSON.parse(deltaLine.slice('data: '.length)) as Record<string, unknown>
  assert.equal(parsed.delta, '引号"反斜杠\\换行\n中文😀')
  assert.deepEqual(parsed.logprobs, [])
  // 字段顺序与旧 emit 的对象展开一致
  assert.ok(deltaLine.indexOf('"type"') < deltaLine.indexOf('"sequence_number"'))
  assert.ok(deltaLine.indexOf('"sequence_number"') < deltaLine.indexOf('"item_id"'))
  assert.ok(deltaLine.indexOf('"delta"') < deltaLine.indexOf('"logprobs"'))
})

test('Messages text_delta 事件字节与模板拼装前一致（含转义）', async () => {
  const frame = JSON.stringify({
    choices: [{ delta: { content: '引号"反斜杠\\换行\n中文😀' }, finish_reason: 'stop' }],
  })
  const text = await new Response(
    toAnthropicSse(sseUpstream([frame]), 'm', 'msg_1', { pingIntervalMs: 0 }),
  ).text()
  const deltaLine = text.split('\n').find((line) => line.includes('text_delta') && line.startsWith('data:'))
  assert.ok(deltaLine !== undefined)
  const parsed = JSON.parse(deltaLine.slice('data: '.length)) as {
    delta: { type: string; text: string }
  }
  assert.equal(parsed.delta.text, '引号"反斜杠\\换行\n中文😀')
})
