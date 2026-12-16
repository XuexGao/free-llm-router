/**
 * 服务端工具（function calling）执行器。
 *
 * ## 为什么现在跑在 Worker 里
 *
 * 原先工具在浏览器里执行，理由是「安全边界」。但那个方案有一个真实缺陷：
 * **工具越多、越有用，就越需要服务端能力**（HTTP 抓取、DNS 解析、时间库…），
 * 而浏览器侧拿不到这些。用户要求「工具支持多一点、在 Worker 里运行」。
 *
 * ⇒ 这里按**能力分级**重做：每个工具显式声明它需要什么，执行前逐项校验。
 * 安全边界从「物理隔离」变成「显式白名单 + 参数校验」——
 * 后者的强度取决于有几道闸，故下面每一道都写清理由。
 *
 * ## 安全闸门（按顺序，任何一道不放行就拒绝）
 *
 * 1. **工具名白名单**：只查表，绝不动态分派。
 * 2. **参数 schema 校验**：类型、必填、长度、数值范围。
 * 3. **SSRF 防护**（`http_get`）：见 {@link isPublicHttpUrl}。
 * 4. **体积与超时**：所有网络/文本操作都有硬上限。
 * 5. **结果脱敏**：不把内部主机名、IP、凭据放进结果（结果会进模型上下文）。
 *
 * ⚠️ 这个文件**不 import 任何 `providers/` 或 `pool/` 模块**：
 * 工具绝不能触碰账号池与凭据。它只依赖纯标准 API。
 */

import { runMicroPython } from './micropython.js'

/** 工具执行环境（把可变行为显式传入，便于单测）。 */
export interface ToolEnv {
  /** 当前模型名（部分工具会回显它）。 */
  model: string
  /** 允许发起出站请求（`http_get` 用；测试里设 false）。 */
  allowNetwork: boolean
  /** 本服务自身域名（http_get 禁止回打自身；由请求 Host 推导，不硬编码）。 */
  selfHost?: string
}

/** 工具执行结果。 */
export interface ToolOutcome {
  ok: boolean
  /** 喂回模型的内容（**永远是字符串**）。失败时是错误说明。 */
  content: string
  /** 给 UI 的简短摘要（可选）。 */
  summary?: string
}

/* ─────────────────────────── 上限常量 ─────────────────────────── */

/** 工具结果最大字符数（结果会进下一轮上下文，无限长等于烧 token）。 */
const MAX_RESULT_CHARS = 8000
/** 出站请求超时（ms）。 */
const FETCH_TIMEOUT_MS = 10_000
/** 出站响应体最大字节数。 */
const MAX_FETCH_BYTES = 256 * 1024
/** 单次最多跟随的重定向次数（自己跟随，不用 `redirect: 'follow'`）。 */
const MAX_REDIRECTS = 3

/* ─────────────────────────── SSRF 防护 ─────────────────────────── */

/**
 * 判断一个主机名是否**明确指向内网 / 保留地址**。
 *
 * ## 为什么这是必须的第一道闸
 *
 * `http_get` 让**模型**决定请求哪个 URL。不设防的话，一句
 * 「帮我访问 http://169.254.169.254/latest/meta-data/」就能让 Worker
 * 读取云元数据端点（这是 SSRF 的经典目标）。同理
 * `http://localhost:8787/admin/accounts` 能打本服务自己的管理接口。
 *
 * ## 判据必须覆盖的形态（逐条都遇到过真实绕过）
 *
 * | 形态 | 例子 | 为什么单独判 |
 * |---|---|---|
 * | 十进制 IP | `2130706433` | 等于 127.0.0.1，但字符串里没有「127」 |
 * | 八进制/十六进制 | `0x7f000001`、`0177.0.0.1` | 同上 |
 * | IPv6 环回/映射 | `::1`、`::ffff:127.0.0.1` | `URL` 会归一成 `[::1]` |
 * | 点结尾 | `localhost.` | DNS 允许末尾点，等价于 `localhost` |
 * | 大小写/尾点混合 | `LOCALHOST.` | 归一化后判 |
 *
 * ## ⚠️ 平台限制：**DNS 层无法在本运行时验证**（必须如实声明）
 *
 * Workers 的 `fetch` **自行解析 DNS**，我们拿不到「这次连接实际连到了哪个 IP」：
 * - 无法在解析后再判私有网段（没有 `dns.lookup` 这类 API 可用于预解析 + 固定 IP）；
 * - 无法防御 **DNS rebinding**（解析时返回公网、连接时改指内网）；
 * - 因此「任意域名解析到 127.0.0.1 / 10.x」这类攻击，**本实现挡不住**。
 *
 * ⇒ 本函数只做**字面量**层面的判定（IP 形态 + 已知内部域名 + 常见
 *   DNS 通配服务），并对**无法验证的部分如实记录**，不声称已完全解决。
 *
 * 已额外拦截的「解析到内网」常见载体（它们本身就是 DNS 通配服务，
 * 攻击者常用 `169.254.169.254.sslip.io` 这种写法绕过纯 IP 判定）：
 * `nip.io` / `sslip.io` / `xip.io` / `localtest.me` / `lvh.me` / `vcap.me` / `traefik.me`。
 *
 * ⚠️ 代价：合法内网用途不可用 —— 对这个产品而言那是正确的取舍。
 */
