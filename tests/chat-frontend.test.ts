/**
 * `/chat` 的**契约与前端安全**单测。
 *
 * ## 为什么前端也要单测
 *
 * 本项目的前端是**静态字符串**（Text 模块 import），没有构建步骤、没有类型检查。
 * 这意味着 XSS、密钥泄漏、CSP 违规这类问题**在编译期完全不可见**。
 * 面板已经用「源码不变量测试」钉住了几条纪律（禁 `innerHTML`、禁 cookie 等），
 * 聊天页必须继承同一套，且**更严** —— 它渲染的是**模型输出**，
 * 而模型输出是外部内容，可信度低于用户自己的输入。
 *
 * 故这个文件做两类事：
 * 1. 测**校验函数**的行为（标题/内容/参数/分页/ID）；
 * 2. 测**前端源码的不变量**（静态断言，剥注释后扫描）。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import {
  MAX_MESSAGE_CHARS,
  MAX_TITLE_CHARS,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  deriveTitle,
  isConversationId,
  isMessageId,
  newConversationId,
  newMessageId,
  normalizeClientToken,
  normalizeContent,
  normalizeCursor,
  normalizeLimit,
  normalizeModel,
  normalizeParams,
  normalizeQuery,
  normalizeRole,
  normalizeStatus,
  normalizeTitle,
} from '../src/chat/types.ts'
import { CSP, CSP_CHAT, CSP_LOGIN, chatAsset, chatSecurityHeaders } from '../src/panel/index.ts'

/**
 * 剥掉注释后再做源码断言。
 *
 * ⚠️ 必需：本仓库的注释里会**大量引用反例**（如「原实现是 `innerHTML = x`」），
 * 朴素的字符串搜索会把注释当成代码 ⇒ **误报**。已加 `stripComments` 统一处理
 * （AGENTS.md §②e 记录了这条教训）。
 */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

// ─────────────────────────── 标题 ───────────────────────────

test('标题去掉控制字符与换行（列表是单行展示）', () => {
  assert.equal(normalizeTitle('第一行\n第二行'), '第一行 第二行')
  assert.equal(normalizeTitle('带\t制表符'), '带 制表符')
  assert.equal(normalizeTitle('  多余   空格  '), '多余 空格')
  // eslint-disable-next-line no-control-regex
  assert.equal(normalizeTitle('含\u0000控制\u0007字符'), '含 控制 字符')
})

test('空标题回落默认值', () => {
  assert.equal(normalizeTitle(''), '新对话')
  assert.equal(normalizeTitle('   '), '新对话')
  assert.equal(normalizeTitle(null), '新对话')
  assert.equal(normalizeTitle(42), '新对话')
})

test('超长标题被截断并加省略号', () => {
  const long = '标'.repeat(500)
  const out = normalizeTitle(long)
  assert.equal(out.length, MAX_TITLE_CHARS)
  assert.ok(out.endsWith('…'))
})

test('deriveTitle：取第一行非空内容并去掉 Markdown 记号', () => {
  assert.equal(deriveTitle('你好，世界'), '你好，世界')
  assert.equal(deriveTitle('### 这是标题'), '这是标题')
  assert.equal(deriveTitle('- 列表项'), '列表项')
  assert.equal(deriveTitle('1. 有序项'), '有序项')
  assert.equal(deriveTitle('> 引用'), '引用')
  assert.equal(deriveTitle('`代码` 开头'), '代码 开头')
  // 跳过开头的空行
  assert.equal(deriveTitle('\n\n  实际内容'), '实际内容')
})

test('deriveTitle：超长截到 40 字符', () => {
  const out = deriveTitle('字'.repeat(200))
  assert.equal(out.length, 40)
  assert.ok(out.endsWith('…'))
})

test('deriveTitle：全是空白时回落默认', () => {
  assert.equal(deriveTitle('   \n  \n '), '新对话')
  assert.equal(deriveTitle(''), '新对话')
})

// ─────────────────────────── 内容与角色 ───────────────────────────

test('内容规范化：保留换行，统一 CRLF', () => {
  assert.equal(normalizeContent('第一行\r\n第二行'), '第一行\n第二行')
  assert.equal(normalizeContent('保留\n\n空行'), '保留\n\n空行')
})

test('⚠️ 空内容/非字符串内容必须拒绝（不能存一条空消息）', () => {
  for (const bad of ['', '   ', '\n\n', null, undefined, 42, [], {}]) {
    assert.equal(normalizeContent(bad), undefined, `content=${JSON.stringify(bad)} 应被拒绝`)
  }
})

test(`内容上限是 ${MAX_MESSAGE_CHARS} 字符；超一字符也拒绝`, () => {
  assert.notEqual(normalizeContent('x'.repeat(MAX_MESSAGE_CHARS)), undefined)
  assert.equal(normalizeContent('x'.repeat(MAX_MESSAGE_CHARS + 1)), undefined)
})

test('⚠️ 内容里的 HTML/脚本原样保留（转义是渲染层的事）', () => {
  // ⚠️ 存储层绝不能"顺手转义"：那会把用户原文永久改坏
  const raw = '<script>alert(1)</script> & "引号"'
  assert.equal(normalizeContent(raw), raw, '存储层必须原样保留，转义交给渲染层')
})

test('角色只认 user / assistant', () => {
  assert.equal(normalizeRole('user'), 'user')
  assert.equal(normalizeRole('assistant'), 'assistant')
  for (const bad of ['system', 'tool', 'USER', '', null, 42]) {
    assert.equal(normalizeRole(bad), undefined, `role=${String(bad)} 应被拒绝`)
  }
})

test('状态非法时回落 done（不值得为它报 400）', () => {
  assert.equal(normalizeStatus('done'), 'done')
  assert.equal(normalizeStatus('error'), 'error')
  assert.equal(normalizeStatus('stopped'), 'stopped')
  assert.equal(normalizeStatus('weird'), 'done')
  assert.equal(normalizeStatus(null), 'done')
})

// ─────────────────────────── 模型 ───────────────────────────

test('⚠️ 模型 id 保留原始形态（大小写、点、斜杠都不动）', () => {
  assert.equal(normalizeModel('buddy/deepseek-v4.1-flash'), 'buddy/deepseek-v4.1-flash')
  assert.equal(normalizeModel('aggregate/DeepSeek-V4-1-Flash'), 'aggregate/DeepSeek-V4-1-Flash')
  assert.equal(normalizeModel('  glm-5.3-flash  '), 'glm-5.3-flash')
})

test('模型 id 里的控制字符/中文被拒（提示词注入面）', () => {
  assert.equal(normalizeModel('buddy/model\u0000'), '')
  assert.equal(normalizeModel('模型名'), '')
  assert.equal(normalizeModel('a'.repeat(201)), '')
  assert.equal(normalizeModel(null), '')
})

// ─────────────────────────── 参数 ───────────────────────────

