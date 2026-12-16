/**
 * PR7 前端修复行为测试。
 *
 * 前端资源是字符串模块，这里用源码提取 + 最小 DOM 桩验证纯逻辑，
 * 并对静态缓存、二维码代理等服务端行为做真实调用（fetch 全部 mock）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

import {
  chatAsset,
  panelAsset,
  securityHeaders,
  staticAssetResponse,
} from '../src/panel/index.ts'
import { fetchLoomyWechatQrDataUrl } from '../src/providers/loomy.ts'

const chatApp = readFileSync('src/panel/assets/chat-app.js.txt', 'utf8')
const panelApp = readFileSync('src/panel/assets/app.js.txt', 'utf8')

function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `找不到函数 ${name}`)
  const brace = source.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`函数 ${name} 未闭合`)
}

function evalFunction<T>(source: string, name: string, prefix = ''): T {
  return new Function(`${prefix}\n${extractFunction(source, name)}\nreturn ${name}`)() as T
}

test('PR7 静态资源：HTML 校验、哈希资源长缓存、ETag 304', async () => {
  const html = panelAsset('/panel/')
  assert.ok(html)
  assert.equal(html.cacheControl, 'private, no-cache, must-revalidate')
  const match = /src="(\/panel\/app\.[0-9a-f]+-[0-9a-z]+\.js)"/.exec(html.body)
  assert.ok(match, 'HTML 应引用内容哈希 JS')
  const hashed = panelAsset(match[1]!)
  assert.ok(hashed)
  assert.equal(hashed.cacheControl, 'private, max-age=31536000, immutable')
  assert.ok(panelAsset('/panel/app.js'), '无哈希旧路径仍兼容')

  const request = new Request('https://example.test' + match[1], {
    headers: { 'if-none-match': hashed.etag },
  })
  const response = staticAssetResponse(request, hashed, securityHeaders())
  assert.equal(response.status, 304)
  assert.equal(await response.text(), '')
  assert.equal(response.headers.get('cache-control'), hashed.cacheControl)

  const chatHtml = chatAsset('/chat/')
  assert.ok(chatHtml?.body.includes('boot-loading'))
  assert.ok(/\/chat\/app\.[0-9a-f]+-[0-9a-z]+\.js/.test(chatHtml?.body ?? ''))
})

test('PR7 loomy 二维码服务端代理为 data URL，并拒绝非图片/超限', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { 'content-type': 'image/png', 'content-length': '4' },
    })
    const dataUrl = await fetchLoomyWechatQrDataUrl('uuid-test', new AbortController().signal)
    assert.ok(dataUrl.startsWith('data:image/png;base64,'))

    globalThis.fetch = async () => new Response('<html></html>', {
      headers: { 'content-type': 'text/html' },
    })
    await assert.rejects(
      fetchLoomyWechatQrDataUrl('uuid-test', new AbortController().signal),
      /类型异常/,
    )

    globalThis.fetch = async () => new Response(new Uint8Array(256 * 1024 + 1), {
      headers: { 'content-type': 'image/png' },
    })
    await assert.rejects(
      fetchLoomyWechatQrDataUrl('uuid-test', new AbortController().signal),
      /体积异常/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.ok(!panelApp.includes('body.qrImageUrl'), '面板不得再直连微信二维码外链')
  assert.ok(panelApp.includes('safeImageDataUrl(body.qrImageDataUrl)'))
})

test('PR7 前端 SSE：CRLF、多行 data、尾帧与跨 chunk', () => {
  const extract = evalFunction<(buffer: string, flush?: boolean) => {
    payloads: string[]
    rest: string
  }>(chatApp, 'extractSsePayloads')

  assert.deepEqual(
    extract('data: {"a":1}\r\n\r\ndata: line1\ndata: line2\n\n').payloads,
    ['{"a":1}', 'line1\nline2'],
  )
  assert.deepEqual(extract('data: tail', true).payloads, ['tail'])
  const first = extract('data: {"x":1}\r')
  assert.deepEqual(first.payloads, [])
  assert.deepEqual(extract(first.rest + '\n\r\n').payloads, ['{"x":1}'])
})

test('PR7 聊天串话：appendMessageIfCurrent 只写所属会话', () => {
  const state = { currentId: 'conv-b', messages: [] as Array<Record<string, unknown>> }
  const append = new Function(
    'state',
    'resolveConversationId',
    `${extractFunction(chatApp, 'appendMessageIfCurrent')}\nreturn appendMessageIfCurrent`,
  )(state, (id: string) => id) as (id: string, message: Record<string, unknown>) => boolean

  assert.equal(append('conv-a', { role: 'assistant', content: '旧会话' }), false)
  assert.equal(state.messages.length, 0)
  assert.equal(append('conv-b', { role: 'assistant', content: '当前会话' }), true)
  assert.equal(state.messages[0]?.conversationId, 'conv-b')
  assert.ok(chatApp.includes('appendMessageIfCurrent(conversationId, roundMessage)'))
  assert.ok(chatApp.includes('maybeAutoTitle(assistantMessage.conversationId, options.firstUserContent)'))
  assert.ok(chatApp.includes('const attachments = state.attachments.slice()'))
})

test('PR7 保存契约与 404 重建重试接线', () => {
  assert.ok(chatApp.includes('async function saveMessageWithRecreate'))
  assert.ok(chatApp.includes('recreateConversationAfter404(oldId, snapshot)'))
  assert.ok((chatApp.match(/saveMessageWithRecreate\(/g) ?? []).length >= 5)
  assert.ok(chatApp.includes("message: undefined"))
  assert.ok(!chatApp.includes('saved.errorMessage'))
})

test('PR7 上下文预算：截断旧消息且不拆工具组', () => {
  const build = evalFunction<(messages: unknown[]) => {
    messages: Array<Record<string, unknown>>
    omitted: number
  }>(
    chatApp,
    'buildContextWithBudget',
    'const MAX_CONTEXT_CHARS = 220\n'
      + extractFunction(chatApp, 'contextEntryChars'),
  )
  const result = build([
    { role: 'user', content: '旧'.repeat(100), status: 'done' },
    {
      role: 'assistant', content: '', status: 'done',
      toolCalls: [{ id: 't1', name: 'calc', arguments: '{}' }],
      toolResults: [{ id: 't1', content: '42' }],
    },
    { role: 'user', content: '新问题', status: 'done' },
  ])
  assert.ok(result.omitted > 0)
  assert.equal(result.messages[0]?.role, 'assistant')
  assert.equal(result.messages[1]?.role, 'tool')
  assert.equal(result.messages[2]?.content, '新问题')
})

test('PR7 面板 URL 校验与竞态令牌', () => {
  const safeHttpsUrl = evalFunction<(value: unknown) => string>(panelApp, 'safeHttpsUrl')
  assert.equal(safeHttpsUrl('https://example.com/auth'), 'https://example.com/auth')
  assert.equal(safeHttpsUrl('http://example.com/auth'), '')
  assert.equal(safeHttpsUrl('javascript:alert(1)'), '')
  assert.equal(safeHttpsUrl('https://user:pass@example.com/'), '')
  assert.equal(safeHttpsUrl('//example.com/'), '')

  const tokens = new Function(`
    const requestSeqByKey = new Map()
    ${extractFunction(panelApp, 'nextRequestToken')}
    ${extractFunction(panelApp, 'isLatestRequest')}
    return { nextRequestToken, isLatestRequest }
  `)() as {
    nextRequestToken: (key: string) => number
    isLatestRequest: (key: string, token: number) => boolean
  }
  const first = tokens.nextRequestToken('usage')
  const second = tokens.nextRequestToken('usage')
  assert.equal(tokens.isLatestRequest('usage', first), false)
  assert.equal(tokens.isLatestRequest('usage', second), true)
})

test('PR7 面板双 realm 部分失败、byHour token 与删除 realm', () => {
  assert.ok(panelApp.includes("reportRealmFailures('账号列表', failures)"))
  assert.ok(panelApp.includes("reportRealmFailures('用量统计', failures)"))
  assert.ok(panelApp.includes('cur.input += h.input ?? 0; cur.output += h.output ?? 0'))
  assert.ok(panelApp.includes("body: JSON.stringify({ uid: a.uid, realm: a.realm || 'cn', confirm: true })"))
  assert.ok(panelApp.includes('当前数字可能不完整'))
})

test('PR7 乐观更新回滚与登录轮询清理接线', () => {
  assert.ok(panelApp.includes('save(previousOrdered, previousDisabled)'))
  assert.ok(panelApp.includes('ordered.splice(0, ordered.length, ...previousOrdered)'))
  assert.ok(panelApp.includes('function stopLoginPolling()'))
  assert.ok(panelApp.includes('function startLoginPolling(callback'))
  assert.ok(panelApp.includes('if (generation !== loginPollingGeneration || inFlight) return'))
  assert.ok(panelApp.includes("if (name !== 'add') stopLoginPolling()"))
})

test('PR7 可访问性关键路径：焦点、开关、拖拽键盘与触控', () => {
  assert.ok(panelApp.includes("event.key !== 'Tab'"))
  assert.ok(panelApp.includes('modalReturnFocus'))
  assert.ok(panelApp.includes("btn.setAttribute('role', 'switch')"))
  assert.ok(panelApp.includes("btn.setAttribute('aria-checked'"))
  assert.ok(panelApp.includes("event.key === 'ArrowUp'"))
  assert.ok(chatApp.includes("sidebar.toggleAttribute('inert', !open)"))
  const panelCss = panelAsset('/panel/style.css')?.body ?? ''
  const chatCss = chatAsset('/chat/style.css')?.body ?? ''
  assert.ok(panelCss.includes('min-height: 44px'))
  assert.ok(chatCss.includes('min-height: 44px'))
  assert.ok(panelCss.includes('font-size: 16px !important'))
  assert.ok(chatCss.includes('font-size: 16px !important'))
})

test('PR7 Markdown 小问题与高亮上限真实渲染', () => {
  const nodeRequire = createRequire(import.meta.url)
  const { execFileSync } = nodeRequire('node:child_process') as typeof import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync, copyFileSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const { tmpdir } = nodeRequire('node:os') as typeof import('node:os')
  const { join } = nodeRequire('node:path') as typeof import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'flr-pr7-'))
  try {
    const assets = join(process.cwd(), 'src', 'panel', 'assets')
    copyFileSync(join(assets, 'chat-markdown.js.txt'), join(dir, 'markdown.mjs'))
    copyFileSync(join(assets, 'chat-highlight.js.txt'), join(dir, 'highlight.js'))
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}', 'utf8')
    const runner = join(dir, 'run.mjs')
    writeFileSync(runner, `
class N {
  constructor(tag) { this.tagName = tag ? tag.toUpperCase() : undefined; this.childNodes = []; this.className = ''; this._text = ''; this._attrs = {} }
  appendChild(n) { this.childNodes.push(n); return n }
  set textContent(v) { this._text = String(v); this.childNodes = [] }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join('') }
  get firstChild() { return this.childNodes[0] }
  get lastElementChild() { return [...this.childNodes].reverse().find((c) => c.tagName) ?? null }
  setAttribute(k, v) { this._attrs[k] = v }
  set href(v) { this._attrs.href = v }
  get href() { return this._attrs.href }
  set rel(v) { this._attrs.rel = v }
  get rel() { return this._attrs.rel }
  querySelector() { return null }
  querySelectorAll() { return [] }
  addEventListener() {}
  walk(fn) { fn(this); for (const c of this.childNodes) if (c.walk) c.walk(fn) }
}
globalThis.document = {
  createElement: (t) => new N(t),
  createTextNode: (t) => { const n = new N(); n._text = String(t); return n },
  createDocumentFragment: () => new N(),
}
globalThis.location = { href: 'http://x/' }
globalThis.window = { isSecureContext: false }
const { renderMarkdown } = await import('./markdown.mjs')
const { highlightCode, MAX_HIGHLIGHT_CHARS } = await import('./highlight.js')
const cases = [
  'foo_bar_baz',
  '见 https://example.com/path。',
  '\\u0001M0-0\\u0001 与 $x$',
  '$\\\\frac{1}{2}$ 与 \\u0002F0-0\\u0002',
]
const out = cases.map((text) => {
  const frag = renderMarkdown(text)
  const tags = {}
  const anchors = []
  frag.walk((n) => {
    if (!n.tagName) return
    tags[n.tagName] = (tags[n.tagName] ?? 0) + 1
    if (n.tagName === 'A') anchors.push(n.href)
  })
  return { text: frag.textContent, tags, anchors }
})
const huge = highlightCode('const x = 1\\n'.repeat(10000), 'js')
console.log('@@' + JSON.stringify({ out, hugeNodes: huge.length, max: MAX_HIGHLIGHT_CHARS }))
`, 'utf8')
    const stdout = execFileSync(process.execPath, [runner], {
      timeout: 20000, stdio: 'pipe', encoding: 'utf8',
    })
    const line = String(stdout).split('\n').find((l) => l.startsWith('@@'))
    assert.ok(line)
    const result = JSON.parse(line.slice(2)) as {
      out: Array<{ text: string; tags: Record<string, number>; anchors: string[] }>
      hugeNodes: number
      max: number
    }
    assert.equal(result.out[0]?.text, 'foo_bar_baz')
    assert.equal(result.out[0]?.tags.EM ?? 0, 0)
    assert.deepEqual(result.out[1]?.anchors, ['https://example.com/path'])
    assert.ok(result.out[1]?.text.endsWith('。'))
    assert.ok(result.out[2]?.text.includes('\u0001M0-0\u0001'))
    assert.ok(result.out[3]?.text.includes('\u0002F0-0\u0002'))
    assert.equal(result.hugeNodes, 1, '超长代码应降级为单个纯文本节点')
    assert.ok(result.max <= 30_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PR7 换/清密钥、重新生成确认与敏感附件提醒', () => {
  assert.ok(chatApp.includes('function resetIdentityState()'))
  assert.ok(/function resetIdentityState\(\) \{\s*stopStreaming\(\)[\s\S]{0,120}state\.identityGeneration \+= 1/.test(chatApp))
  assert.ok(chatApp.includes('localStorage.removeItem(MODEL_STORAGE)'))
  assert.ok(chatApp.includes('重新生成将删除本轮回答及其后的'))
  assert.ok(chatApp.includes('isSensitiveAttachmentName(file.name)'))
  assert.ok(chatApp.includes('MAX_TEXT_ATTACHMENT_TOTAL_CHARS'))
  assert.ok(panelApp.includes('function clearRevealKey()'))
})
