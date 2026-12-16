/**
 * 服务端工具（`src/chat/tools.ts`）的单测。
 *
 * ## 为什么这个文件必须存在
 *
 * 工具执行器把**模型输出**（不可信）变成**服务端动作**（可信）。
 * 这条边界是整个 `/chat` 唯一的「提示词注入 → 真实副作用」通道，故逐条钉住：
 *
 * - 未知工具名必须拒绝（防「模型编一个名字」）；
 * - 算术**绝不能**走 `eval`：模型给的表达式就是不可信输入；
 * - `http_get` 必须挡住 SSRF（内网 / 本机 / 云元数据）；
 * - 结果必须限长（它会进下一轮上下文）。
 *
 * ⚠️ 这里的断言是**行为**断言，不是源码 grep：
 * 源码可以是任何写法，关键是「恶意输入到底会不会被执行」。
 * 源码级不变量（没有 `eval(`、没有 `new Function(`）另有一条兜底断言 ——
 * 两层的意义不同：行为断言防「逻辑漏洞」，源码断言防「有人换回危险实现」。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import {
  evalArithmetic,
  isAllowedFetchUrl,
  isBlockedHost,
  runTool,
  toolCatalog,
  toolDefinitions,
  toolNames,
} from '../src/chat/tools.ts'
import { runMicroPython } from '../src/chat/micropython.ts'

/** 测试环境的工具上下文：**禁止出站**（单测不该打真实网络）。 */
const OFFLINE = { model: 'test/model', allowNetwork: false }

// ─────────────────────────── 工具表 ───────────────────────────

/**
 * 🔴 **SSRF：IPv6 语法写内网必须被挡**（安全缺陷，2026-12-13）。
 *
 * 原实现只认「尾部点分 IPv4」的正则，而 WHATWG `URL` 会把
 * `http://[::ffff:169.254.169.254]/` 归一成 **`[::ffff:a9fe:a9fe]`**（点分转十六进制）
 * ⇒ 正则不匹配 ⇒ **放行**。同一路径覆盖 IPv4-mapped / NAT64 / 6to4 ——
 * 全是「用 IPv6 语法写内网 IPv4」的绕过形态。
 *
 * ⚠️ 必须**走 `isAllowedFetchUrl`（含 URL 归一化）**，不能只测 `isBlockedHost`
 * 的字符串形态 —— 旧测试正是只测了点分字符串，因此漏掉了真实绕过路径。
 */
test('🔴 SSRF：IPv6 形态的内网地址必须全部拦下', () => {
  const blocked = [
    'http://[::ffff:169.254.169.254]/latest/meta-data/', // 云元数据（最危险）
    'http://[::ffff:127.0.0.1]/',                        // 环回
    'http://[::ffff:10.0.0.1]/',                         // 私有 10/8
    'http://[::ffff:192.168.1.1]/',                      // 私有 192.168/16
    'http://[64:ff9b::a9fe:a9fe]/',                      // NAT64 包装的 169.254.169.254
    'http://[2002:a9fe:a9fe::]/',                        // 6to4 包装的 169.254.169.254
    'http://[::1]/',                                     // IPv6 环回
    'http://[::]/',                                      // 未指定
    'http://[fd00::1]/',                                 // 唯一本地
    'http://[fe80::1]/',                                 // 链路本地
    'http://[ff02::1]/',                                 // 组播
    'http://[2001:db8::1]/',                             // 文档保留
  ]
  for (const url of blocked) {
    const verdict = isAllowedFetchUrl(url)
    assert.equal(verdict.allowed, false, `必须拦下：${url}（${verdict.reason ?? '未给原因'}）`)
  }
})