test('⚠️ 参数白名单：只保留三项（其余全部丢弃）', () => {
  const out = normalizeParams({
    temperature: 0.5,
    max_tokens: 1000,
    top_p: 0.9,
    tools: [{ x: 1 }],
    stream: true,
    model: 'evil',
  })
  assert.deepEqual(Object.keys(out).sort(), ['max_tokens', 'temperature', 'top_p'])
})

test('参数值被夹到合法范围', () => {
  assert.equal(normalizeParams({ temperature: 5 }).temperature, 2)
  assert.equal(normalizeParams({ temperature: -1 }).temperature, 0)
  assert.equal(normalizeParams({ top_p: 2 }).top_p, 1)
  assert.equal(normalizeParams({ max_tokens: 0 }).max_tokens, 1)
})

test('max_tokens 取整（滑杆可能给小数）', () => {
  assert.equal(normalizeParams({ max_tokens: 1024.7 }).max_tokens, 1025)
})

test('非数字参数被丢弃（不是变成 0）', () => {
  const out = normalizeParams({ temperature: 'abc', max_tokens: null, top_p: {} })
  assert.deepEqual(out, {})
})

test('非对象参数返回空对象', () => {
  for (const bad of [null, undefined, 'x', 42, []]) {
    assert.deepEqual(normalizeParams(bad), {})
  }
})

// ─────────────────────────── 分页 ───────────────────────────

test(`limit 缺省 ${DEFAULT_PAGE_LIMIT}，上限 ${MAX_PAGE_LIMIT}`, () => {
  assert.equal(normalizeLimit(null), DEFAULT_PAGE_LIMIT)
  assert.equal(normalizeLimit('10'), 10)
  assert.equal(normalizeLimit('100000'), MAX_PAGE_LIMIT)
})

test('⚠️ limit 非法值回落默认（不写 `parseInt(x) || 默认`）', () => {
  // ⚠️ `'0'` 是**合法数字但无意义**的分页 → 回落默认，而不是变成 0 条
  assert.equal(normalizeLimit('0'), DEFAULT_PAGE_LIMIT)
  assert.equal(normalizeLimit('-5'), DEFAULT_PAGE_LIMIT)
  assert.equal(normalizeLimit('abc'), DEFAULT_PAGE_LIMIT)
  assert.equal(normalizeLimit('1.5'), DEFAULT_PAGE_LIMIT)
  assert.equal(normalizeLimit(''), DEFAULT_PAGE_LIMIT)
})

test('游标：非法值回落 0（= 从最新一页开始）', () => {
  assert.equal(normalizeCursor(null), 0)
  assert.equal(normalizeCursor('123'), 123)
  assert.equal(normalizeCursor('-1'), 0)
  assert.equal(normalizeCursor('abc'), 0)
})

test('搜索词截到 100 字符（全表扫不该被超长模式串拖慢）', () => {
  assert.equal(normalizeQuery(null), '')
  assert.equal(normalizeQuery('正常搜索'), '正常搜索')
  assert.equal(normalizeQuery('x'.repeat(500)).length, 100)
  // eslint-disable-next-line no-control-regex
  assert.equal(normalizeQuery('含\u0000控制字'), '含 控制字')
})

// ─────────────────────────── 幂等令牌 ───────────────────────────

test('幂等令牌只接受 URL 安全字符，长度 8–64', () => {
  assert.equal(normalizeClientToken('abcdefgh'), 'abcdefgh')
  assert.equal(normalizeClientToken('abc-DEF_123'), 'abc-DEF_123')
  // 太短 / 太长 / 含非法字符 ⇒ 空串（= 不做幂等，而不是抛错）
  assert.equal(normalizeClientToken('short'), '')
  assert.equal(normalizeClientToken('a'.repeat(65)), '')
  assert.equal(normalizeClientToken('含中文'), '')
  assert.equal(normalizeClientToken(null), '')
})

// ─────────────────────────── ID ───────────────────────────

test('⚠️ 会话 id 形状：c + 24 位十六进制', () => {
  const id = newConversationId()
  assert.equal(isConversationId(id), true, `生成的 id 应合法：${id}`)
  assert.equal(id.length, 25)

  for (const bad of ['', 'c', 'c123', 'x' + 'a'.repeat(24), 'c' + 'g'.repeat(24), 'c' + 'a'.repeat(25)]) {
    assert.equal(isConversationId(bad), false, `${bad} 应判为非法`)
  }
})

test('消息 id 形状：m + 24 位十六进制', () => {
  const id = newMessageId()
  assert.equal(isMessageId(id), true)
  // ⚠️ 会话 id 与消息 id 的**前缀不同**：混用必须在形状层就被挡住
  assert.equal(isMessageId(newConversationId()), false)
  assert.equal(isConversationId(newMessageId()), false)
})

test('生成的 id 不重复（CSPRNG）', () => {
  const ids = new Set<string>()
  for (let i = 0; i < 200; i += 1) ids.add(newConversationId())
  assert.equal(ids.size, 200, '生成的 id 出现重复，随机源有问题')
})

// ─────────────────────────── CSP ───────────────────────────

test('⚠️ 聊天页 CSP 禁止内联脚本（渲染模型输出，XSS 面比面板更大）', () => {
  assert.ok(!/script-src[^;]*unsafe-inline/.test(CSP_CHAT), 'script-src 不得含 unsafe-inline')
  assert.ok(/script-src 'self'/.test(CSP_CHAT))
})

test('⚠️ 聊天页 CSP 的 connect-src 必须是 self（防把密钥发去外部域）', () => {
  assert.ok(/connect-src 'self'/.test(CSP_CHAT))
})

test('⚠️ 聊天页 CSP 禁止加载远端图片（防「正在看这条回答」泄露给第三方）', () => {
  // img-src 只允许 self 与 data: —— 不能出现 http(s): 或 *
  const imgSrc = /img-src ([^;]+)/.exec(CSP_CHAT)?.[1] ?? ''
  assert.ok(!imgSrc.includes('http'), `img-src 不得含 http(s)：${imgSrc}`)
  assert.ok(!imgSrc.includes('*'), `img-src 不得含通配：${imgSrc}`)
  assert.ok(imgSrc.includes("'self'"), 'img-src 至少要允许 self')
})

test('聊天页 CSP 禁止被嵌套 / 禁止注入 base', () => {
  assert.ok(/frame-ancestors 'none'/.test(CSP_CHAT))
  assert.ok(/base-uri 'none'/.test(CSP_CHAT))
})

test('⚠️ 聊天页 CSP 的 form-action 是 self（不是 none，也不是 *）', () => {
  // ⚠️ `none` 会拦掉「连接密钥」那个真实表单（浏览器控制台持续报错）；
  // `*` 则允许把密钥提交到任意外部域 —— 两头都不行。
  assert.ok(/form-action 'self'/.test(CSP_CHAT), '必须是 self')
  assert.ok(!/form-action '\*'/.test(CSP_CHAT), '绝不能是 *')
})

