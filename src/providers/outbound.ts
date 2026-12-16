/**
 * 带凭据出站请求的**重定向边界**（PR2 收口）。
 *
 * ## 为什么不能用默认 fetch 跟随
 *
 * 1. 默认跟随会在跨 origin 时剥掉 `Authorization`，但**自定义 token 头**
 *    （各家的 `X-...-Token`、签名头等）不会被剥 —— 上游一个开放重定向
 *    就能把凭据头带到任意主机；
 * 2. 手动跟随若不校验 `Location`（minimax 旧实现），等于主动把
 *    Authorization 与请求体（prompt）原样送往重定向目标，包括降级 HTTP。
 *
 * ## 本封装的规则
 *
 * - 初始 URL 必须是 HTTPS（loopback HTTP 例外，仅供本地 mock 调试）；
 * - 始终 `redirect: 'manual'`，逐跳校验：
 *   - 目标必须是 HTTPS（loopback 例外同上）；
 *   - 目标主机必须在白名单内（缺省只有初始主机；跨主机仅允许调用方
 *     显式声明的供应商域名，如 minimax 的 api/account 双域）；
 *   - 不合规的重定向**不跟随**，把 3xx 响应原样返回给调用方按失败处理 ——
 *     凭据与请求体绝不发往目标；
 * - 最多跟随 3 跳，超出同样返回最后一跳的 3xx；
 * - 301/302/303 按 Fetch 规范把 POST 改为 GET 并丢弃请求体；
 *   307/308 保持方法与请求体（仅在白名单内）。
 */

export interface CredentialFetchOptions {
  /** 允许跟随到的主机名（小写比较）。缺省只有初始 URL 的主机。 */
  allowedHosts?: readonly string[]
  /** 最多跟随的重定向跳数。默认 3。 */
  maxRedirects?: number
  /** 底层 fetch（测试注入 mock）。 */
  fetcher?: typeof fetch
}

/** loopback 主机（本地 mock 调试允许 HTTP 的唯一例外）。 */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/** URL 协议是否可接受：HTTPS，或 loopback 的 HTTP。 */
export function isSecureOutboundUrl(url: URL): boolean {
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && isLoopbackHost(url.hostname)
}

/**
 * 校验一个上游 base URL（env 配置用）：必须是 HTTPS（loopback 例外），
 * 且不带 userinfo。返回原值；不合规抛中文错误（fail-closed，
 * 不静默回落 —— 配置写错时用户必须能看见）。
 */
export function validateUpstreamBase(raw: string, label: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${label} 不是合法 URL：${raw}`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${label} 不得包含 userinfo（凭据不应写进 URL）`)
  }
  if (!isSecureOutboundUrl(url)) {
    throw new Error(`${label} 必须是 HTTPS（本地 mock 可用 loopback HTTP）：${raw}`)
  }
  return raw.replace(/\/+$/, '')
}

/**
 * 带凭据的出站请求：手动处理重定向并守住凭据边界。
 * 签名与 `fetch` 对齐，可直接替换既有调用点。
 */
export async function credentialFetch(
  input: string | URL,
  init: RequestInit = {},
  options: CredentialFetchOptions = {},
): Promise<Response> {
  const fetcher = options.fetcher ?? fetch
  const maxRedirects = options.maxRedirects ?? 3
  let url = new URL(input.toString())
  if (url.username !== '' || url.password !== '') {
    throw new Error('出站请求 URL 不得包含 userinfo（凭据不应写进 URL）')
  }
  if (!isSecureOutboundUrl(url)) {
    throw new Error(`出站请求必须是 HTTPS（本地 mock 可用 loopback HTTP）：${url.origin}`)
  }
  const allowed = new Set(
    (options.allowedHosts ?? [url.hostname]).map((host) => host.toLowerCase()),
  )
  // 初始主机永远在白名单内（调用方声明的是「额外允许跨到的」域名）。
  allowed.add(url.hostname.toLowerCase())

  let currentInit: RequestInit = { ...init, redirect: 'manual' }
  for (let hop = 0; ; hop += 1) {
    const response = await fetcher(url.toString(), currentInit)
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    if (location === null || location === '') return response
    if (hop >= maxRedirects) return response

    let target: URL
    try {
      target = new URL(location, url)
    } catch {
      return response
    }
    // 🔴 凭据边界：非 HTTPS 或白名单外主机一律不跟随。
    // 返回 3xx 本身，调用方会按非 2xx 处理并如实报错；
    // Authorization/自定义 token 头与请求体都不会发往目标。
    if (!isSecureOutboundUrl(target) || !allowed.has(target.hostname.toLowerCase())) {
      return response
    }
    if (target.username !== '' || target.password !== '') return response

    const method = (currentInit.method ?? 'GET').toUpperCase()
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
      // Fetch 规范：改 GET 并丢弃请求体与 content-type/length。
      const headers = new Headers(currentInit.headers)
      headers.delete('content-type')
      headers.delete('content-length')
      currentInit = { ...currentInit, method: 'GET', body: undefined, headers, redirect: 'manual' }
    }
    url = target
  }
}

/**
 * 把注入的 fetcher 包成守边界版本（登录流程的 mock 注入点用）。
 * 这样测试注入的 mock 与生产 fetch 走同一套重定向校验。
 */
export function guardedFetcher(fetcher: typeof fetch): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    credentialFetch(
      input instanceof Request ? input.url : input,
      init ?? (input instanceof Request
        ? { method: input.method, headers: input.headers, signal: input.signal }
        : {}),
      { fetcher },
    )) as typeof fetch
}