test('🔴 SSRF：重定向必须**逐跳**重新校验（不能只校验原始 URL）', async () => {
  /*
   * 2026-12-14 审查 P2：`redirect: 'follow'` 会让 Worker 自动跟随到内网，
   * 而我们只看得到「原始 URL」。必须：
   *   1. `redirect: 'manual'`（自己跟）
   *   2. **每一跳**都重新 `isAllowedFetchUrl`
   *
   * 这里用真实 `runTool` + 本地 fetch 桩驱动完整循环，断言第二跳被拦。
   */
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as Request).url ?? input)
    calls.push(url)
    assert.equal(init?.redirect, 'manual', '🔴 必须用 redirect:manual 自己跟')
    if (url === 'https://public.example/start') {
      // 第一跳：公网 302 指向云元数据
      return new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    }
    throw new Error(`不应真的请求 ${url}（第二跳应被校验拦下）`)
  }) as typeof fetch
  try {
    const outcome = await runTool('http_get', JSON.stringify({ url: 'https://public.example/start', maxBytes: 1024 }), {
      model: 'test/model',
      allowNetwork: true,
    })
    assert.equal(outcome.ok, false, '🔴 跟随到内网必须失败')
    assert.match(outcome.content, /169\.254\.169\.254|链路本地|云元数据/, '错误里要指出被拦的地址')
    assert.deepEqual(calls, ['https://public.example/start'], '🔴 第二跳不该真的发出')
  } finally {
    globalThis.fetch = original
  }
})

test('⚠️ SSRF：相对 Location 也要按绝对地址校验', async () => {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : String((input as Request).url ?? input)
    calls.push(url)
    if (url === 'https://public.example/a/b') {
      return new Response(null, { status: 301, headers: { location: '//localhost/admin' } })
    }
    throw new Error(`不应请求 ${url}`)
  }) as typeof fetch
  try {
    const outcome = await runTool('http_get', JSON.stringify({ url: 'https://public.example/a/b', maxBytes: 512 }), {
      model: 'test/model',
      allowNetwork: true,
    })
    assert.equal(outcome.ok, false, '协议相对跳转到 localhost 必须被拦')
    assert.deepEqual(calls, ['https://public.example/a/b'])
  } finally {
    globalThis.fetch = original
  }
})
test('⚠️ SSRF：公网 IPv6 与普通域名不得被误伤', () => {
  // 公网地址必须能过 —— 否则这个工具就没用了
  for (const url of [
    'http://[2606:4700:4700::1111]/',      // Cloudflare DNS（公网）
    'https://example.com/',
    'http://93.184.216.34/',
  ]) {
    const verdict = isAllowedFetchUrl(url)
    assert.equal(verdict.allowed, true, `不应拦下：${url}（${verdict.reason ?? ''}）`)
  }
})

test('🔴 SSRF：DNS 通配服务与保留本地域必须拦（绕过纯 IP 判定的常见手法）', () => {
  /*
   * 真实缺口（2026-12-14 要求 P2）：`169.254.169.254.sslip.io` 这类
   * 把 IP 编进子域的写法，字面上**没有**内网 IP，纯 IP 判定必然放行。
   *
   * ⚠️ 必须诚实：这不是完整的 DNS 防护 —— Workers 的 fetch 自行解析、
   * 我们拿不到连接目标 IP，DNS rebinding 与自建 DNS 指向内网**挡不住**
   *（已在 `isBlockedHost` 的文件头记录平台限制）。
   * 这里只把「公开可用、随手能拼」的通配服务抬掉。
   */
  for (const url of [
    'http://169.254.169.254.sslip.io/latest/meta-data/',
    'http://127.0.0.1.nip.io/',
    'http://10.0.0.1.xip.io/',
    'http://localhost.localtest.me/',
    'http://lvh.me/',
    'http://printer.local/',
    'http://router.home.arpa/',
    'http://nas.lan/',
  ]) {
    const verdict = isAllowedFetchUrl(url)
    assert.equal(verdict.allowed, false, `必须拦下：${url}（${verdict.reason ?? '未给原因'}）`)
  }
  // ⚠️ 不能误伤正常公网域名
  for (const url of ['https://example.com/', 'https://api.github.com/', 'https://nip.io.example.com/']) {
    assert.equal(isAllowedFetchUrl(url).allowed, true, `不应拦下：${url}`)
  }
})
test('⚠️ SSRF：非法 IPv6 字面量保守拒绝（宁挡勿放）', () => {
  // 解析不了的形态一律拒绝：放过一个未知地址可能就等于放过内网
  assert.equal(isBlockedHost('[zzzz::1]').blocked, true)
  assert.equal(isBlockedHost('[::1::2]').blocked, true)
})
test('工具表非空且名字唯一', () => {
  const names = toolNames()
  assert.ok(names.length >= 6, `工具太少（${names.length}），至少要有时间/计算/统计/抓取/哈希/随机`)
  assert.equal(new Set(names).size, names.length, '工具名重复')
  for (const name of names) {
    assert.ok(/^[a-zA-Z0-9_-]{1,64}$/.test(name), `工具名不符合 OpenAI 的 function.name 限制：${name}`)
  }
})