export function isBlockedHost(rawHost: string): { blocked: boolean; reason?: string } {
  // 归一化：URL 已做过大小写归一，这里只去末尾点与方括号
  const host = rawHost.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (host === '') return { blocked: true, reason: '空主机名' }

  // ── 本地名 ──
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { blocked: true, reason: '禁止访问本机（localhost）' }
  }
  if (host === 'metadata' || host === 'metadata.google.internal' || host.endsWith('.internal')) {
    return { blocked: true, reason: '禁止访问云元数据 / 内部域名' }
  }
  /*
   * 保留域名（RFC 6761/8375）：这些名字**按规范不该出现在公网 DNS**，
   * 但一旦客户端配了本地解析器就会指向内网或本机。
   */
  if (host === 'local' || host.endsWith('.local')
    || host === 'home.arpa' || host.endsWith('.home.arpa')
    || host.endsWith('.lan') || host.endsWith('.intranet')) {
    return { blocked: true, reason: '禁止访问保留的本地域名' }
  }
  /*
   * 🔴 **DNS 通配服务**：把 IP 直接编进子域（`169.254.169.254.sslip.io`
   * 会解析到 169.254.169.254）。这是绕过「纯 IP 字面量判定」最常见的写法。
   *
   * ⚠️ 这不是穷举 —— 攻击者可以自建 DNS 指向内网，而 Workers 无法在
   * 连接前验证解析结果（见文件头的平台限制说明）。这里只覆盖
   * 「公开可用、随手能拼」的那几个，抬高门槛但不假装已经解决。
   */
  const DNS_WILDCARD_SUFFIXES = [
    'nip.io', 'sslip.io', 'xip.io', 'localtest.me', 'lvh.me', 'vcap.me', 'traefik.me',
  ] as const
  for (const suffix of DNS_WILDCARD_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return { blocked: true, reason: `禁止访问 DNS 通配服务（${suffix} 可解析到内网）` }
    }
  }

  // ── 十进制 / 十六进制 / 八进制形式的主机名 ──
  // 例：`2130706433`（127.0.0.1）、`0x7f000001`、`0177`（八进制 127）
  if (/^(0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(host)) {
    return { blocked: true, reason: '禁止使用非点分十进制的主机表示' }
  }
  /*
   * ⚠️ 混合形态只拦「**确实**含八进制/十六进制段」的地址。
   *
   * 第一版这里写的是 `^(0x…|0\d+|\d+)(\.(0x…|0\d+|\d+)){1,3}$` ——
   * 那个正则把**所有**点分 IPv4 都匹配上了（`8.8.8.8` 的每一段都是 `\d+`），
   * 于是公网 IP 被一起拦掉。症状是「所有 URL 抓取都报『禁止使用非点分十进制』」。
   *
   * ⇒ 判据改成「分段判断，且**至少一段**是 0x/前导零」。
   */
  const segments = host.split('.')
  if (segments.length >= 2 && segments.every((s) => /^(0x[0-9a-f]+|\d+)$/i.test(s))) {
    if (segments.some((s) => /^0x/i.test(s) || /^0\d+$/.test(s))) {
      return { blocked: true, reason: '禁止使用非点分十进制的主机表示' }
    }
  }

  // ── IPv4 字面量 ──
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 !== null) {
    const parts = [v4[1], v4[2], v4[3], v4[4]].map((p) => Number(p))
    if (parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
      return { blocked: true, reason: '非法 IPv4 地址' }
    }
    const [a, b] = parts as [number, number, number, number]
    // 环回 127/8、私有 10/8 / 172.16/12 / 192.168/16、链路本地 169.254/16、
    // 保留 0/8、CGNAT 100.64/10、组播/保留 224/4 与 240/4
    if (a === 0) return { blocked: true, reason: '禁止访问 0.0.0.0/8' }
    if (a === 127) return { blocked: true, reason: '禁止访问回环地址' }
    if (a === 10) return { blocked: true, reason: '禁止访问私有网段 10/8' }
    if (a === 172 && b >= 16 && b <= 31) return { blocked: true, reason: '禁止访问私有网段 172.16/12' }
    if (a === 192 && b === 168) return { blocked: true, reason: '禁止访问私有网段 192.168/16' }
    if (a === 169 && b === 254) return { blocked: true, reason: '禁止访问链路本地 / 云元数据 169.254/16' }
    if (a === 100 && b >= 64 && b <= 127) return { blocked: true, reason: '禁止访问 CGNAT 100.64/10' }
    if (a >= 224) return { blocked: true, reason: '禁止访问组播 / 保留网段' }
    return { blocked: false }
  }

  // ── IPv6 字面量 ──
  if (host.includes(':')) {
    return isBlockedIpv6(host)
  }

  // 其余是普通域名：放行（真正的私网域名在上面已被 `.internal` 拦掉）
  return { blocked: false }
}

/**
 * 把 IPv6 字面量解成 16 字节（不依赖系统解析器）。
 *
 * 支持：`::` 压缩、尾部点分 IPv4（`::ffff:127.0.0.1`）。
 * @returns 16 字节；解析失败返回 `undefined`（调用方按「可疑」处理）
 */
