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
import { runPython } from '../src/chat/python.ts'

/** 测试环境的工具上下文：**禁止出站**（单测不该打真实网络）。 */
const OFFLINE = { model: 'test/model', allowNetwork: false }

// ─────────────────────────── 工具表 ───────────────────────────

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
    assert.throws(
      () => evalArithmetic(payload),
      undefined,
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

// ─────────────────────────── Python 子集 ───────────────────────────

/**
 * `run_python` 是唯一「执行任意代码」的工具，故测试必须覆盖：
 * 能算对（否则工具没意义）+ 挡得住（否则它是后门）。
 *
 * ⚠️ 这个解释器**不是在真 Python 上加限制**，而是只实现语言本身：
 * 值域里只有 number/string/boolean/null/数组/Map，**宿主对象绝不进入**。
 * 所以「Python 代码碰到 JS 对象」这条路物理上不存在 —— 不需要靠过滤名字。
 */
test('Python：基础语法与语义正确', () => {
  const cases: Array<[string, string]> = [
    ['print(1+2)', '3\n'],
    ['print("abc".upper())', 'ABC\n'],
    ['xs=[1,2,3]\nfor x in xs:\n    print(x*2)', '2\n4\n6\n'],
    ['def f(n):\n    return n*3\nprint(f(4))', '12\n'],
    ['def f(n):\n    if n<=1:\n        return 1\n    return n*f(n-1)\nprint(f(5))', '120\n'],
    ['for a,b in [[1,2],[3,4]]:\n    print(a+b)', '3\n7\n'],
    ['x=5\nif x>10:\n    print("big")\nelif x>3:\n    print("mid")\nelse:\n    print("small")', 'mid\n'],
    ['i=0\nwhile True:\n    i+=1\n    if i>3:\n        break\nprint(i)', '4\n'],
    ['d={"a":1}\nd["b"]=2\nprint(d["a"], d.get("c",99))', '1 99\n'],
    ['n=7\nprint(f"值是{n}")', '值是7\n'],
    ['print(sum(range(5)))', '10\n'],
    ['xs=[1,2,3,4,5]\nprint(xs[1:3])', '[2, 3]\n'],
    ['print(sorted([3,1,2]))', '[1, 2, 3]\n'],
    ['print("-".join(["a","b"]))', 'a-b\n'],
    ['for i,v in enumerate(["a","b"]):\n    print(i,v)', '0 a\n1 b\n'],

    // ── 推导式 / lambda / 三元（第一版缺失，模型实际踩到） ──
    ['print([x*2 for x in range(3)])', '[0, 2, 4]\n'],
    ['print([x for x in range(6) if x%2==0])', '[0, 2, 4]\n'],
    ['print({str(i): i*i for i in range(3)})', "{'0': 0, '1': 1, '2': 4}\n"],
    ['x=5\nprint("big" if x>3 else "small")', 'big\n'],
    ['f = lambda x: x*2\nprint(f(3))', '6\n'],
    ['print(sorted(["bb","a"], key=len))', "['a', 'bb']\n"],

    // ── 元组 / 多重比较 / 解包 ──
    ['def f():\n    return 1, 2\na, b = f()\nprint(a, b)', '1 2\n'],
    ['a, b = 1, 2\nprint(a, b)', '1 2\n'],
    ['print(1 < 2 < 3)', 'True\n'],
    ['print(1 < 2 > 5)', 'False\n'],

    // ── f-string 格式说明符 ──
    ['x=3.14159\nprint(f"{x:.2f}")', '3.14\n'],
    ['print(f"{42:>5}|")', '   42|\n'],

    // ── try/except 与循环 else ──
    ['try:\n    print(1/0)\nexcept:\n    print("caught")', 'caught\n'],
    ['for i in []:\n    pass\nelse:\n    print("no break")', 'no break\n'],
    // ⚠️ break 必须**跳过** else（Python 语义，写错会表现为「else 永远执行」）
    ['for i in [1]:\n    break\nelse:\n    print("no break")', ''],

    // ── 多行字面量（括号内换行不结束语句） ──
    ['items = [\n    ("a", 1),\n    ("b", 2),\n]\nprint(items)', "[('a', 1), ('b', 2)]\n"],
    ['print(\n  1,\n  2\n)', '1 2\n'],

    // ── 生成器表达式（作为函数唯一参数） ──
    ['print(sum(x*x for x in [1,2,3]))', '14\n'],
    ['print(max(len(w) for w in ["ab","cde"]))', '3\n'],

    // ── 元组作 dict 键（DP 记忆化标准写法） ──
    ['m = {}\nm[(1, 2)] = 5\nprint(m[(1, 2)])', '5\n'],
    // ⚠️ 键编码必须无歧义：`(1,23)` 与 `(12,3)` 不能撞成同一个键
    ['m = {}\nm[(1, 23)] = "a"\nm[(12, 3)] = "b"\nprint(m[(1, 23)], m[(12, 3)])', 'a b\n'],

    // ── 列表字典序比较（在候选里取最优） ──
    ['print([1, 2] < [1, 3])', 'True\n'],
    ['print([2, 0] > [1, 9])', 'True\n'],
    // ⚠️ 前缀规则：短的小
    ['print([1, 2] < [1, 2, 3])', 'True\n'],

    // ── 分号分隔（模型写单行代码时很常用） ──
    ['a=1; b=2; print(a+b)', '3\n'],
    ['if True: a=1; print(a)', '1\n'],
    ['if True:\n    a=1; b=2\n    print(a+b)', '3\n'],

    // ── 嵌套推导式 / 集合（第二轮补齐，模型实际踩到） ──
    // ⚠️ 元组必须渲染成 `('a', 1)` 而不是 `['a', 1]` —— 后者看起来像嵌套列表
    ['print([(x, y) for x in "ab" for y in (1, 2)])', "[('a', 1), ('a', 2), ('b', 1), ('b', 2)]\n"],
    ['print({n % 3 for n in [1, 2, 3, 4]})', '{1, 2, 0}\n'],

    // ── try/except as / else / finally ──
    ['try:\n    x = int("abc")\nexcept ValueError as e:\n    print("err:", e)', "err: 不能把 'abc' 转成整数\n"],
    ['try:\n    x = 1\nexcept:\n    pass\nelse:\n    print("ok")', 'ok\n'],
    ['print(type(1).__name__)', 'int\n'],

    // ── f-string 更多格式 ──
    ['print(f"{0.000123:.2e}")', '1.23e-4\n'],
    ['print(f"{1234567:,}")', '1,234,567\n'],
    ['print(f"{0.925:.0%}")', '93%\n'],

    // ── 字典解包（模型合并字典的高频写法） ──
    ['a={"x":1}\nprint({**a,"y":2})', "{'x': 1, 'y': 2}\n"],
    // ⚠️ 后面的必须覆盖前面的（Python 语义）
    ['a={"x":1}\nprint({**a,"x":9})', "{'x': 9}\n"],
  ]
  for (const [code, expected] of cases) {
    const result = runPython(code)
    assert.equal(result.ok, true, `代码执行失败：${code}\n${result.error ?? ''}`)
    assert.equal(result.output, expected, `输出不符：${code}`)
  }
})

/**
 * ⚠️ dict 的内部键编码**不能泄漏到输出**。
 *
 * 真实的 bug（2026-12-11 自测发现）：`print({"a":1})` 输出 `{'s:a': 1}` ——
 * 内部用 `s:` 前缀标记字符串键，直接打印就把它泄漏了，看起来像数据被改了。
 */
test('Python：dict 输出不得泄漏内部键编码', () => {
  const result = runPython('print({"a": 1, "b": 2})')
  assert.equal(result.ok, true)
  assert.equal(result.output, "{'a': 1, 'b': 2}\n")
  assert.equal(result.output.includes('s:'), false, '内部编码泄漏到输出')
  assert.equal(result.output.includes('n:'), false, '内部编码泄漏到输出')
})

test('🔴 Python：import / class / with 必须在解析阶段就被拒绝', () => {
  /*
   * ⚠️ `import` 是整个沙箱模型的基石：没有 import 就没有 os/sys/socket。
   *
   * ⚠️ 这个列表**不含 `try`** —— 第二轮实现已经支持 try/except/finally，
   * 把它留在「必须拒绝」里会让测试断言一个早已改变的行为（我第一版就漏改了）。
   */
  for (const [code, keyword] of [
    ['import os', 'import'],
    ['from os import path', 'import'],
    ['class A: pass', 'class'],
    ['with open("x") as f:\n    pass', 'with'],
  ] as Array<[string, string]>) {
    const result = runPython(code)
    assert.equal(result.ok, false, `${keyword} 应被拒绝：${code}`)
    assert.ok(
      String(result.error).includes(keyword),
      `错误信息应提到 ${keyword}：${result.error}`,
    )
  }
  /*
   * 拒绝 import 时**必须告诉模型「这些函数是内置的」** ——
   * 否则它会换个写法再试一轮，白白多一次工具调用。
   */
  const importError = runPython('import math').error ?? ''
  assert.ok(importError.includes('内置'), `import 报错应提示内置函数可用：${importError}`)
})

test('🔴 Python：死循环与无限递归必须被步数/深度上限拦住', () => {
  const loop = runPython('while True:\n    pass')
  assert.equal(loop.ok, false)
  assert.ok(String(loop.error).includes('步数'), `死循环应被步数上限拦住：${loop.error}`)

  const recursion = runPython('def f(n):\n    return f(n+1)\nprint(f(0))')
  assert.equal(recursion.ok, false)
  assert.ok(String(recursion.error).includes('嵌套'), `无限递归应被深度上限拦住：${recursion.error}`)
})

test('⚠️ Python：运行期错误要带行号，且不吞掉已产生的输出', () => {
  const result = runPython('print("before")\nprint(1/0)')
  assert.equal(result.ok, false)
  assert.ok(String(result.error).includes('除以零'), `应报除以零：${result.error}`)
  assert.ok(String(result.error).includes('第 2 行'), `应带行号：${result.error}`)
  // ⚠️ 已经打印的内容必须保留 —— 否则用户无法定位「跑到哪一步炸的」
  assert.equal(result.output, 'before\n', '崩溃前的输出必须保留')
})

test('⚠️ Python：代码长度与源码上限生效', () => {
  assert.equal(runPython('').ok, false, '空代码应拒绝')
  assert.equal(runPython('x'.repeat(30_000)).ok, false, '超长代码应拒绝')
})

test('⚠️ Python：没有 print 时如实说明（不假装有输出）', () => {
  const result = runPython('x = 1 + 1')
  assert.equal(result.ok, true)
  assert.equal(result.output, '', '不该自动打印表达式值')
})

test('⚠️ run_python 工具：失败时把错误与部分输出一起返回', async () => {
  const ok = await runTool('run_python', JSON.stringify({ code: 'print(6*7)' }), OFFLINE)
  assert.equal(ok.ok, true)
  assert.ok(ok.content.includes('42'), `应包含 42：${ok.content}`)

  const bad = await runTool('run_python', JSON.stringify({ code: 'print(1/0)' }), OFFLINE)
  assert.equal(bad.ok, false)
  assert.ok(bad.content.includes('除以零'), `应包含错误原因：${bad.content}`)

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