test('⚠️ 定义与执行器同源（定义由工具表投影，不是手抄）', () => {
  const defs = toolDefinitions()
  const names = toolNames()
  assert.equal(defs.length, names.length, '定义数量应与工具表一致')
  for (const def of defs) {
    const fn = def.function as Record<string, unknown>
    assert.ok(names.includes(fn.name as string), `定义里出现了工具表没有的名字：${String(fn.name)}`)
    assert.equal(typeof fn.description, 'string', '每个工具都要有描述（模型靠它决定调不调）')
    assert.ok((fn.description as string).length > 10, `描述太短，模型会不知道何时该用：${String(fn.name)}`)
    assert.equal(typeof fn.parameters, 'object', '每个工具都要有参数 schema')
  }
})

test('catalog 只暴露名字与描述（不含实现）', () => {
  for (const item of toolCatalog()) {
    assert.equal(typeof item.name, 'string')
    assert.equal(typeof item.description, 'string')
    const extra = Object.keys(item).filter((k) => k !== 'name' && k !== 'description')
    assert.deepEqual(extra, [], `catalog 不该暴露实现或内部字段：${extra.join(',')}`)
  }
})

// ─────────────────────────── 白名单 / 参数 ───────────────────────────

test('🔴 未知工具必须拒绝，且错误里列出可用工具', async () => {
  const outcome = await runTool('nope_tool', '{}', OFFLINE)
  assert.equal(outcome.ok, false)
  assert.ok(outcome.content.includes('未知工具'), `错误要说明是未知工具：${outcome.content}`)
  assert.ok(outcome.content.includes('calculate'), '错误里要给出可用工具，便于模型改正')
})

test('🔴 非法工具名（空格 / 过长 / 注入形态）必须拒绝', async () => {
  for (const name of ['a b c', '', 'x'.repeat(65), '../../etc/passwd', '__proto__', 'constructor']) {
    const outcome = await runTool(name, '{}', OFFLINE)
    assert.equal(outcome.ok, false, `${name} 应被拒绝`)
  }
})

test('⚠️ 参数必须是合法 JSON 对象', async () => {
  for (const raw of ['{not json', '[1,2]', 'null', '"str"']) {
    const outcome = await runTool('calculate', raw, OFFLINE)
    assert.equal(outcome.ok, false, `参数 ${raw} 应被拒绝`)
  }
})

test('⚠️ 缺必需参数必须报错（不能拿 undefined 硬算）', async () => {
  const outcome = await runTool('calculate', '{}', OFFLINE)
  assert.equal(outcome.ok, false)
  assert.ok(outcome.content.includes('expression'), `要指出缺哪个参数：${outcome.content}`)
})

// ─────────────────────────── 算术（防注入） ───────────────────────────

test('算术：正常表达式结果正确', () => {
  const cases: Array<[string, number]> = [
    ['1 + 2', 3],
    ['(12 + 8) * 3 / 4', 15],
    ['2 ^ 10', 1024],
    ['sqrt(144)', 12],
    ['max(3, 7, 5)', 7],
    ['10 % 3', 1],
    ['-5 + 3', -2],
    ['round(2.6)', 3],
  ]
  for (const [expr, expected] of cases) {
    const actual = evalArithmetic(expr)
    assert.ok(Math.abs(actual - expected) < 1e-9, `${expr} 应得 ${expected}，实际 ${actual}`)
  }
})

/**
 * 🔴 注入载荷必须**抛错**（不是「算错」）。
 *
 * 这里每一个都是真实的代码执行尝试。它们全被挡住，才说明解析器是
 * 「白名单式」而不是「eval + 过滤」。
 */
test('🔴 算术必须挡住代码注入（全部抛错，不是算错）', () => {
  const payloads = [
    'alert(1)',
    'constructor',
    '__proto__',
    'process.exit(1)',
    'require("fs")',
    'globalThis',
    'fetch("http://x")',
    'this',
    '[]',
    '{}',
    '(()=>{})()',
    '1;alert(1)',
    'window',
    'document',
    'eval(1)',
    'Function("x")',
    '`${alert(1)}`',
    'a.b',
    'new Date()',
  ]
  for (const payload of payloads) {
    // 不传 error 谓词（node 类型不接受 undefined 谓词），只保留失败信息
    assert.throws(
      () => evalArithmetic(payload),
      `${payload} 必须抛错（它被当成表达式求值了）`,
    )
  }
})