function parseIpv6ToBytes(host: string): Uint8Array | undefined {
  const text = host.replace(/^\[/, '').replace(/\]$/, '').replace(/%.*$/, '').toLowerCase()
  if (text === '') return undefined

  // 尾部点分 IPv4（`::ffff:1.2.3.4`）先换成两个 hex 组，统一按组处理
  let normalized = text
  const lastColon = normalized.lastIndexOf(':')
  if (lastColon >= 0 && normalized.slice(lastColon + 1).includes('.')) {
    const v4 = normalized.slice(lastColon + 1)
    const parts = v4.split('.')
    if (parts.length !== 4) return undefined
    const nums = parts.map((p) => Number(p))
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined
    const [a = 0, b = 0, c = 0, d = 0] = nums
    normalized = `${normalized.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return undefined
  const head = halves[0] === undefined || halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== undefined && halves[1] !== '' ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return undefined
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail]

  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i += 1) {
    const value = Number.parseInt(groups[i] ?? '', 16)
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined
    bytes[i * 2] = (value >> 8) & 0xff
    bytes[i * 2 + 1] = value & 0xff
  }
  return bytes
}

/** 从 16 字节里取出「内嵌的 IPv4」（若有）并交给 IPv4 规则判一次。 */
function embeddedIpv4(bytes: Uint8Array): string | undefined {
  const b = (i: number): number => bytes[i] ?? 0
  const asDotted = (offset: number): string => `${b(offset)}.${b(offset + 1)}.${b(offset + 2)}.${b(offset + 3)}`
  const prefixIs = (prefix: readonly number[], offset = 0): boolean =>
    prefix.every((value, index) => b(offset + index) === value)

  // IPv4-mapped `::ffff:0:0/96`（**这是最常被用来绕过的形态**）
  if (prefixIs([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff])) return asDotted(12)
  // IPv4-compatible `::/96`（`::127.0.0.1`，已废弃但上游仍认）
  if (prefixIs([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])) {
    // 排除 `::` 与 `::1`（它们由环回规则处理）
    if (!(prefixIs([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))) {
      const tail = [b(12), b(13), b(14), b(15)]
      if (tail.some((v) => v !== 0) && !(b(12) === 0 && b(13) === 0 && b(14) === 0 && b(15) === 1)) {
        return asDotted(12)
      }
    }
  }
  // NAT64 `64:ff9b::/96`
  if (prefixIs([0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) return asDotted(12)
  // 6to4 `2002::/16` —— 内嵌 IPv4 在 bit 16..48
  if (prefixIs([0x20, 0x02])) return asDotted(2)
  return undefined
}

/**
 * IPv6 地址判定。
 *
 * ## 🔴 为什么不能用字符串正则（真实缺陷，2026-12-13，安全审计 P1）
 *
 * 原实现只认「尾部点分 IPv4」：
 * ```ts
 * const mapped = /(?:::ffff:)?(\d{1,3}\.){3}\d{1,3}$/i.exec(host)
 * ```
 * 而 WHATWG `URL` 会把 `http://[::ffff:169.254.169.254]/` 归一成
 * **`[::ffff:a9fe:a9fe]`**（点分变十六进制）⇒ 正则不匹配 ⇒ **放行**。
 * 同一路径覆盖 `[::ffff:127.0.0.1]`、`[64:ff9b::a9fe:a9fe]`（NAT64）、
 * `[2002:a9fe:a9fe::]`（6to4）—— 全是「用 IPv6 语法写内网 IPv4」。
 *
 * ⇒ 正确做法是**解成 128 位再判**，而不是匹配字符串。
 */
function isBlockedIpv6(host: string): { blocked: boolean; reason?: string } {
  const bytes = parseIpv6ToBytes(host)
  if (bytes === undefined) {
    // 解析不了 ⇒ 保守拒绝（宁可挡住一个奇怪地址，也不要放过内网）
    return { blocked: true, reason: `无法解析的 IPv6 地址：${host.slice(0, 60)}` }
  }
  const b = (i: number): number => bytes[i] ?? 0

  // 未指定 `::`
  if (bytes.every((v) => v === 0)) return { blocked: true, reason: '禁止访问 IPv6 未指定地址' }
  // 环回 `::1`
  if (bytes.slice(0, 15).every((v) => v === 0) && b(15) === 1) {
    return { blocked: true, reason: '禁止访问 IPv6 环回地址' }
  }
  // 唯一本地 `fc00::/7`
  if ((b(0) & 0xfe) === 0xfc) return { blocked: true, reason: '禁止访问 IPv6 唯一本地地址' }
  // 链路本地 `fe80::/10`
  if (b(0) === 0xfe && (b(1) & 0xc0) === 0x80) return { blocked: true, reason: '禁止访问 IPv6 链路本地地址' }
  // 组播 `ff00::/8`
  if (b(0) === 0xff) return { blocked: true, reason: '禁止访问 IPv6 组播地址' }
  // 文档/保留 `2001:db8::/32`
  if (b(0) === 0x20 && b(1) === 0x01 && b(2) === 0x0d && b(3) === 0xb8) {
    return { blocked: true, reason: '禁止访问 IPv6 文档保留段' }
  }

  // 内嵌 IPv4（映射 / 兼容 / NAT64 / 6to4）：还原后走 IPv4 规则
  const v4 = embeddedIpv4(bytes)
  if (v4 !== undefined) return isBlockedHost(v4)

  return { blocked: false }
}

/** 校验一个 URL 是否允许被 `http_get` 访问。 */
export function isAllowedFetchUrl(
  raw: string,
  selfHost?: string,
): { allowed: boolean; reason?: string } {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { allowed: false, reason: `不是合法的 URL：${raw.slice(0, 120)}` }
  }
  // ⚠️ 只允许 http/https：`file:` / `data:` / `ftp:` 都不该由模型触发
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { allowed: false, reason: `只允许 http/https，收到 ${url.protocol}` }
  }
  // URL 里嵌凭据（userinfo）一律拒：它会进模型上下文/日志，且是 SSRF 混淆载体
  if (url.username !== '' || url.password !== '') {
    return { allowed: false, reason: '禁止在 URL 中携带用户名/密码（userinfo）' }
  }
  // 只允许标准端口：非标准端口是内网服务扫描的典型形态。
  // URL 会把默认端口归一掉，故显式写 :443/:80 也能通过。
  if (url.port !== '' && url.port !== '80' && url.port !== '443') {
    return { allowed: false, reason: `只允许 80/443 端口，收到 ${url.port}` }
  }
  // 禁止回打自身域名（借工具打自己的管理面/网关）；域名由请求 Host 推导
  const normalize = (h: string): string => h.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase()
  if (selfHost !== undefined && selfHost !== '' && normalize(url.hostname) === normalize(selfHost)) {
    return { allowed: false, reason: '禁止访问本服务自身域名' }
  }
  const verdict = isBlockedHost(url.hostname)
  if (verdict.blocked) return { allowed: false, reason: verdict.reason ?? '主机被禁止' }
  return { allowed: true }
}