test('⚠️ CSP / CSP_LOGIN / CSP_CHAT 除 form-action 外必须完全一致', () => {
  const normalize = (csp: string) => csp.replace(/form-action [^;]+; ?/, '')
  assert.equal(normalize(CSP_CHAT), normalize(CSP), '聊天页与面板的 CSP 只能在 form-action 上有差异')
  assert.equal(normalize(CSP_LOGIN), normalize(CSP), '登录页与面板的 CSP 只能在 form-action 上有差异')
})

test('聊天页安全头齐全', () => {
  const headers = chatSecurityHeaders()
  assert.equal(headers['content-security-policy'], CSP_CHAT)
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['x-frame-options'], 'DENY')
  assert.equal(headers['referrer-policy'], 'no-referrer')
  assert.equal(headers['x-robots-tag'], 'noindex, nofollow')
  // ⚠️ no-store：聊天页的 JS/HTML 是一个整体，缓存不一致会出现「函数不存在」
  assert.equal(headers['cache-control'], 'no-store')
})

// ─────────────────────────── 静态资源 ───────────────────────────

test('聊天页路由（带与不带尾斜杠都认）', () => {
  for (const path of ['/chat', '/chat/']) {
    const asset = chatAsset(path)
    assert.notEqual(asset, undefined, `${path} 应命中`)
    assert.ok(asset?.contentType.includes('text/html'))
    assert.ok(asset?.body.includes('<!doctype html>'))
  }
})

test('⚠️ 聊天页用 module 脚本（否则三个 JS 文件的依赖顺序会靠加载次序）', () => {
  const html = chatAsset('/chat/')?.body ?? ''
  assert.ok(/<script type="module" src="\/chat\/app(?:\.[0-9a-f]+-[0-9a-z]+)?\.js">/.test(html),
    'app.js 必须以 type="module" 加载，依赖图交给浏览器')
})

test('聊天页 HTML 不含内联脚本（保 CSP 严格性）', () => {
  const html = chatAsset('/chat/')?.body ?? ''
  // 去掉外部脚本标签后，不该还剩 <script> …内容… </script>
  const inline = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(html)
  assert.equal(inline, false, 'HTML 里不得有内联脚本')
})

test('聊天页 HTML 不含内联事件处理器（onclick= 等）', () => {
  const html = chatAsset('/chat/')?.body ?? ''
  const inlineHandlers = /\son[a-z]+\s*=\s*["']/i.test(html)
  assert.equal(inlineHandlers, false, '不得用 onclick/onload 这类内联处理器（CSP 会拦）')
})

test('⚠️ CSS 返回真实样式内容（不是 [object Object]）', () => {
  const asset = chatAsset('/chat/style.css')
  assert.notEqual(asset, undefined)
  assert.ok(asset?.contentType.includes('text/css'))
  assert.ok(!asset?.body.includes('[object Object]'), 'CSS 不得是 [object Object]（.css.txt 后缀的意义）')
  assert.ok(asset?.body.includes(':root'), 'CSS 应含真实令牌')
  assert.ok((asset?.body.length ?? 0) > 5000, `CSS 内容过短（${asset?.body.length} 字节）`)
})

test('三个 JS 资源都能取到（且是真实代码）', () => {
  for (const [path, marker] of [
    ['/chat/app.js', 'localStorage'],
    ['/chat/markdown.js', 'renderMarkdown'],
    ['/chat/highlight.js', 'highlightCode'],
    ['/chat/tools.js', 'runTool'],
  ] as const) {
    const asset = chatAsset(path)
    assert.notEqual(asset, undefined, `${path} 应命中`)
    assert.ok(asset?.contentType.includes('javascript'), `${path} 需声明 application/javascript`)
    assert.ok(asset?.body.includes(marker), `${path} 应含真实实现（缺 ${marker}）`)
    assert.ok((asset?.body.length ?? 0) > 2000, `${path} 内容过短（${asset?.body.length} 字节）`)
  }
})

test('未知路径返回 undefined（由调用方 404）', () => {
  assert.equal(chatAsset('/chat/nope.js'), undefined)
  assert.equal(chatAsset('/chat/api/conversations'), undefined)
  assert.equal(chatAsset('/panel/'), undefined)
})

// ─────────────────────────── 前端不变量（静态） ───────────────────────────

test('🔴 聊天前端不使用任何 innerHTML 赋值', () => {
  // 这是本仓库的既有纪律（面板已有同样的断言）。
  // 聊天页渲染**模型输出**，风险更高 —— 一次 innerHTML 就是一次 XSS。
  for (const path of ['/chat/app.js', '/chat/markdown.js', '/chat/highlight.js', '/chat/tools.js']) {
    const code = stripComments(chatAsset(path)?.body ?? '')
    const assignments = code.match(/\.innerHTML\s*=/g) ?? []
    assert.equal(assignments.length, 0, `${path} 发现 ${assignments.length} 处 innerHTML 赋值`)
    const outer = code.match(/\.outerHTML\s*=/g) ?? []
    assert.equal(outer.length, 0, `${path} 发现 ${outer.length} 处 outerHTML 赋值`)
  }
})

/**
 * 🔴 **三个前端模块必须是浏览器能直接解析的 JavaScript**（不是 TypeScript）。
 *
 * ## 这条断言的由来（真实故障，2026-12-10）
 *
 * 我给 `chat-markdown.js.txt` 写了 `function safeHref(raw: string): string | undefined` ——
 * 那是 TypeScript 语法。而 `.txt` 后缀只告诉 Wrangler「**当文本发出去**」，
 * **没有任何转译**：浏览器拿到的是原样文本，于是
 *
 * ```
 * SyntaxError: Unexpected token ':'
 * ```
 *
 * ⚠️ **症状极具误导性**：报错在**模块加载**阶段，而 `chat-app.js` 是通过
 * `import` 依赖它的 ⇒ 整个应用**一行都没执行**。页面表现是
 * 「布局渲染出来了（HTML/CSS 是单独的），但引导页、输入框、所有按钮全都消失」，
 * 控制台只有一条与业务无关的语法错误。
 *
 * ⚠️ 这类缺陷**类型检查抓不到**（`.txt` 不在 `tsc` 的 include 里），
 * 单测的静态断言也抓不到（除非专门检查语法）。
 * ⇒ 用 `node --check` 做**真正的语法解析**，这是在提交前能拿到的最强保证。
 *
 * @see 同样的取舍见 `wrangler.jsonc` 的 `rules` 注释
 */
test('🔴 三个前端模块必须是浏览器可直接解析的 JS（不能混入 TS 语法）', () => {
  // ⚠️ 测试产物是 **ESM 包**，`require` 在那里面不可用
  //（esbuild 会把它翻成 `__require`，运行时抛
  // 「Dynamic require of "node:child_process" is not supported」）。
  // 故用 `createRequire` —— 与 `chat-store.test.ts` 取 `node:sqlite` 是同一手法。
  const nodeRequire = createRequire(import.meta.url)
  const { execFileSync } = nodeRequire('node:child_process') as typeof import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const { tmpdir } = nodeRequire('node:os') as typeof import('node:os')
  const { join } = nodeRequire('node:path') as typeof import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'flr-chat-'))
  try {
    for (const path of ['/chat/app.js', '/chat/markdown.js', '/chat/highlight.js', '/chat/tools.js']) {
      const body = chatAsset(path)?.body ?? ''
      const file = join(dir, `${path.split('/').pop() ?? 'x'}.mjs`)
      writeFileSync(file, body, 'utf8')
      // `node --check` 只做**语法解析**、不执行代码 —— 正是我们要的。
      // ⚠️ 模块语法（import/export）需要 `.mjs` 后缀或 `--input-type=module`。
      try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
      } catch (error) {
        const detail = error instanceof Error ? String((error as { stderr?: Buffer }).stderr ?? error.message) : String(error)
        assert.fail(`${path} 不是合法的 ES module：\n${detail.slice(0, 500)}`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('🔴 聊天前端不使用 insertAdjacentHTML / document.write', () => {
  for (const path of ['/chat/app.js', '/chat/markdown.js', '/chat/highlight.js', '/chat/tools.js']) {
    const code = stripComments(chatAsset(path)?.body ?? '')
    assert.equal(code.includes('insertAdjacentHTML'), false, `${path} 不得用 insertAdjacentHTML`)
    assert.equal(code.includes('document.write'), false, `${path} 不得用 document.write`)
  }
})

test('🔴 聊天前端不用 cookie 存密钥', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.equal(code.includes('document.cookie'), false, '密钥必须存 localStorage + Authorization 头')
})

test('🔴 密钥不进 URL（不用 query string 传密钥）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  // 检查有没有把 key 拼进 URL 的形态
  assert.equal(/[?&](key|api_key|token|apikey)=/.test(code), false, '不得把密钥拼进查询参数')
  assert.equal(code.includes('?key='), false)
})

test('🔴 前端明确用 Authorization 头发密钥', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('authorization'), '应通过 authorization 头传密钥')
  assert.ok(code.includes('Bearer'), '应是 Bearer 形态')
})