test('算术：除以零与非法结果要抛错（不能返回 Infinity/NaN）', () => {
  assert.throws(() => evalArithmetic('1/0'), /除以零/)
  assert.throws(() => evalArithmetic('0 % 0'), /取模/)
  assert.throws(() => evalArithmetic('2 ^ 999999'), /有限数/)
})

test('算术：超长表达式要拒绝（防 CPU 打爆）', () => {
  assert.throws(() => evalArithmetic('1+'.repeat(200)), /过长/)
})

// ─────────────────────────── SSRF ───────────────────────────

/**
 * 🔴 SSRF：这些主机**必须**被拦。
 *
 * `http_get` 让**模型**决定请求哪个 URL —— 不设防的话，
 * 一句「访问 http://169.254.169.254/latest/meta-data/」就能读云元数据。
 */
test('🔴 SSRF：内网 / 本机 / 云元数据主机必须被拦', () => {
  const blocked = [
    'localhost',
    'localhost.',
    'LOCALHOST',
    'app.localhost',
    '127.0.0.1',
    '127.1.2.3',
    '0.0.0.0',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    // 非点分十进制（十进制/十六进制/八进制）—— 等价于 127.0.0.1
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
    // IPv6
    '::1',
    '::',
    '::ffff:127.0.0.1',
    'fd00::1',
    'fe80::1',
    // 内部域名
    'metadata',
    'metadata.google.internal',
    'foo.internal',
  ]
  for (const host of blocked) {
    const verdict = isBlockedHost(host)
    assert.equal(verdict.blocked, true, `${host} 必须被拦（实际放行）`)
  }
})

test('SSRF：公网主机与公网 IP 必须放行', () => {
  const allowed = [
    'example.com',
    'www.example.com',
    'api.github.com',
    '8.8.8.8',
    '1.1.1.1',
    '2001:4860:4860::8888',
  ]
  for (const host of allowed) {
    const verdict = isBlockedHost(host)
    assert.equal(verdict.blocked, false, `${host} 不该被拦（${verdict.reason ?? ''}）`)
  }
})

test('🔴 SSRF：URL 只允许 http/https（file/data/ftp 一律拒绝）', () => {
  for (const url of ['file:///etc/passwd', 'data:text/html,<script>alert(1)</script>', 'ftp://x/y', 'javascript:alert(1)']) {
    const verdict = isAllowedFetchUrl(url)
    assert.equal(verdict.allowed, false, `${url} 必须被拒绝`)
  }
  assert.equal(isAllowedFetchUrl('https://example.com/a').allowed, true)
  assert.equal(isAllowedFetchUrl('http://example.com/a').allowed, true)
})

test('🔴 SSRF：内网 URL 一律拒绝', () => {
  for (const url of [
    'http://localhost:8787/admin/accounts',
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://10.0.0.5:8080/',
  ]) {
    const verdict = isAllowedFetchUrl(url)
    assert.equal(verdict.allowed, false, `${url} 必须被拒绝`)
    assert.equal(typeof verdict.reason, 'string', '拒绝时要给出原因')
  }
})

test('⚠️ 禁止出站的环境下 http_get 必须直接拒绝（不发请求）', async () => {
  const outcome = await runTool('http_get', '{"url":"https://example.com/"}', OFFLINE)
  assert.equal(outcome.ok, false)
  assert.ok(outcome.content.includes('禁止'), `应说明被策略禁止：${outcome.content}`)
})

test('⚠️ http_get 对内网 URL 返回「拒绝访问」而不是发起请求', async () => {
  // 即便 allowNetwork=true，SSRF 校验也必须在 fetch 之前生效
  const outcome = await runTool('http_get', '{"url":"http://169.254.169.254/"}', { model: '', allowNetwork: true })
  assert.equal(outcome.ok, false)
  assert.ok(outcome.content.includes('拒绝访问'), `应被 SSRF 规则拒绝：${outcome.content}`)
})

// ─────────────────────────── 其他工具 ───────────────────────────