/* ─────────────────────────── 工具实现 ─────────────────────────── */

/** 把任意值安全地转成字符串（工具结果永远是字符串）。 */
function stringify(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 截断到上限并标注。 */
function clip(text: string, limit = MAX_RESULT_CHARS): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（结果已截断，原长 ${text.length} 字符）`
}

/** 取一个必需的字符串参数。 */
function requireString(args: Record<string, unknown>, key: string, maxLen = 4000): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`缺少必需参数 \`${key}\`（非空字符串）`)
  }
  if (value.length > maxLen) throw new Error(`参数 \`${key}\` 过长（上限 ${maxLen} 字符）`)
  return value
}

/** 取一个可选的数字参数。 */
function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) throw new Error(`参数 \`${key}\` 必须是数字`)
  return Math.min(max, Math.max(min, n))
}

/** 取一个可选的布尔参数。 */
function optionalBoolean(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error(`参数 \`${key}\` 必须是布尔值`)
}

/**
 * 安全求值算术表达式（**不用 eval / Function**）。
 *
 * 与浏览器版的解析器同一份逻辑，但现在跑在 Worker 里 ——
 * 服务端更不能有 `eval`：那等于把「模型输出」直接变成「服务端代码执行」。
 */
export function evalArithmetic(input: string): number {
  const src = String(input ?? '')
  if (src.length === 0 || src.length > 200) throw new Error('表达式为空或过长')
  if (!/^[\d\s+\-*/%^().,a-z]+$/i.test(src)) throw new Error('表达式含不允许的字符')

  const ALLOWED = new Set(['sqrt', 'abs', 'round', 'floor', 'ceil', 'min', 'max', 'pow'])
  let masked = src
  for (const fn of ALLOWED) masked = masked.replace(new RegExp(`\\b${fn}\\b`, 'gi'), '0')
  if (/[a-z]/i.test(masked)) throw new Error('表达式含未知标识符')

  let pos = 0
  const skip = (): void => { while (pos < src.length && /\s/.test(src[pos] ?? '')) pos += 1 }

  const applyFn = (name: string, values: number[]): number => {
    const n = values[0] ?? 0
    switch (name) {
      case 'sqrt': return Math.sqrt(n)
      case 'abs': return Math.abs(n)
      case 'round': return Math.round(n)
      case 'floor': return Math.floor(n)
      case 'ceil': return Math.ceil(n)
      case 'pow': return Math.pow(n, values[1] ?? 0)
      case 'min': return Math.min(...values)
      case 'max': return Math.max(...values)
      default: throw new Error(`未知函数 ${name}`)
    }
  }

  const parseFactor = (): number => {
    skip()
    if (pos >= src.length) throw new Error('表达式意外结束')
    const ch = src[pos] as string
    if (ch === '-') { pos += 1; return -parseFactor() }
    if (ch === '+') { pos += 1; return parseFactor() }
    if (ch === '(') {
      pos += 1
      const value = parseExpr()
      skip()
      if (src[pos] !== ')') throw new Error('括号不匹配')
      pos += 1
      return value
    }
    const fnMatch = /^[a-z]+/i.exec(src.slice(pos))
    if (fnMatch !== null) {
      const name = fnMatch[0].toLowerCase()
      if (!ALLOWED.has(name)) throw new Error(`未知函数 ${name}`)
      pos += fnMatch[0].length
      skip()
      if (src[pos] !== '(') throw new Error(`${name} 后缺少括号`)
      pos += 1
      const values: number[] = []
      skip()
      if (src[pos] !== ')') {
        for (;;) {
          values.push(parseExpr())
          skip()
          if (src[pos] === ',') { pos += 1; continue }
          break
        }
      }
      skip()
      if (src[pos] !== ')') throw new Error('函数调用括号不匹配')
      pos += 1
      return applyFn(name, values)
    }
    const numMatch = /^\d+(\.\d+)?/.exec(src.slice(pos))
    if (numMatch === null) throw new Error(`无法解析：${src.slice(pos, pos + 10)}`)
    pos += numMatch[0].length
    return Number(numMatch[0])
  }

  const parsePower = (): number => {
    const base = parseFactor()
    skip()
    if (src[pos] === '^') { pos += 1; return Math.pow(base, parsePower()) }
    return base
  }

  const parseTerm = (): number => {
    let value = parsePower()
    for (;;) {
      skip()
      const op = src[pos]
      if (op !== '*' && op !== '/' && op !== '%') return value
      pos += 1
      const rhs = parsePower()
      if (op === '*') value *= rhs
      else if (op === '/') {
        if (rhs === 0) throw new Error('除以零')
        value /= rhs
      } else {
        if (rhs === 0) throw new Error('对零取模')
        value %= rhs
      }
    }
  }

  function parseExpr(): number {
    let value = parseTerm()
    for (;;) {
      skip()
      const op = src[pos]
      if (op !== '+' && op !== '-') return value
      pos += 1
      const rhs = parseTerm()
      value = op === '+' ? value + rhs : value - rhs
    }
  }

  const result = parseExpr()
  skip()
  if (pos !== src.length) throw new Error(`表达式有剩余部分：${src.slice(pos)}`)
  if (!Number.isFinite(result)) throw new Error('结果不是有限数')
  return result
}

/**
 * `http_get`：抓取一个公网 URL 并返回正文。
 *
 * ⚠️ 自己跟随重定向（不用 `redirect: 'follow'`）：`follow` 会**绕过我们
 * 对每一跳的校验** —— 一个公网 URL 可以 302 到 `http://169.254.169.254/`。
 */