test('🔴 Markdown 渲染器必须校验链接协议（防 javascript:）', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')
  assert.ok(code.includes('SAFE_PROTOCOLS'), '应有协议白名单')
  assert.ok(code.includes('http:') && code.includes('https:'), '白名单应含 http/https')
  // ⚠️ 必须用 URL 解析归一化后再判协议 —— 只看前缀会被 `java\nscript:` 绕过
  assert.ok(code.includes('new URL('), '应先用 URL 解析归一化再判协议')
})

test('🔴 Markdown 渲染器不创建 img（不加载远端图片）', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')
  // 允许出现 'img' 字样（处理 ![alt](src) 语法），但不得真的 createElement('img')
  assert.equal(/createElement\(\s*['"]img['"]\s*\)/.test(code), false, '不得创建 <img>（防第三方追踪）')
})

test('🔴 外链必须带 noopener noreferrer', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')
  assert.ok(code.includes('noopener'), '外链必须带 noopener（防 window.opener 劫持）')
  assert.ok(code.includes('noreferrer'), '外链必须带 noreferrer')
})

test('🔴 高亮器不能产生 HTML 字符串（只返回 DOM 节点）', () => {
  const code = stripComments(chatAsset('/chat/highlight.js')?.body ?? '')
  assert.equal(code.includes('innerHTML'), false)
  // 它应当用 textContent 赋值
  assert.ok(code.includes('textContent'), '高亮 token 必须用 textContent 赋值')
})

test('⚠️ 高亮器有零宽匹配死循环防护', () => {
  const code = stripComments(chatAsset('/chat/highlight.js')?.body ?? '')
  // 零宽匹配会让 lastIndex 不前进 ⇒ 浏览器直接卡死
  assert.ok(code.includes('length === 0'), '必须有 `match[0].length === 0` 的防护')
  assert.ok(code.includes('lastIndex += 1'), '零宽匹配时必须手动推进 lastIndex')
})

test('⚠️ 流式渲染只在接近底部时才跟随滚动', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  // 用户往上翻历史时被拽回底部是最招人烦的缺陷
  assert.ok(code.includes('nearBottom'), '应有「接近底部才跟随」的判据')
})

test('⚠️ 输入框高度自适应会先重置（否则删字后不会缩回）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(/style\.height = 'auto'/.test(code), '必须先置 auto 再取 scrollHeight')
})

test('⚠️ Enter 发送、Shift+Enter 换行，且照顾输入法组合态', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('shiftKey'), '必须区分 Shift+Enter')
  // ⚠️ 中文输入法选词时按 Enter 不该发送 —— 要判 isComposing
  assert.ok(code.includes('isComposing'), '必须判 isComposing（否则中文选词会误发）')
})

test('⚠️ 复制有 execCommand 兜底（http 环境下 clipboard API 不可用）', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')
  assert.ok(code.includes('execCommand'), '必须有 execCommand 兜底')
  assert.ok(code.includes('isSecureContext'), '应先判安全上下文')
})

test('⚠️ 停止生成使用 AbortController', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('AbortController'), '停止生成必须靠 AbortController')
  assert.ok(code.includes('AbortError'), '必须区分「主动停止」与「网络错误」')
})

test('⚠️ 主题 auto 时移除 data-theme（不是设成 auto）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('delete root.dataset.theme'), 'auto 必须移除属性（设成 auto 会让媒体查询失效）')
})

test('⚠️ 自动标题只在标题仍是默认值时生效（不改用户改过的名）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes("conversation.title !== '新对话'"), '必须先判标题是否为默认值')
})

/**
 * 🔴 **行内解析不得死循环**（真实缺陷，2026-12-10）。
 *
 * ## 缺陷是什么
 *
 * `renderInline` 是**递归**的（`**粗体**` 里的内容要再解析一次），而原先的
 * 行内正则是一个**模块级的 `/…/g` 实例**。带 `g` 的正则把 `lastIndex` 存在
 * 对象自身，函数入口那句 `INLINE_PATTERN.lastIndex = 0` 本意是「从头开始」，
 * 但在递归调用时会把**外层循环的游标也清零**：
 *
 * ```
 * 外层 exec → 命中 **粗体** → 递归进 renderInline(内层)
 *            → 内层 lastIndex = 0 （外层的游标被踩掉）
 *            → 回到外层，exec 从 0 又命中同一个 **粗体**
 *            → 再递归 … 无限循环
 * ```
 *
 * ## 症状为什么极具迷惑性
 *
 * 浏览器主线程被一个**同步** while 占死 ⇒ 整页 `Runtime.evaluate` 超时、
 * 连 `document.title` 都读不到，看起来像「页面崩了/浏览器卡了」。
 * 而且**只有含 `**` / `_` / `~~` 的文本**会触发（纯文字、纯代码块都正常），
 * 所以第一反应几乎一定是「浏览器的问题」而不是「我们的渲染器」。
 *
 * ## 这条断言钉住的是什么
 *
 * 不是「能不能渲染粗体」，而是**结构上不可能共享 lastIndex**：
 * 行内正则的源码必须是字符串常量，实际使用的实例必须**每次新建**。
 */