test('时间工具：默认 UTC，非法时区要报错而不是静默回落', async () => {
  const ok = await runTool('get_current_time', '{}', OFFLINE)
  assert.equal(ok.ok, true)
  assert.ok(ok.content.includes('UTC'), `应表现为 UTC：${ok.content}`)

  const bad = await runTool('get_current_time', '{"timezone":"Not/AZone"}', OFFLINE)
  assert.equal(bad.ok, false, '非法时区必须报错（静默回落会让模型以为用户要的就是那个时区）')
})

test('统计工具：中英混排的字符数按码点算（不是 UTF-16 长度）', async () => {
  const outcome = await runTool('count_text', JSON.stringify({ text: '你好 hello' }), OFFLINE)
  assert.equal(outcome.ok, true)
  const parsed = JSON.parse(outcome.content) as { characters: number; words: number; bytesUtf8: number }
  assert.equal(parsed.characters, 8, `"你好 hello" 是 8 个字符，实际 ${parsed.characters}`)
  assert.equal(parsed.words, 2)
  assert.ok(parsed.bytesUtf8 > parsed.characters, '中文占多字节，UTF-8 字节数应大于字符数')
})

test('哈希工具：sha256 结果长度与已知值正确', async () => {
  const outcome = await runTool('hash_text', JSON.stringify({ text: 'abc', algorithm: 'sha256' }), OFFLINE)
  assert.equal(outcome.ok, true)
  const parsed = JSON.parse(outcome.content) as { hex: string, algorithm: string }
  assert.equal(parsed.algorithm, 'SHA-256')
  assert.equal(
    parsed.hex,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'sha256("abc") 的已知值不符',
  )
})

test('哈希工具：不支持的算法要报错', async () => {
  const outcome = await runTool('hash_text', JSON.stringify({ text: 'x', algorithm: 'md5' }), OFFLINE)
  assert.equal(outcome.ok, false, 'md5 不在允许列表（WebCrypto 不支持，且不该推荐使用）')
})

test('随机数工具：范围与数量受约束，且值落在区间内', async () => {
  const outcome = await runTool('random_number', JSON.stringify({ min: 5, max: 5, count: 3 }), OFFLINE)
  assert.equal(outcome.ok, true)
  const parsed = JSON.parse(outcome.content) as { values: number[] }
  assert.deepEqual(parsed.values, [5, 5, 5], 'min===max 时应恒等于该值')

  const tooMany = await runTool('random_number', JSON.stringify({ count: 999 }), OFFLINE)
  assert.equal(tooMany.ok, true, '应被夹到上限而不是报错')
  const clamped = JSON.parse(tooMany.content) as { values: number[] }
  assert.ok(clamped.values.length <= 20, `数量应夹到 20，实际 ${clamped.values.length}`)

  const inverted = await runTool('random_number', JSON.stringify({ min: 10, max: 1 }), OFFLINE)
  assert.equal(inverted.ok, false, 'min>max 必须报错')
})

test('文本变换：未知 operation 要报错（不能静默返回原文）', async () => {
  const outcome = await runTool('text_transform', JSON.stringify({ text: 'x', operation: 'rm -rf' }), OFFLINE)
  assert.equal(outcome.ok, false)
})

test('文本变换：json_pretty 对非法 JSON 要报错', async () => {
  const outcome = await runTool('text_transform', JSON.stringify({ text: '{bad', operation: 'json_pretty' }), OFFLINE)
  assert.equal(outcome.ok, false)
})

test('文本变换：正则标志只允许 g/i/m/s', async () => {
  const outcome = await runTool(
    'text_transform',
    JSON.stringify({ text: 'abc', operation: 'regex_extract', pattern: 'a', flags: 'gy' }),
    OFFLINE,
  )
  assert.equal(outcome.ok, false, '`y` 会让 lastIndex 语义变复杂，必须拒绝')
})

test('⚠️ 工具结果必须限长（否则会撑爆下一轮上下文）', async () => {
  const outcome = await runTool('count_text', JSON.stringify({ text: 'x'.repeat(100_000) }), OFFLINE)
  assert.equal(outcome.ok, true)
  assert.ok(outcome.content.length <= 9000, `结果过长（${outcome.content.length}），上限应生效`)
})

// ─────────────────────────── Python（真 MicroPython） ───────────────────────────