async function httpGet(url: string, maxBytes: number, env: ToolEnv): Promise<ToolOutcome> {
  if (!env.allowNetwork) {
    return { ok: false, content: '当前环境禁止发起出站请求' }
  }
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const verdict = isAllowedFetchUrl(current, env.selfHost)
    if (!verdict.allowed) {
      return { ok: false, content: `拒绝访问 ${current}：${verdict.reason ?? '被安全策略拦截'}` }
    }
    let response: Response
    try {
      response = await fetch(current, {
        method: 'GET',
        // ⚠️ `redirect: 'manual'` 是**必须**的：见函数注释
        redirect: 'manual',
        headers: {
          // 带一个可识别的 UA，便于对方站点归因（不要伪装成浏览器）
          'user-agent': 'free-llm-router/chat tool (+https://github.com/XuexGao/free-llm-router)',
          accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, content: `请求失败：${message.slice(0, 200)}` }
    }

    // 3xx：自己校验下一跳
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location === null || location === '') {
        return { ok: false, content: `HTTP ${response.status} 但没有 Location 头` }
      }
      // 相对跳转要先解析成绝对地址
      let next: string
      try {
        next = new URL(location, current).href
      } catch {
        return { ok: false, content: `重定向地址非法：${location.slice(0, 120)}` }
      }
      // 取消重定向响应体，避免连接泄漏（下一跳已校验，见循环头）
      try { await response.body?.cancel() } catch { /* 已关闭 */ }
      current = next
      continue
    }

    // 读正文（有字节上限，逐块截断）
    const capped = await readCapped(response, maxBytes)
    const contentType = response.headers.get('content-type') ?? '(未知)'
    const payload = clip(stringify({
      url: current,
      status: response.status,
      contentType,
      bodyLength: capped.text.length,
      bodyBytes: capped.bytes,
      ...(capped.truncated ? { truncated: true } : {}),
      body: capped.text,
    }))
    return {
      ok: response.ok,
      content: payload,
      summary: `GET ${current} → ${response.status}`,
    }
  }
  return { ok: false, content: `重定向超过 ${MAX_REDIRECTS} 次，已放弃` }
}

/**
 * 读响应体，最多 `limit` 字节。
 *
 * ⚠️ 必须**追加前截断**：旧实现先整块 decode 追加、再判上限，
 * 一个超大 chunk（上游可发数 MB 单帧）会先吃满内存才被发现。
 */
async function readCapped(
  response: Response,
  limit: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (response.body === null) return { text: '', bytes: 0, truncated: false }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false })
  let out = ''
  let received = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined || value.length === 0) continue
      const remaining = limit - received
      if (remaining <= 0) { truncated = true; break }
      const slice = value.length > remaining ? value.subarray(0, remaining) : value
      if (slice.length < value.length) truncated = true
      received += slice.length
      out += decoder.decode(slice, { stream: true })
      if (truncated || received >= limit) {
        if (received >= limit) truncated = truncated || value.length > slice.length
        break
      }
    }
    out += decoder.decode()
  } catch {
    // 读中断：返回已读到的部分（比丢掉整段更有用），由上层标注
  } finally {
    // ⚠️ 只读了一部分时必须取消，否则连接泄漏
    try { await reader.cancel() } catch { /* 已关闭 */ }
  }
  return { text: out, bytes: received, truncated }
}


/**
 * 正则灾难性回溯的**启发式**防护（PR3）。
 *
 * ⚠️ JS 正则在当前线程同步执行，**无法真中断**：一旦开始回溯，
 * 任何超时机制都救不回来（Worker CPU 上限会整请求掐掉）。
 * 故只能事前拦截明显病态的形状 + 限制文本长度，把爆炸半径压小；
 * 这不是完备证明，残余风险如实保留（见 PR3 汇报）。
 *
 * 拦截形态：
 * - 量词套量词：`(a+)+`、`(a*)*`、`(.*)+`、`([a-z]+)*` 等；
 * - 量词组内含重叠分支：`(a|aa)+`、`(a|a)+`（分支互为前缀）；
 * - 反向引用 `\1`（与量词组合是经典爆炸源，工具场景极少需要）。
 */
export function regexCatastropheRisk(pattern: string): string | undefined {
  if (/\\[1-9]/.test(pattern)) return '禁止反向引用（\\1 等），它与量词组合会灾难性回溯'
  // 逐个扫描括号组（处理转义与字符类），看组后是否跟量词
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i] as string
    if (ch === '\\') { i += 2; continue }
    if (ch === '[') {
      i += 1
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i += 1
        i += 1
      }
      i += 1
      continue
    }
    if (ch !== '(') { i += 1; continue }
    // 找匹配的右括号（嵌套计数，跳过转义/字符类）
    let depth = 1
    let j = i + 1
    while (j < pattern.length && depth > 0) {
      const c = pattern[j] as string
      if (c === '\\') { j += 2; continue }
      if (c === '[') {
        j += 1
        while (j < pattern.length && pattern[j] !== ']') {
          if (pattern[j] === '\\') j += 1
          j += 1
        }
      } else if (c === '(') depth += 1
      else if (c === ')') depth -= 1
      j += 1
    }
    if (depth !== 0) return undefined // 括号不匹配，交给 RegExp 构造报错
    const inner = pattern.slice(i + 1, j - 1).replace(/^\?(?::|=|!|<=|<!|<[^>]+>)/, '')
    const after = pattern.slice(j)
    const quantified = /^[+*]/.test(after) || /^\{\d+,?\d*\}/.test(after)
    if (quantified) {
      // 组内（去掉转义与字符类后）还有量词 ⇒ 量词套量词
      const stripped = inner.replace(/\\./g, '').replace(/\[[^\]]*\]/g, '')
      if (/[+*]/.test(stripped) || /\{\d+,?\d*\}/.test(stripped)) {
        return '禁止量词套量词的正则（如 (a+)+），它会灾难性回溯'
      }
      // 组内分支互为前缀 ⇒ 同一输入多条解析路径，指数回溯
      if (stripped.includes('|')) {
        const branches = stripped.split('|')
        for (let a = 0; a < branches.length; a += 1) {
          for (let b = 0; b < branches.length; b += 1) {
            if (a === b) continue
            const x = branches[a] ?? ''
            const y = branches[b] ?? ''
            if (x === '' || y.startsWith(x)) {
              return '禁止量词组内含重叠分支的正则（如 (a|aa)+），它会灾难性回溯'
            }
          }
        }
      }
    }
    i = j
  }
  return undefined
}