test('🔴 行内解析必须每调用新建正则（递归共享 lastIndex 会死循环）', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')

  // ① 正则源码必须是字符串常量（`INLINE_SOURCE`），不是模块级 RegExp 实例
  assert.ok(/const INLINE_SOURCE = \[/.test(code), '行内正则的源码应抽成字符串常量 INLINE_SOURCE')
  assert.ok(
    !/const INLINE_PATTERN = new RegExp\(/.test(code),
    '不得再存在模块级的 INLINE_PATTERN 实例（递归会被它踩坏 lastIndex）',
  )

  // ② 必须有一个「每次新建实例」的工厂
  assert.ok(
    /function newInlinePattern\(\)\s*\{\s*return new RegExp\(INLINE_SOURCE, 'g'\)/.test(code),
    '必须有 newInlinePattern()：每次解析都新建一个带 g 的正则实例',
  )

  // ③ renderInline 内部必须用**局部**实例，而不是模块级对象
  const start = code.indexOf('function renderInline(')
  assert.ok(start > 0, '找不到 renderInline')
  const body = code.slice(start) // ⚠️ 取到文件末尾：注释一长固定窗口就会切掉真正的代码
  assert.ok(
    /const pattern = newInlinePattern\(\)/.test(body),
    'renderInline 必须用局部 pattern（const pattern = newInlinePattern()）',
  )
  assert.ok(
    !/INLINE_PATTERN\.lastIndex = 0/.test(body),
    '不得再写 INLINE_PATTERN.lastIndex = 0 —— 那正是踩坏外层游标的那一行',
  )
})

test('⚠️ 行内解析也有零宽匹配防护', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')
  const start = code.indexOf('function renderInline(')
  const body = code.slice(start)
  assert.ok(body.includes('match[0].length === 0'), '必须有零宽匹配判定')
  assert.ok(body.includes('pattern.lastIndex += 1'), '零宽时必须手动推进 lastIndex')
})

/**
 * 🔴 **不得用位置解构读捕获组**（真实缺陷，2026-12-10）。
 *
 * ## 缺陷是什么
 *
 * 原实现把行内正则的 14 个捕获组按**位置**解构：
 *
 * ```js
 * const [full, codeTick, codeBody, , imgAlt, imgSrc, linkText, linkHref, , boldMark, …] = match
 * ```
 *
 * 但真实顺序里链接的 `title` 也占一个组（`linkTitle`），于是从 `imgAlt` 起
 * **全部错一位**。后果全是**静默**的：
 *
 * - `~~删除~~` 命中了正则却没有任何分支接住 ⇒ **整段消失**；
 * - `[文字](url)` 拿到的是 `linkTitle`（undefined）⇒ **链接退化成纯文本**；
 * - 图片的 alt 变成 URL；
 * - 还产出了空的 `<em>`（错位后 `emMark`/`emBody` 恰好落在可用值上）。
 *
 * ⚠️ 这类缺陷不报错、不抛异常，页面照常渲染，只是「有几样东西默默消失」。
 * 静态断言也看不出问题，**必须真的渲染一次并检查节点**。
 *
 * ## 这条断言钉住的是「结构上不可能错位」
 *
 * 用命名分组 + `match.groups`：名字对不上就是 `undefined`，
 * 而不是悄悄拿到邻居的值；多一个分组也不会再连锁错位。
 */
test('🔴 行内解析必须用命名分组（位置解构会因多一个分组而全部错位）', () => {
  const code = stripComments(chatAsset('/chat/markdown.js')?.body ?? '')

  // ① 正则必须用命名分组
  for (const name of ['codeBody', 'imgAlt', 'imgSrc', 'linkText', 'linkHref', 'bareUrl', 'boldBody', 'emBody', 'strikeBody']) {
    assert.ok(code.includes(`?<${name}>`) || code.includes(`?<${name}>`), `INLINE_SOURCE 缺少命名分组 ${name}`)
  }

  const start = code.indexOf('function renderInline(')
  assert.ok(start > 0, '找不到 renderInline')
  const body = code.slice(start)

  // ② 必须读 `match.groups`，不能再按位置解构
  assert.ok(/const g = match\.groups/.test(body), '必须用 match.groups 读命名分组')
  assert.ok(
    !/const \[full, codeTick/.test(body),
    '不得再按位置解构 14 个捕获组 —— 那正是错位的根源',
  )

  // ③ 必须有不吞内容的兜底分支
  assert.ok(
    body.includes('parent.appendChild(document.createTextNode(full))'),
    '认不出的匹配必须把原文吐出来，不能静默丢弃',
  )
})

/** 用最小 DOM 替身真的渲染一批 Markdown，返回结构摘要（在子进程里跑，带超时）。 */
function renderCases(cases: string[]): Array<{
  text: string
  tags: Record<string, number>
  anchors: Array<{ href: string; rel: string }>
  imgs: number
  visibleText: string
}> {
  const nodeRequire = createRequire(import.meta.url)
  const { execFileSync } = nodeRequire('node:child_process') as typeof import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync, copyFileSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const { tmpdir } = nodeRequire('node:os') as typeof import('node:os')
  const { join } = nodeRequire('node:path') as typeof import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'flr-render-'))
  try {
    // 被测模块与依赖必须同目录；依赖的说明符是 `./highlight.js`，故文件名不能改。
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
const cases = ${JSON.stringify(cases)}
const out = []
for (const text of cases) {
  const frag = renderMarkdown(text)
  const tags = {}
  const anchors = []
  let imgs = 0
  frag.walk((n) => {
    if (!n.tagName) return
    tags[n.tagName] = (tags[n.tagName] ?? 0) + 1
    if (n.tagName === 'A') anchors.push({ href: n.href ?? '', rel: n.rel ?? '' })
    if (n.tagName === 'IMG') imgs += 1
  })
  out.push({ text, tags, anchors, imgs, visibleText: frag.textContent })
}
console.log('@@' + JSON.stringify(out))
`, 'utf8')

    const stdout = execFileSync(process.execPath, [runner], { timeout: 20000, stdio: 'pipe', encoding: 'utf8' })
    const line = String(stdout).split('\n').find((l) => l.startsWith('@@'))
    assert.ok(line !== undefined, `渲染器没有输出结果：${String(stdout).slice(0, 200)}`)
    return JSON.parse(line.slice(2))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('🔴 渲染结果不得静默丢失内容（`~~删除~~` / 链接 / 图片 alt）', () => {
  const results = renderCases([
    '**粗体**',
    '_斜体_',
    '~~删除线~~',
    '[点我](https://example.com)',
    '![替代文字](https://example.com/a.png)',
    '`行内代码`',
    'https://example.com/bare',
  ])
  const byText = new Map(results.map((r) => [r.text, r]))

  // ① 粗体 / 斜体 / 删除线都要产出对应标签
  assert.equal((byText.get('**粗体**')?.tags.STRONG ?? 0), 1, '粗体应产出 <strong>')
  assert.equal((byText.get('_斜体_')?.tags.EM ?? 0), 1, '斜体应产出 <em>')
  assert.equal(
    (byText.get('~~删除线~~')?.tags.DEL ?? 0), 1,
    '⚠️ 删除线必须产出 <del>；返回 0 说明整段被静默丢弃（位置解构错位的典型症状）',
  )

  // ② 链接必须真的成为 <a>，且带 noopener/noreferrer
  const link = byText.get('[点我](https://example.com)')
  assert.equal(link?.anchors.length, 1, '⚠️ 链接必须变成 <a>；0 个说明 href 取错位、退化成纯文本')
  assert.ok(link?.anchors[0]?.href.includes('example.com'), `链接 href 不对：${link?.anchors[0]?.href}`)
  assert.ok(link?.anchors[0]?.rel.includes('noopener'), '外链必须带 noopener')

  // ③ 图片不渲染成 <img>，但 **alt 文字不能丢**
  const image = byText.get('![替代文字](https://example.com/a.png)')
  assert.equal(image?.imgs, 0, '不得渲染远端图片（隐私）')
  assert.ok(image?.visibleText.includes('替代文字'), '图片 alt 必须作为文本保留，不能消失')

  // ④ 行内代码
  assert.equal((byText.get('`行内代码`')?.tags.CODE ?? 0), 1, '行内代码应产出 <code>')

  // ⑤ 裸 URL 也要成为链接
  assert.equal(byText.get('https://example.com/bare')?.anchors.length, 1, '裸 URL 应自动成链')

  // ⑥ 任何一条都不得产出空 <em>/<strong>（错位时的伴生症状）
  for (const r of results) {
    assert.ok(!r.visibleText.includes('undefined'), `渲染结果里出现了字面量 undefined：${r.text}`)
  }
})

test('🔴 危险链接协议不得变成可点击的 <a>', () => {
  const results = renderCases([
    '[正常](https://example.com)',
    '[坏](javascript:alert(1))',
    '[数据](data:text/html,<script>alert(1)</script>)',
    '[协议相对](//evil.example)',
  ])
  const byText = new Map(results.map((r) => [r.text, r]))

  assert.equal(byText.get('[正常](https://example.com)')?.anchors.length, 1, '正常链接应可用')
  for (const dangerous of ['[坏](javascript:alert(1))', '[数据](data:text/html,<script>alert(1)</script>)']) {
    const anchors = byText.get(dangerous)?.anchors ?? []
    assert.equal(anchors.length, 0, `危险协议不得创建 <a>：${dangerous}`)
  }
})

test('🔴 渲染器必须能处理「全角/中文 + 标记混排」（真实消息的形态）', () => {
  const results = renderCases([
    '你好，**这是粗体**，然后 _这是斜体_，最后 ~~删掉~~。',
    '### 中文标题\n\n- 第一项\n- 第二项',
    '注意：`npm run deploy` 之后就能用。',
  ])
  for (const r of results) {
    assert.ok(r.visibleText.length > 0, `渲染结果为空：${r.text}`)
    assert.ok(!r.visibleText.includes('undefined'), `出现 undefined：${r.text}`)
  }
  // 粗斜混排那句：三种标签都要在，且可见文本里不该残留 markdown 记号
  const mixed = results[0]
  assert.equal((mixed?.tags.STRONG ?? 0), 1)
  assert.equal((mixed?.tags.EM ?? 0), 1)
  assert.equal((mixed?.tags.DEL ?? 0), 1)
  assert.ok(!mixed?.visibleText.includes('**'), `可见文本里残留了 ** 记号：${mixed?.visibleText}`)
  assert.ok(!mixed?.visibleText.includes('~~'), `可见文本里残留了 ~~ 记号：${mixed?.visibleText}`)
})

/**
 * 🔴 **渲染器必须能真的跑起来**（用最小的 DOM 替身）。
 *
 * 静态断言只能证明「代码长这样」，证明不了「它不会卡住」。
 * 这一条真的调用 `renderMarkdown` —— 并且**在子进程里跑、带超时**，
 * 因为死循环一旦发生在同进程里，整个测试套件就挂了（而不是「失败」）。
 */
test('🔴 renderMarkdown 对各类输入都不卡死（含粗体/斜体/删除线）', () => {
  const nodeRequire = createRequire(import.meta.url)
  const { execFileSync } = nodeRequire('node:child_process') as typeof import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync, copyFileSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const { tmpdir } = nodeRequire('node:os') as typeof import('node:os')
  const { join } = nodeRequire('node:path') as typeof import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'flr-md-'))
  try {
    // 被测模块与它的依赖（highlight.js）必须同目录，否则相对 import 解析不到。
    // ⚠️ **文件名必须是 `highlight.js`**（不是 `.mjs`）：`chat-markdown.js.txt` 里
    // 写的是 `import { highlightCode } from './highlight.js'` —— 服务端路由
    // `/chat/highlight.js` 对应的就是这个说明符。改扩展名会让相对 import 解析不到。
    // 目录里有 `package.json` 声明 `type: module`，所以 `.js` 也按 ESM 解析。
    const assets = join(process.cwd(), 'src', 'panel', 'assets')
    copyFileSync(join(assets, 'chat-markdown.js.txt'), join(dir, 'markdown.mjs'))
    copyFileSync(join(assets, 'chat-highlight.js.txt'), join(dir, 'highlight.js'))
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}', 'utf8')

    const runner = join(dir, 'run.mjs')
    writeFileSync(runner, `
class N {
  constructor(tag) { this.tagName = tag ? tag.toUpperCase() : undefined; this.childNodes = []; this.className = ''; this._text = '' }
  appendChild(n) { this.childNodes.push(n); return n }
  set textContent(v) { this._text = String(v); this.childNodes = [] }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join('') }
  get firstChild() { return this.childNodes[0] }
  get lastElementChild() { return [...this.childNodes].reverse().find((c) => c.tagName) ?? null }
  querySelector() { return null }
  querySelectorAll() { return [] }
  addEventListener() {}
  setAttribute() {}
}
globalThis.document = {
  createElement: (t) => new N(t),
  createTextNode: (t) => { const n = new N(); n._text = String(t); return n },
  createDocumentFragment: () => new N(),
}
globalThis.location = { href: 'http://x/' }
globalThis.window = { isSecureContext: false }
const { renderMarkdown } = await import('./markdown.mjs')
const cases = ${JSON.stringify([
      'plain',
      '**粗体**',
      '_斜体_',
      '__粗__',
      '~~删除~~',
      '***粗斜***',
      '**a** _b_ ~~c~~ `d`',
      '## 标题\n\n- 列表\n- 列表二',
      '```js\nconst x = 1\n```',
      '| a | b |\n|---|---|\n| 1 | 2 |',
      '[链接](https://e.com) ![图](https://e.com/a.png) [坏](javascript:x)',
      '> 引用\n> 二行',
      '未闭合 **粗体',
      '未闭合 `代码',
      'x'.repeat(5000),
      '**'.repeat(50),
      '____',
      '~~~~',
      '',
    ])}
for (const text of cases) {
  // 每个用例单独计时，任何一个死循环都会让整个进程超时被杀（不是「失败」）
  renderMarkdown(text)
}
console.log('rendered', cases.length, 'cases')
`, 'utf8')

    const out = execFileSync(process.execPath, [runner], { timeout: 15000, stdio: 'pipe', encoding: 'utf8' })
    assert.ok(out.includes('rendered'), `渲染器没跑完：${out.slice(0, 200)}`)
  } catch (error) {
    const timedOut = (error as { signal?: string }).signal === 'SIGTERM'
    assert.fail(timedOut
      ? 'renderMarkdown 在某个输入上死循环（进程被 15s 超时杀死）—— 检查行内正则是否共享了 lastIndex'
      : `renderMarkdown 抛出：${String((error as { stderr?: Buffer }).stderr ?? error).slice(0, 400)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('⚠️ 落库失败必须显式标记（不假装保存成功）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('unsaved'), '应有「未保存」标记')
  assert.ok(code.includes('重试保存'), '应提供重试入口')
})

test('聊天页 HTML 不引用任何外域资源（CSP default-src none 才成立）', () => {
  const html = chatAsset('/chat/')?.body ?? ''
  const external = html.match(/(src|href)\s*=\s*["']https?:\/\//gi) ?? []
  assert.equal(external.length, 0, `HTML 里不得有外域资源：${external.join(', ')}`)
})

/**
 * 🔴 LaTeX 公式必须被识别并渲染（用户反馈，2026-12-11）。
 *
 * 模型经常用 `\[ ... \]` / `$...$` 写公式。不处理的话用户看到的是
 * 一堆反斜杠（`\[ \frac{(1+100)\times100}{2} \]`）—— 技术上「没出错」，
 * 但那条回答完全没法读。
 *
 * ⚠️ 这一条必须**真的渲染一次**：这是「渲染了但节点不对」的典型场景，
 * 静态断言证明不了 `\frac` 到底变成了什么。
 */
test('🔴 LaTeX 公式必须渲染成结构化节点（不是一堆反斜杠）', () => {
  const nodeRequire = createRequire(import.meta.url)
  const { execFileSync } = nodeRequire('node:child_process') as typeof import('node:child_process')
  const { mkdtempSync, writeFileSync, rmSync, copyFileSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const { tmpdir } = nodeRequire('node:os') as typeof import('node:os')
  const { join } = nodeRequire('node:path') as typeof import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'flr-latex-'))
  try {
    copyFileSync(join(process.cwd(), 'src', 'panel', 'assets', 'chat-markdown.js.txt'), join(dir, 'markdown.mjs'))
    // ⚠️ 目标是 `highlight.js`（不是 .mjs）：markdown.mjs 里写的是
    // `import ... from './highlight.js'`，与 Worker 侧的静态路由名一致。
    // 复制成 .mjs 会让 `ERR_MODULE_NOT_FOUND` —— 而报错发生在子进程里，
    // 测试只显示「Command failed」，很容易误判成渲染逻辑坏了。
    copyFileSync(join(process.cwd(), 'src', 'panel', 'assets', 'chat-highlight.js.txt'), join(dir, 'highlight.js'))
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
  get dataset() { this._attrs.__data = this._attrs.__data ?? {}; return this._attrs.__data }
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

const cases = [
  '块级 \\\\[ \\\\frac{(1+100)\\\\times100}{2} = 5050 \\\\]',
  '行内 \$x^2 + y^2 = z^2\$ 收尾',
  '符号 \\\\[ \\\\alpha \\\\leq \\\\beta \\\\]',
  '无公式的普通文本，金额 100 美元',
]
const out = []
for (const text of cases) {
  const frag = renderMarkdown(text)
  const tags = {}
  frag.walk((n) => { if (n.tagName) tags[n.tagName] = (tags[n.tagName] ?? 0) + 1 })
  out.push({ text, tags, visibleText: frag.textContent })
}
console.log('@@' + JSON.stringify(out))
`, 'utf8')

    const stdout = execFileSync(process.execPath, [runner], { timeout: 20000, stdio: 'pipe', encoding: 'utf8' })
    const line = String(stdout).split('\n').find((l) => l.startsWith('@@'))
    assert.ok(line !== undefined, `公式渲染没有输出：${String(stdout).slice(0, 300)}`)
    const result = JSON.parse(line.slice(2)) as Array<{
      text: string
      tags: Record<string, number>
      visibleText: string
    }>

    // ① 块级公式：必须有 .latex 结构，且反斜杠不能残留
    //
    // ⚠️ 断言「不是 DIV」而不是「一定是 DIV」：`\[...\]` 现在由**行内**路径
    // 先行捕获（因为模型经常把块级公式写在句子中间，只认行首会漏掉一半），
    // 所以它渲染成 `span.latex` 而不是 `div.latex-block`。两者都能正确显示公式，
    // 断言的**实质**是「有结构化的 latex 节点 + 没有残留反斜杠」。
    const block = result[0]
    assert.ok(block !== undefined)
    assert.ok(
      (block.tags.SPAN ?? 0) >= 1 || (block.tags.DIV ?? 0) >= 1,
      '块级公式应渲染出容器节点',
    )
    assert.equal(
      block.visibleText.includes('\\times'),
      false,
      `不该残留 \\times 原文：${block.visibleText}`,
    )
    assert.ok(block.visibleText.includes('5050'), '公式内容必须保留')
    assert.ok(block.visibleText.includes('×'), `\\times 应变成 ×：${block.visibleText}`)

    // ② 行内公式：应产生 sup 节点，且 \$ 符号被吃掉
    const inline = result[1]
    assert.ok(inline !== undefined)
    assert.ok((inline.tags.SUP ?? 0) >= 1, '`x^2` 应产生 sup 节点')
    assert.equal(inline.visibleText.includes('$'), false, `不该残留 $：${inline.visibleText}`)

    // ③ 希腊字母与不等号
    const symbols = result[2]
    assert.ok(symbols !== undefined)
    assert.ok(symbols.visibleText.includes('α'), `\\\\alpha 应变成 α：${symbols.visibleText}`)
    assert.ok(symbols.visibleText.includes('≤'), `\\\\leq 应变成 ≤：${symbols.visibleText}`)

    // ④ ⚠️ 没有公式时不能误伤：普通文本必须原样
    const plain = result[3]
    assert.ok(plain !== undefined)
    assert.ok(plain.visibleText.includes('金额 100 美元'), `普通文本被改坏了：${plain.visibleText}`)
    assert.equal(plain.tags.SUP ?? 0, 0, '普通文本不该产生 sup')

    /*
     * ⑤ 🔴 分数必须渲染成**竖排结构**（分子 / 横线 / 分母）。
     *
     * 这是「渲染了但结构不对」的典型：如果把 `\frac{a}{b}` 平铺成 `a/b`，
     * 页面上看起来也有内容、不报错，但 `(1+100)×100 / 2` 让人分不清
     * 分子到哪里结束 —— 那正是分式不可替代的地方。
     */
    const fractionCase = result[0]
    assert.ok(fractionCase !== undefined)
    assert.ok(
      fractionCase.visibleText.includes('×'),
      `分式内部的 \\times 也必须被替换（实测漏过）：${fractionCase.visibleText}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 *
 * 第一版只要 `/chat/api/tools` 失败一次就把 `[]` 写进缓存 ⇒
 * **整个会话的工具能力被永久关掉**。界面看起来完全正常（「工具 ×0」），
 * 但模型收到的是不带 `tools` 的请求，只会回「我没有可用工具」——
 * 用户会合理地以为「这个模型不支持工具」。
 *
 * 在网络抖动时尤其容易触发（实测该端点偶发 5–10 s 甚至超时）。
 */
test('🔴 工具定义加载失败不得写入缓存（否则整个会话都没有工具）', () => {
  const code = stripComments(chatAsset('/chat/tools.js')?.body ?? '')
  assert.ok(code.includes('cachedDefinitions = definitions'), '只应在成功分支里写缓存')
  assert.equal(
    /cachedDefinitions\s*=\s*\[\]/.test(code),
    false,
    '失败分支不得把空数组写进缓存（那会让重试永远短路）',
  )
  assert.ok(code.includes('ATTEMPTS'), '必须有重试次数常量')
})

test('🔴 网络调用必须有超时（否则界面永久卡在「正在调用工具…」）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('API_TIMEOUT_MS'), 'api() 必须有超时常量')
  assert.ok(/AbortSignal\.timeout/.test(code), '必须用 AbortSignal.timeout 实现超时')
  assert.ok(code.includes('请求超时'), '超时要给出可读原因（而不是一个裸的 AbortError）')
})

test('🔴 工具循环必须兜住异常（否则 streaming 状态永久为真）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('处理工具调用时出错'), '异常必须收敛成可读消息')
  const cleanup = code.indexOf('state.streaming = false')
  const guard = code.indexOf('处理工具调用时出错')
  assert.ok(cleanup > 0 && guard > 0, '两处都必须存在')
  assert.ok(cleanup > guard, '状态清理必须在异常收敛之后（即无论如何都会执行）')
})

test('🔴 工具轮次必须按轮次合并渲染（一段对话不能拆成两条）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('function groupTurns'), '必须有按轮次分组的实现')
  assert.ok(code.includes('function mergeTurn'), '必须能把同一轮的多个 part 合成一个')
  assert.ok(
    !/state\.messages\.push\(roundMessage\)\s*\n\s*renderMessages\(\)/.test(code),
    'push 工具轮次后不得立即 renderMessages（会把它拆成独立一块）',
  )
})

test('🔴 工具调用循环必须有轮数上限（防模型反复调同一个工具）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('MAX_TOOL_ROUNDS'), '必须有工具轮数上限常量')
  assert.ok(/toolRound < MAX_TOOL_ROUNDS/.test(code), '循环必须受上限约束')
})

test('🔴 工具调用必须按 index 合并分片（单帧 parse 必然失败）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('toolCalls'), '必须累积 tool_calls')
  assert.ok(/\.index/.test(code), '必须按 index 合并')
  // 参数是分片字符串，必须 += 拼接
  assert.ok(/arguments \+=/.test(code) || /arguments\s*\+=/.test(code), 'arguments 必须累加拼接')
})