/**
 * `run_python` 现在是**真正的 MicroPython WASM**（439 KB），
 * 由自写的加载器驱动（`src/chat/micro-python.ts`），不依赖 Emscripten 胶水层。
 *
 * 因此这里断言的是「真 Python 的语义」，而不是「我实现的那部分语法」。
 */
test('Python：真 MicroPython 的基础语义', () => {
  const cases: Array<[string, string]> = [
    ['print(1+2)', '3\n'],
    ['print("abc".upper())', 'ABC\n'],
    ['xs=[1,2,3]\nfor x in xs:\n    print(x*2)', '2\n4\n6\n'],
    ['def f(n):\n    return n*3\nprint(f(4))', '12\n'],
    ['def f(n):\n    if n<=1:\n        return 1\n    return n*f(n-1)\nprint(f(5))', '120\n'],
    ['print([x*x for x in range(5) if x % 2 == 0])', '[0, 4, 16]\n'],
    ['print(sum(x*x for x in range(100)))', '328350\n'],
    ['d={"a":1}\nprint(d)', "{'a': 1}\n"],
    // 中文：UTF-8 必须按字节解码（逐字节解会变成乱码）
    ['print("你好，世界")', '你好，世界\n'],
  ]
  for (const [code, expected] of cases) {
    const result = runMicroPython(code)
    assert.equal(result.ok, true, `执行失败：${code}\n${result.error ?? ''}`)
    assert.equal(result.output, expected, `输出不符：${code}`)
  }
})

/**
 * 🔴 模型实际踩过的四类写法。
 *
 * 这四个各自代表一种「手写解释器补不全」的坑 —— 换成真 MicroPython 后
 * 全部原生支持，这条测试是为了钉住「别再退回子集」。
 */
test('🔴 Python：多行字面量 / 元组键 / 列表比较 / 生成器', () => {
  const cases: Array<[string, string]> = [
    ['items = [\n    ("a", 1),\n    ("b", 2),\n]\nprint(items)', "[('a', 1), ('b', 2)]\n"],
    ['print(\n  1,\n  2\n)', '1 2\n'],
    ['m = {}\nm[(1, 2)] = 5\nprint(m[(1, 2)])', '5\n'],
    ['print([1, 2] < [1, 3])', 'True\n'],
    ['print([1, 2] < [1, 2, 3])', 'True\n'],
    ['print(sum(x*x for x in [1,2,3]))', '14\n'],
  ]
  for (const [code, expected] of cases) {
    const result = runMicroPython(code)
    assert.equal(result.ok, true, `执行失败：${code}\n${result.error ?? ''}`)
    assert.equal(result.output, expected, `输出不符：${code}`)
  }
})

test('🔴 Python：import 标准库与 class 可用（真 Python 的分水岭）', () => {
  const cases: Array<[string, string]> = [
    ['import math\nprint(round(math.sqrt(16)))', '4\n'],
    ['import json\nprint(json.dumps({"a": 1}))', '{"a": 1}\n'],
    ['class A:\n    def __init__(self, v):\n        self.v = v\na = A(7)\nprint(a.v)', '7\n'],
    ['try:\n    print(1/0)\nexcept ZeroDivisionError as e:\n    print("caught:", e)', 'caught: divide by zero\n'],
  ]
  for (const [code, expected] of cases) {
    const result = runMicroPython(code)
    assert.equal(result.ok, true, `执行失败：${code}\n${result.error ?? ''}`)
    assert.equal(result.output, expected, `输出不符：${code}`)
  }
})

/**
 * ⚠️ 沙箱边界：`import` 能拿到 MicroPython 内置模块，但**摸不到宿主能力**。
 *
 * MicroPython 的这个 build 没有 `os`/`sys`/`socket`/`open`，
 * 所以「Python 代码读写文件 / 发网络请求」这条路物理上不存在。
 */
/**
 * 🔴 **标准库补全层**（2026-12-12 用户逐项指出缺失）。
 *
 * MicroPython 是裁剪版，实测缺：
 * itertools 的 permutations/combinations/product/zip_longest/groupby、
 * collections.Counter、heapq.nlargest/nsmallest、re.findall 与 match 的
 * start/end/span/groups、hashlib.hexdigest、functools.lru_cache。
 *
 * `src/chat/py-prelude.ts` 用纯 Python 补齐；`itertools` 可直接打补丁，
 * 而 heapq/re/hashlib/functools 是 **C 模块、不允许加属性**，只能替换
 * `sys.modules` 里的条目（代理模块）。
 *
 * ⚠️ 这些断言必须走「import 之后再用」的真实路径 —— 直接调补丁函数
 * 测不出「import 拿到的是哪个对象」这一层，而那一层正是最容易错的。
 */