/* ─────────────────────────── 工具表 ─────────────────────────── */

/** 单个工具的声明与实现。 */
interface ServerTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (args: Record<string, unknown>, env: ToolEnv) => Promise<ToolOutcome> | ToolOutcome
}

/**
 * 全部服务端工具。
 *
 * ⚠️ **schema 与实现必须同源**（{@link toolDefinitions} 由本表投影）。
 * 两处各写一份必然漂移，症状是「模型调了但参数总对不上」，而两边代码看着都对。
 */
const TOOLS: readonly ServerTool[] = [
  {
    name: 'get_current_time',
    description: '获取当前日期与时间。用户问「现在几点」「今天几号」「星期几」时使用。',
    parameters: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: 'IANA 时区名，如 Asia/Shanghai。留空用 UTC。' },
      },
      required: [],
    },
    run(args) {
      const tzRaw = args.timezone
      const tz = typeof tzRaw === 'string' && tzRaw.trim() !== '' ? tzRaw.trim() : 'UTC'
      const now = new Date()
      let local: string
      try {
        local = now.toLocaleString('zh-CN', { timeZone: tz, dateStyle: 'full', timeStyle: 'medium' })
      } catch {
        throw new Error(`无效的时区名：${tz}`)
      }
      return {
        ok: true,
        content: clip(stringify({ iso: now.toISOString(), timezone: tz, local, timestamp: now.getTime() })),
        summary: `当前时间（${tz}）`,
      }
    },
  },
  {
    name: 'calculate',
    description:
      '计算算术表达式。支持 + - * / % ^（乘方）、括号，以及 sqrt/abs/round/floor/ceil/min/max/pow。需要精确计算时使用，不要心算。',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: '表达式，如 "(12+8)*3/4" 或 "sqrt(144)"' },
      },
      required: ['expression'],
    },
    run(args) {
      const expression = requireString(args, 'expression', 200)
      const result = evalArithmetic(expression)
      return {
        ok: true,
        content: clip(stringify({ expression, result })),
        summary: `${expression} = ${result}`,
      }
    },
  },
  {
    name: 'count_text',
    description: '统计文本的字符数、词数、行数与 UTF-8 字节数。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要统计的文本' } },
      required: ['text'],
    },
    run(args) {
      const text = requireString(args, 'text', 100_000)
      const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length
      return {
        ok: true,
        content: clip(stringify({
          characters: [...text].length,
          charactersNoSpaces: [...text.replace(/\s/g, '')].length,
          words,
          lines: text === '' ? 0 : text.split(/\r?\n/).length,
          bytesUtf8: new TextEncoder().encode(text).length,
        })),
        summary: `${[...text].length} 字符`,
      }
    },
  },
  {
    name: 'http_get',
    description:
      '用 HTTP GET 抓取一个**公网** URL 并返回正文（上限 256 KiB）。用于查文档、看接口返回。禁止访问本机、内网与云元数据地址。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的 http/https URL' },
        maxBytes: { type: 'number', description: '最大读取字节数，默认 262144，最大 262144' },
      },
      required: ['url'],
    },
    async run(args, env) {
      const url = requireString(args, 'url', 2000)
      const maxBytes = Math.round(optionalNumber(args, 'maxBytes', MAX_FETCH_BYTES, 1024, MAX_FETCH_BYTES))
      return httpGet(url, maxBytes, env)
    },
  },
  {
    name: 'text_transform',
    description:
      '对文本做确定性变换：大小写、去空白、Base64 编解码、URL 编解码、JSON 格式化/压缩、提取正则匹配。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '输入文本' },
        operation: {
          type: 'string',
          enum: [
            'upper', 'lower', 'trim', 'base64_encode', 'base64_decode',
            'url_encode', 'url_decode', 'json_pretty', 'json_minify', 'regex_extract',
          ],
          description: '要执行的变换',
        },
        pattern: { type: 'string', description: 'operation=regex_extract 时的正则（不含斜杠）' },
        flags: { type: 'string', description: '正则标志，默认 "g"' },
      },
      required: ['text', 'operation'],
    },
    run(args) {
      const text = requireString(args, 'text', 100_000)
      const operation = requireString(args, 'operation', 40)
      switch (operation) {
        case 'upper': return { ok: true, content: clip(text.toUpperCase()) }
        case 'lower': return { ok: true, content: clip(text.toLowerCase()) }
        case 'trim': return { ok: true, content: clip(text.replace(/\s+/g, ' ').trim()) }
        case 'base64_encode': return { ok: true, content: clip(btoa(String.fromCharCode(...new TextEncoder().encode(text)))) }
        case 'base64_decode': {
          try {
            const bytes = Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0))
            return { ok: true, content: clip(new TextDecoder().decode(bytes)) }
          } catch {
            throw new Error('不是合法的 Base64')
          }
        }
        case 'url_encode': return { ok: true, content: clip(encodeURIComponent(text)) }
        case 'url_decode': {
          try { return { ok: true, content: clip(decodeURIComponent(text)) } } catch { throw new Error('不是合法的 URL 编码') }
        }
        case 'json_pretty': case 'json_minify': {
          let parsed: unknown
          try { parsed = JSON.parse(text) } catch { throw new Error('不是合法的 JSON') }
          return {
            ok: true,
            content: clip(operation === 'json_pretty' ? JSON.stringify(parsed, null, 2) : JSON.stringify(parsed)),
          }
        }
        case 'regex_extract': {
          const pattern = requireString(args, 'pattern', 200)
          const flags = typeof args.flags === 'string' && args.flags !== '' ? args.flags : 'g'
          // ⚠️ 只允许安全标志：`y`/`d` 会让 lastIndex 语义变复杂，`u` 与 `v` 互斥
          if (!/^[gims]*$/.test(flags) || new Set(flags).size !== flags.length) {
            throw new Error('flags 只允许 g/i/m/s 且不得重复')
          }
          // 文本上限单独收紧：正则成本随文本长度超线性增长，
          // 10 万字符的普通变换没问题，喂给用户正则就是回溯燃料。
          if (text.length > 20_000) {
            throw new Error(`regex_extract 的文本过长（上限 20000 字符，收到 ${text.length}）`)
          }
          const risk = regexCatastropheRisk(pattern)
          if (risk !== undefined) throw new Error(risk)
          let regex: RegExp
          try { regex = new RegExp(pattern, flags) } catch (error) {
            throw new Error(`正则非法：${error instanceof Error ? error.message : String(error)}`)
          }
          if (flags.includes('g')) {
            // 增量取匹配并设上限：旧实现 matchAll 全枚举再 slice，
            // 百万级匹配先把内存/CPU 吃满才截断。
            const matches: string[] = []
            let truncated = false
            for (;;) {
              const m = regex.exec(text)
              if (m === null) break
              if (matches.length >= 200) { truncated = true; break }
              matches.push(m[0])
              // 零宽匹配必须手动推进 lastIndex，否则死循环
              if (m[0] === '') regex.lastIndex += 1
            }
            return {
              ok: true,
              content: clip(stringify({ count: matches.length, matches, ...(truncated ? { truncated: true } : {}) })),
            }
          }
          const single = regex.exec(text)
          return { ok: true, content: clip(stringify({ matched: single !== null, match: single?.[0] ?? null, groups: single?.slice(1) ?? [] })) }
        }
        default:
          throw new Error(`不支持的 operation：${operation}`)
      }
    },
  },
  {
    name: 'hash_text',
    description: '计算文本的哈希（md5 / sha1 / sha256）与长度。用于校验、去重、对账。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '输入文本' },
        algorithm: { type: 'string', enum: ['sha256', 'sha1', 'sha512'], description: '哈希算法，默认 sha256' },
      },
      required: ['text'],
    },
    async run(args) {
      const text = requireString(args, 'text', 100_000)
      const algorithm = typeof args.algorithm === 'string' ? args.algorithm : 'sha256'
      const allowed = ['SHA-256', 'SHA-1', 'SHA-512']
      const algoName = `SHA-${algorithm.replace(/^sha/i, '')}`
      if (!allowed.includes(algoName)) throw new Error(`不支持的算法：${algorithm}`)
      const digest = await crypto.subtle.digest(algoName, new TextEncoder().encode(text))
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
      return {
        ok: true,
        content: clip(stringify({ algorithm: algoName, hex, length: text.length })),
        summary: `${algoName} 摘要`,
      }
    },
  },
  {
    name: 'run_python',
    description:
      '用**真正的 MicroPython 解释器**执行 Python 代码并返回 print 输出。'
      + '支持完整语法：变量/算术、if/elif/else、for/while（含 else）、break/continue、'
      + 'def（含默认参数、递归）、lambda、三元表达式、列表/字典/集合推导式（含多层）、'
      + '生成器表达式、元组与解包、多重比较、切片、f-string（含格式说明符）、'
      + 'try/except/else/finally（含 as e）、class。'
      + '标准库已补齐到接近 CPython 常用面：itertools（含 permutations/combinations/product/zip_longest/groupby）、'
      + 'collections.Counter、heapq.nlargest/nsmallest、re.findall 与 match 的 start/end/span/groups、'
      + 'hashlib.sha256(...).hexdigest()、functools.lru_cache —— 都可以直接用。'
      + '另有 math / json / time / random / string 等。'
      + '**限制（务必避开，否则会报错）**：'
      + '① 递归深度只有约 150 层 —— 深递归请改写成循环；'
      + '③ 堆内存 16 MB —— 别构造过大的列表/字典；'
      + '④ 没有网络与文件系统（无 socket/urllib/subprocess，open/os.listdir 会报 ENOENT）；'
      + '⑤ 没有第三方包。'
      + '⚠️ **执行预算很小**（沙箱按每次调用计 CPU）：单次脚本请控制在**约 10 万次基本操作**以内；'
      + '不要对百万元素做 sum/max/min/排序，不要跑百万级筛法 —— 那会超出预算并被强制终止。'
      + '需要处理大数据时，取前几万条演示或改成分块。'
      + '没有自动打印（要看结果请用 print）。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '要执行的 Python 代码' },
      },
      required: ['code'],
    },
    run(args) {
      const code = requireString(args, 'code', 20_000)
      const result = runMicroPython(code)
      if (!result.ok) {
        return {
          ok: false,
          content: clip(stringify({
            error: result.error ?? '执行失败',
            ...(result.output === '' ? {} : { partialOutput: result.output }),
          })),
        }
      }
      return {
        ok: true,
        content: clip(stringify({
          output: result.output,
          ...(result.output === '' ? { note: '代码执行成功，但没有任何 print 输出' } : {}),
        })),
        summary: `Python（${result.output.split('\n').length - 1} 行输出）`,
      }
    },
  },
  {
    name: 'random_number',
    description: '生成密码学安全的随机数（含范围内整数、以及随机选择一项）。用于抽签、口令、采样。',
    parameters: {
      type: 'object',
      properties: {
        min: { type: 'number', description: '最小值（含），默认 0' },
        max: { type: 'number', description: '最大值（含），默认 100' },
        count: { type: 'number', description: '生成几个，默认 1，最多 20' },
        choices: { type: 'array', items: { type: 'string' }, description: '给了它就从里面随机挑一个（忽略 min/max）' },
      },
      required: [],
    },
    run(args) {
      const choices = Array.isArray(args.choices) ? args.choices.filter((c): c is string => typeof c === 'string') : []
      if (choices.length > 0) {
        const bytes = new Uint32Array(1)
        crypto.getRandomValues(bytes)
        const picked = choices[(bytes[0] ?? 0) % choices.length]
        return { ok: true, content: clip(stringify({ picked })), summary: `随机选中：${picked}` }
      }
      const min = Math.round(optionalNumber(args, 'min', 0, -1e12, 1e12))
      const max = Math.round(optionalNumber(args, 'max', 100, -1e12, 1e12))
      if (min > max) throw new Error('min 不能大于 max')
      const count = Math.round(optionalNumber(args, 'count', 1, 1, 20))
      const span = max - min + 1
      // ⚠️ 采样源是 32 位无符号整数（共 2^32 个取值）：span 超过它时
      // 拒绝采样上限会算成 0，循环条件恒真 ⇒ 确定性死循环打满 CPU。
      // 明确拒绝并说清上限，而不是悄悄截断范围（那会改变分布语义）。
      if (span > 2 ** 32) {
        throw new Error('随机数范围过大：max - min + 1 不能超过 4294967296（2^32），请缩小范围')
      }
      const out: number[] = []
      for (let i = 0; i < count; i += 1) {
        // 拒绝采样消除取模偏置（span 很小时偏置不可忽略）。
        // ⚠️ 基数必须是 2^32（取值个数）而非 0xffffffff（最大值）：
        // span 恰为 2^32 时后者会把上限算成 0，同样死循环。
        const buf = new Uint32Array(1)
        const limit = Math.floor(2 ** 32 / span) * span
        let value = 0
        do {
          crypto.getRandomValues(buf)
          value = buf[0] ?? 0
        } while (value >= limit)
        out.push(min + (value % span))
      }
      return { ok: true, content: clip(stringify({ min, max, values: out })), summary: `随机数 ×${count}` }
    },
  },
]