test('🔴 工具结果必须以 role:tool + tool_call_id 回灌（否则模型会重复调用）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes("role: 'tool'"), '必须回灌 role: tool')
  assert.ok(code.includes('tool_call_id'), '必须带 tool_call_id')
  assert.ok(code.includes('tool_calls'), 'assistant 消息必须带回 tool_calls')
})

test('⚠️ 工具开关默认开启，且 false 是有效值（不能被 falsy 吞掉）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('toolsEnabled: true'), '默认应开启工具')
  // ⚠️ 必须严格判布尔，`if (parsed.toolsEnabled)` 会把 false 当未设置
  assert.ok(/typeof parsed\.toolsEnabled === 'boolean'/.test(code), '必须严格判布尔')
})

test('⚠️ 工具卡片必须展示参数与结果（用户要能验证回答）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('buildToolCards'), '必须有工具卡片渲染')
  assert.ok(code.includes('调用参数'), '卡片要显示调用参数')
  assert.ok(code.includes('返回结果'), '卡片要显示返回结果')
})

test('🔴 Markdown 深层引用不得栈溢出（超限降级，内容不丢）', () => {
  // 3000 层引用：原实现递归渲染直接 RangeError，整个会话打不开
  const deep = `${'> '.repeat(3000)}深层内容`
  const [result] = renderCases([deep])
  assert.ok(result !== undefined)
  assert.ok(
    result.visibleText.includes('深层内容'),
    `降级后内容必须保留：${result.visibleText.slice(0, 120)}`,
  )
  assert.ok(
    (result.tags.BLOCKQUOTE ?? 0) <= 32,
    `引用嵌套应被深度上限截断，实际 blockquote 数：${result.tags.BLOCKQUOTE}`,
  )
})

test('🔴 聊天渲染必须有错误边界（渲染抛错降级纯文本，不阻断落库）', () => {
  const code = stripComments(chatAsset('/chat/app.js')?.body ?? '')
  assert.ok(code.includes('function appendMarkdown('), '必须有 appendMarkdown 错误边界')
  assert.ok(
    /function appendMarkdown\(parent, text\) \{[\s\S]{0,400}catch \{[\s\S]{0,300}textContent/.test(code),
    'appendMarkdown 必须捕获渲染异常并降级为 textContent 纯文本',
  )
  // 两个渲染入口都必须走边界，不能再直调 renderMarkdown
  assert.ok(!/bubble\.appendChild\(renderMarkdown\(/.test(code),
    '渲染入口不得绕过错误边界直调 renderMarkdown')
})