test('🔴 Python：补全层让标准库对齐 CPython 常用面', () => {
  const cases: Array<[string, string]> = [
    ['import itertools as it\nprint(list(it.permutations([1,2], 2)))', '[(1, 2), (2, 1)]\n'],
    ['import itertools as it\nprint(list(it.combinations("abc", 2)))', "[('a', 'b'), ('a', 'c'), ('b', 'c')]\n"],
    ['import itertools as it\nprint(list(it.product([1], "ab")))', "[(1, 'a'), (1, 'b')]\n"],
    ['import itertools as it\nprint(list(it.zip_longest([1,2], "a", fillvalue=0)))', "[(1, 'a'), (2, 0)]\n"],
    ['from collections import Counter\nc = Counter("aab")\nprint(c["a"], c.most_common())', "2 [('a', 2), ('b', 1)]\n"],
    ['import heapq\nprint(heapq.nlargest(2, [1,5,3]), heapq.nsmallest(1, [4,2]))', '[5, 3] [2]\n'],
    ['import hashlib\nprint(hashlib.sha256(b"abc").hexdigest())', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n'],
    ['from functools import lru_cache\n@lru_cache(maxsize=None)\ndef f(n):\n    return n if n < 2 else f(n-1) + f(n-2)\nprint(f(30))', '832040\n'],
    ['import re\nprint(re.findall(r"[0-9]+", "a1b22"))', "['1', '22']\n"],
    ['import re\nm = re.search(r"b+", "aabbbc")\nprint(m.start(), m.end(), m.span())', '2 5 (2, 5)\n'],
    ['import re\nm = re.match(r"a(b+)(c)", "abbbc")\nprint(m.groups())', "('bbb', 'c')\n"],
  ]
  for (const [code, expected] of cases) {
    const result = runMicroPython(code)
    assert.equal(result.ok, true, `执行失败：${code}\n${result.error ?? ''}`)
    assert.equal(result.output, expected, `输出不符：${code}`)
  }
})
test('🔴 Python：沙箱里没有网络与真实文件系统', () => {
  /*
   * ⚠️ 边界的**实测结果**（不要凭印象写断言）：
   *
   * | 语句 | 实际行为 |
   * |---|---|
   * | `import os` | **成功** —— MicroPython 把 `os` 内置了，但里面只有 `remove`/`sep`，没有任何读取能力 |
   * | `os.listdir("/")` | `OSError: ENOENT`（我们的 syscall 返回 -ENOENT） |
   * | `open("/etc/passwd")` | `OSError: ENOENT` —— **读不到宿主文件** |
   * | `import socket` / `urllib` / `subprocess` | `ImportError` —— 这些模块根本不存在 |
   *
   * ⇒ 安全结论成立（碰不到宿主与网络），但「`import os` 会失败」是**错**的假设，
   * 照那个写断言会得到一条永远红的测试。
   */
  for (const code of [
    'import socket',            // 没有网络模块
    'import urllib',
    'import subprocess',
    'import os\nos.listdir("/")',      // 没有可读目录
    'open("/etc/passwd").read()',      // 读不到宿主文件
    'open("/tmp/x", "w")',             // 也写不了
  ]) {
    const result = runMicroPython(code)
    assert.equal(result.ok, false, `应当失败：${code}`)
  }

  /*
   * `os` 本身能 import 且**确实带 listdir**（`hasattr` 为 True）——
   * 只是调用时因没有文件系统而抛 ENOENT。所以判据必须是「调用会失败」，
   * 而不是「没有这个函数」：照后者写会得到一条永远红的断言。
   */
  const osImport = runMicroPython('import os\nprint(hasattr(os, "listdir"))')
  assert.equal(osImport.ok, true, `import os 应当成功：${osImport.error ?? ''}`)
  assert.equal(osImport.output, 'True\n', 'os 带 listdir，但没有可读的文件系统')

  const osList = runMicroPython('import os\nos.listdir("/")')
  assert.equal(osList.ok, false, '列目录必须失败（没有文件系统）')
  assert.ok(/ENOENT|OSError/.test(String(osList.error)), `应是 ENOENT：${osList.error}`)
})

test('⚠️ Python：运行期错误要带异常类型，且保留已产生的输出', () => {
  const result = runMicroPython('print("before")\nprint(1/0)')
  assert.equal(result.ok, false)
  assert.ok(/ZeroDivisionError/.test(String(result.error)), `应报除零：${result.error}`)
  // ⚠️ 崩溃前的输出必须保留 —— 那是定位「跑到哪一步」的唯一线索
  assert.ok(result.output.includes('before'), `应保留部分输出：${result.output}`)
})

test('⚠️ Python：空代码与超长代码要拒绝', () => {
  assert.equal(runMicroPython('').ok, false, '空代码应拒绝')
  assert.equal(runMicroPython('   ').ok, false, '纯空白应拒绝')
  assert.equal(runMicroPython('x'.repeat(30_000)).ok, false, '超长代码应拒绝')
})

test('⚠️ Python：没有 print 时如实说明（不假装有输出）', () => {
  const result = runMicroPython('x = 1 + 1')
  assert.equal(result.ok, true)
  assert.equal(result.output, '')
})

test('⚠️ run_python 工具：失败时把错误与部分输出一起返回', async () => {
  const ok = await runTool('run_python', JSON.stringify({ code: 'print(6*7)' }), OFFLINE)
  assert.equal(ok.ok, true)
  assert.ok(ok.content.includes('42'), `应包含 42：${ok.content}`)

  const bad = await runTool('run_python', JSON.stringify({ code: 'print(1/0)' }), OFFLINE)
  assert.equal(bad.ok, false)
  assert.ok(/ZeroDivisionError|divide by zero/.test(bad.content), `应包含错误原因：${bad.content}`)

  const noOutput = await runTool('run_python', JSON.stringify({ code: 'x = 1' }), OFFLINE)
  assert.equal(noOutput.ok, true)
  assert.ok(noOutput.content.includes('print'), `应提示需要 print：${noOutput.content}`)
})

// ─────────────────────────── 源码级兜底 ───────────────────────────

test('🔴 工具实现里不得出现 eval / new Function（兜底防线）', () => {
  // ⚠️ 这条是**兜底**：行为断言已经证明「恶意输入不会被执行」，
  // 但源码断言能挡住「有人为了省事换回 eval」这种回退 —— 那时行为断言
  // 也会红，不过报错会指向一个具体用例，不如这条直观。
  //
  // ⚠️ 测试产物是 **ESM 包**，`require` 不可用（esbuild 会翻成 `__require`
  // 并在运行时抛「Dynamic require ... is not supported」）。用 createRequire。
  const nodeRequire = createRequire(import.meta.url)
  const { readFileSync } = nodeRequire('node:fs') as typeof import('node:fs')
  const code = readFileSync('src/chat/tools.ts', 'utf8')
  // 剥掉注释再判（本项目注释里会引用危险写法作为反例）
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/\beval\s*\(/.test(stripped), false, '工具实现不得调用 eval')
  assert.equal(/new\s+Function\s*\(/.test(stripped), false, '工具实现不得用 new Function')
})
test('🔴 random_number 跨度超过 2^32 必须报错（不得死循环），恰为 2^32 必须可用', async () => {
  // span = 2^32 + 1：拒绝采样上限会算成 0，原实现确定性死循环
  const tooWide = await runTool(
    'random_number',
    JSON.stringify({ min: 0, max: 4294967296, count: 1 }),
    OFFLINE,
  )
  assert.equal(tooWide.ok, false, '跨度超过 2^32 必须明确报错')
  assert.match(tooWide.content, /范围过大/)

  // span 恰为 2^32：32 位采样源正好覆盖全部取值，必须正常返回
  const exact = await runTool(
    'random_number',
    JSON.stringify({ min: 0, max: 4294967295, count: 20 }),
    OFFLINE,
  )
  assert.equal(exact.ok, true, '跨度恰为 2^32 时应可用')
  const parsed = JSON.parse(exact.content) as { values: number[] }
  assert.equal(parsed.values.length, 20)
  for (const v of parsed.values) {
    assert.ok(Number.isInteger(v) && v >= 0 && v <= 4294967295, `值应在区间内：${v}`)
  }
})