/** 工具表（按名字索引，执行时**只查这张表**）。 */
const TOOL_TABLE = new Map(TOOLS.map((tool) => [tool.name, tool]))

/** 校验工具名形状（与 OpenAI 的 function.name 限制一致）。 */
const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/

/** 生成发给 `/v1/chat/completions` 的 `tools` 数组（与执行器同源）。 */
export function toolDefinitions(): Array<Record<string, unknown>> {
  return TOOLS.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }))
}

/** 供 UI 展示的工具清单。 */
export function toolCatalog(): Array<{ name: string; description: string }> {
  return TOOLS.map((tool) => ({ name: tool.name, description: tool.description }))
}

/**
 * 执行一个工具调用。
 *
 * @param name 工具名（来自模型，**不可信**）
 * @param rawArguments 参数（**JSON 字符串，可能非法**）
 */
export async function runTool(
  name: string,
  rawArguments: string,
  env: ToolEnv = { model: '', allowNetwork: true },
): Promise<ToolOutcome> {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    return { ok: false, content: `非法的工具名：${String(name).slice(0, 60)}` }
  }
  const tool = TOOL_TABLE.get(name)
  if (tool === undefined) {
    return { ok: false, content: `未知工具：${name}（可用：${[...TOOL_TABLE.keys()].join(', ')}）` }
  }

  let args: Record<string, unknown> = {}
  const raw = typeof rawArguments === 'string' ? rawArguments.trim() : ''
  if (raw !== '') {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, content: '工具参数必须是一个 JSON 对象' }
      }
      args = parsed as Record<string, unknown>
    } catch {
      return { ok: false, content: `工具参数不是合法 JSON：${raw.slice(0, 200)}` }
    }
  }

  const required = Array.isArray(tool.parameters.required) ? (tool.parameters.required as string[]) : []
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      return { ok: false, content: `缺少必需参数 \`${key}\`` }
    }
  }

  try {
    const outcome = await tool.run(args, env)
    return { ...outcome, content: clip(outcome.content) }
  } catch (error) {
    return { ok: false, content: error instanceof Error ? error.message : String(error) }
  }
}

/** 工具名清单（测试用）。 */
export function toolNames(): string[] {
  return [...TOOL_TABLE.keys()]
}

/**
 * 高成本工具的预算分级（PR3：限速权重 + 并发租约）。
 *
 * 普通工具只占总量桶 1 单位；python/http_get/正则额外占高成本桶
 * 并受并发上限约束 —— 限速挡不住同一瞬间的并发洪泛，租约挡并发。
 */
export interface ToolBudget {
  /** 高成本桶扣减单位。 */
  cost: number
  /** 并发租约桶名。 */
  leaseBucket: string
  /** 同一租户最大并发。 */
  leaseLimit: number
}

export function toolBudget(name: string, rawArguments: string): ToolBudget | undefined {
  if (name === 'run_python') return { cost: 3, leaseBucket: 'python', leaseLimit: 2 }
  if (name === 'http_get') return { cost: 2, leaseBucket: 'http', leaseLimit: 3 }
  if (name === 'text_transform') {
    try {
      const args = JSON.parse(rawArguments) as Record<string, unknown>
      if (args.operation === 'regex_extract') return { cost: 2, leaseBucket: 'regex', leaseLimit: 2 }
    } catch {
      // 参数非法时 runTool 会报错，这里不按高成本计
    }
  }
  return undefined
}
