/**
 * 管理面板与 `/chat` 的静态资源、安全响应头。
 *
 * ## 资源怎么进 Worker
 *
 * 用 Wrangler 的 **Text 模块规则**（`wrangler.jsonc` 的 `rules`）把源文件
 * 作为字符串 import 进来，无需构建步骤、无需 Worker Static Assets。
 *
 * ⚠️ 为什么不用 Workers Static Assets：那需要额外的 `assets` binding 与路由优先级
 * 配置，而本项目只有少数几个文件、且必须挂在各自前缀下并**统一加安全头**。
 * Text import 更直接，也让「安全头对所有响应生效」只有一处实现。
 *
 * ## 为什么 JS 单独一个文件，而不是内联进 HTML
 *
 * 内联脚本会迫使 CSP 放开 `script-src 'unsafe-inline'` —— 那等于放弃 XSS 防护
 * （任何注入的 `<script>` 都会执行）。Go 侧（`internal/panel/index.go:24-31`）
 * 明确记录了同样的取舍，本项目沿用。
 *
 * ## 为什么页面本身不需要鉴权，而数据接口必须鉴权
 *
 * 页面不含任何敏感信息（不知道有哪些账号、也不知道 token）。
 * 真正的数据都在 `/admin/*`、`/v1/*` 与 `/chat/api/*` 后面，**一律要 Bearer 密钥**。
 * 用户把密钥粘进页面（存 localStorage），页面再带 `Authorization` 头请求。
 *
 * ⚠️ 刻意**不用 cookie**：cookie 会被浏览器自动附带，需要额外的 CSRF 防护；
 * 而 `Authorization` 头不会被自动附带，天然免疫 CSRF。
 */

import panelHtml from './assets/index.html'
// ⚠️ CSS 也用 `.txt` 后缀：Wrangler 对 `.css` 有**内建**的模块处理
// （会把它当成 CSS module 对象而不是字符串），实测线上返回 `[object Object]`。
// 加 `.txt` 让本项目的 Text 规则生效；返回时仍声明 text/css，浏览器无感。
import panelCss from './assets/style.css.txt'
// ⚠️ 面板 JS 的源文件名带 `.txt` 后缀（`app.js.txt`）。
// 原因：esbuild 对 `.js` 文件有自己的 loader 解析，**不会**套用 Wrangler 的
// Text 规则 —— 实测报错 `No matching export in "app.js" for import "default"`。
// 用 `.js.txt` 让 Text 规则生效；服务时仍以 `application/javascript` 返回。
import panelJs from './assets/app.js.txt'
import loginHtml from './assets/login.html'
import loginJs from './assets/login.js.txt'
// 少女漫画风主题（樱花粉 / 网点 / 蕾丝扇边 / 缎带标题），面板、登录页与聊天页共用。
// 字体以 data: URL 内嵌在该 CSS 里（CSP 的 font-src 需允许 data:）。
import sakuraThemeCss from './assets/sakura-theme.css.txt'

// ── /chat 的资源 ──
import chatHtml from './assets/chat.html'
import chatCss from './assets/chat.css.txt'
// ⚠️ 聊天前端拆成**四个文件**（app / markdown / highlight / 未来可能更多）。
// 每个都必须单独一条 Text 规则（见 wrangler.jsonc 的 `rules` 通配），
// 且必须**按依赖顺序**在 HTML 里加载或用 ES module 的 import 串起来。
//
// 这里的取舍：用 **原生 ES module**（`type="module"` + `import`），
// 而不是四个 `<script>` 顺序加载 —— 后者依赖加载顺序，一旦某个文件被
// 缓存成旧版本就会出现「函数未定义」的诡异报错，而 module 的依赖图由浏览器保证。
import chatApp from './assets/chat-app.js.txt'
import chatMarkdown from './assets/chat-markdown.js.txt'
import chatHighlight from './assets/chat-highlight.js.txt'
import chatTools from './assets/chat-tools.js.txt'

/**
 * 站点图标（内联 SVG，**HTML 与 /favicon.ico 共用同一份**）。
 *
 * 参考下游 WebUI：lucide `Route` 描边图形，嵌在 #0071E3 圆角方块里。
 *
 * ## ⚠️ 为什么必须有这个常量
 *
 * 浏览器对每个页面都会**额外**请求 `/favicon.ico`，而那一路由原先返回 204。
 * 204 会让浏览器认定「本站图标是空的」，从而**无视** HTML 里的
 * `<link rel="icon">` —— 用户报的「加了图标还是不显示」就是这个（2026-11-27）。
 *
 * ⇒ `/favicon.ico` 必须返回与 `<link>` **同源同内容**的图标。
 * 两处各写一份必然漂移，故集中到这里。
 *
 * ⚠️ 用 **Base64** 而非百分号编码：`data:image/svg+xml,` 后若含未转义的
 * 空格或单引号，部分浏览器（尤其 Safari）会截断 URI，表现为图标偶发不显示。
 * Base64 段只有 `[A-Za-z0-9+/=]`，零歧义。
 */
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">'
  + '<rect width="24" height="24" rx="6" fill="#0071E3"/>'
  + '<g fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/>'
  + '<path d="M8 19h6a4 4 0 0 0 0-8H10a4 4 0 0 1 0-8h6"/>'
  + '</g></svg>'

/** 图标的 `data:` URI（HTML 的 `<link rel="icon" href>` 用它）。 */
export const FAVICON_DATA_URI =
  'data:image/svg+xml;base64,'
  + 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+'
  + 'PHJlY3Qgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNiIgZmlsbD0iIzAwNzFFMyIvPjxnIGZpbGw9'
  + 'Im5vbmUiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtbGluZWNhcD0icm91bmQi'
  + 'IHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxjaXJjbGUgY3g9IjYiIGN5PSIxOSIgcj0iMiIvPjxjaXJj'
  + 'bGUgY3g9IjE4IiBjeT0iNSIgcj0iMiIvPjxwYXRoIGQ9Ik04IDE5aDZhNCA0IDAgMCAwIDAtOEgxMGE0'
  + 'IDQgMCAwIDEgMC04aDYiLz48L2c+PC9zdmc+'

/**
 * 内容安全策略（严格版，**无需 unsafe-inline**）。
 *
 * - `default-src 'none'`：默认全禁，逐个开口；
 * - `script-src 'self'`：只跑同源的脚本；
 * - `style-src 'self' 'unsafe-inline'`：允许内联样式属性（**不会导致脚本执行**）；
 * - `connect-src 'self'`：前端 fetch 只能打本服务（防把密钥发去外部域）；
 * - `img-src 'self' data:`：不加载远端图片（与「不渲染 Markdown 图片」一致）；
 * - `frame-ancestors 'none'`：禁止被 iframe 嵌套（防点击劫持）；
 * - `base-uri 'none'`：禁止注入 `<base>` 改写相对路径；
 * - `form-action 'none'`：**仅用于不含表单的页面**（面板 app.js 全用 fetch）。
 *
 * ⚠️⚠️ **登录页必须用另一套 CSP**（见 `CSP_LOGIN`）——
 * `/login` 有一个真实的 `<form>`，而 `form-action 'none'` 会把它**拦掉**：
 * 浏览器每提交一次都在控制台报一条 CSP 违规。实测（Firefox + BiDi 审计）：
 * 点「登录」后固定出现
 * `blocked ... (form-action) at /login because it violates "form-action 'none'"`。
 *
 * 功能上它「碰巧能用」——因为 `login.js` 在 `onsubmit` 里
 * `e.preventDefault()` 后用 fetch 自己发请求，表单从未真的导航。
 * 但这是一条**真实上报的错误**，且把「全站 form-action:none」
 * 这个真实防线退化成了噪音：真正的表单劫持会被淹没。
 */
/**
 * 站点图标常量见上（`FAVICON_SVG`）。
 */
export const CSP =
  "default-src 'none'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; " +
  "img-src 'self' data:; " +
  "font-src 'self' data:; " +
  "form-action 'none'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'"

/**
 * 登录页专用的 CSP：与 `CSP` 只差 `form-action`。
 *
 * ## 为什么不能简单地去掉 `form-action`（而要让登录页显式允许）
 *
 * 登录页确实会把表单提交到**自己的源** —— 即使 JS 已 `preventDefault()`，
 * 声明 `form-action 'self'` 也能保证「即便 JS 挂了/被阻止，表单也不可能
 * 提交到外部域名」（那等于把密钥送到别人服务器）。
 *
 * ⚠️ 用 `'self'` 而**不是**放开成 `*`：前者保留了「禁外部提交」这个
 * 真正要防的东西，只是把边界从「完全不能提交」放宽到「只能提交给自己」。
 */
export const CSP_LOGIN =
  "default-src 'none'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; " +
  "img-src 'self' data:; " +
  "font-src 'self' data:; " +
  "form-action 'self'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'"

/**
 * `/chat` 专用的 CSP：与 `CSP` 只差 `form-action`。
 *
 * ## 为什么聊天页需要放开 `form-action`
 *
 * 聊天页的「连接密钥」是一个真实的 `<form>`（用户按 Enter 提交）。
 * 与登录页**完全同因**：`form-action 'none'` 会把它拦掉并持续在控制台报错。
 *
 * ⚠️ 同样只放开到 `'self'` —— 即便 JS 失效，表单也绝不可能把密钥
 * 提交到外部域名。
 *
 * ⚠️ 其余项**必须与 `CSP` 逐字一致**：聊天页渲染的是**不可信内容**
 *（模型输出），它的 XSS 面比面板更大，绝不能顺手放宽 `script-src`。
 */
export const CSP_CHAT =
  "default-src 'none'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; " +
  "img-src 'self' data:; " +
  "font-src 'self' data:; " +
  "form-action 'self'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'"

/**
 * 面板统一安全响应头（页面与静态资源都要）。
 *
 * ## 🔴 `X-Robots-Tag: noindex` —— 面板**绝不能被搜索引擎收录**
 *
 * 本服务的面板挂在**公网**上（自定义域或 `workers.dev`）。一旦被索引，
 * 「`site:<域名> panel`」就能搜到管理界面 URL —— 虽然它**仍然要密钥**
 * （`securityHeaders` 之外还有 `/admin/*` 的鉴权），但：
 *
 * 1. 管理入口本身是**不应公开**的资产（攻击面收窄原则）；
 * 2. 页面标题/路径会出现在搜索结果里，等于对外宣告「这里跑着一个
 *    多供应商账号池」—— 而本项目的定位是**个人自用**（§3.1 红线）；
 * 3. `robots.txt` 对一个**还没被收录**的新域有效，但对已被收录的无效
 *    （而且它可能压根不会被访问）。
 *
 * ⇒ 用**响应头**而非 `robots.txt`：头是每个响应都带的，与是否被抓
 * `robots.txt` 无关。`noindex, nofollow` 同时禁止索引与沿链接爬取。
 *
 * ⚠️ 登录页（`loginSecurityHeaders`）继承了本函数 ⇒ 自动也带这个头，
 * 那正是我们要的（登录页更不该被索引）。
 */
export function securityHeaders(): Record<string, string> {
  return {
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    // ⚠️ 见上：面板与登录页都不得被搜索引擎收录
    'x-robots-tag': 'noindex, nofollow',
    'cache-control': 'no-store',
  }
}

/**
 * 登录页的安全头（与 `securityHeaders()` 只差 CSP）。
 *
 * ⚠️ 其余头（nosniff / frame-ancestors / referrer-policy / no-store）
 * 必须完全一致 —— 登录页同样不能被嵌套、不能泄露 Referer。
 */
export function loginSecurityHeaders(): Record<string, string> {
  return { ...securityHeaders(), 'content-security-policy': CSP_LOGIN }
}

/**
 * 聊天页的安全头（与 `securityHeaders()` 只差 CSP 的 `form-action`）。
 *
 * ⚠️ `referrer-policy: no-referrer` 对聊天页尤其重要：消息内容可能在
 * URL 里（当前没有，但将来若做「分享会话」就会），Referer 泄漏会把
 * 会话 id 带给第三方。这里提前钉死。
 */
export function chatSecurityHeaders(): Record<string, string> {
  return { ...securityHeaders(), 'content-security-policy': CSP_CHAT }
}

/** 静态资源响应描述。 */
export interface StaticAsset {
  body: string
  contentType: string
  etag: string
  cacheControl: string
}

/**
 * 内容指纹（FNV-1a 32 位 + 长度）。
 *
 * ⚠️ 这里只用于缓存失效，不是安全摘要：碰撞的后果至多是浏览器继续用
 * 一份同长度旧资源；长度参与指纹后，实际碰撞概率可忽略。同步计算也避免
 * 为每个静态请求走一次异步 WebCrypto。
 */
function assetFingerprint(body: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < body.length; i += 1) {
    hash ^= body.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${hash.toString(16).padStart(8, '0')}-${body.length.toString(36)}`
}

const assetCache = new Map<string, StaticAsset>()

function makeAsset(
  body: string,
  contentType: string,
  cacheControl: string,
): StaticAsset {
  const key = `${cacheControl}\0${contentType}\0${body}`
  const cached = assetCache.get(key)
  if (cached !== undefined) return cached
  const asset = {
    body,
    contentType,
    etag: `W/"${assetFingerprint(body)}"`,
    cacheControl,
  }
  assetCache.set(key, asset)
  return asset
}

/*
 * 缓存分工：
 * - HTML 每次向服务端校验（no-cache + ETag），部署后立刻拿到新引用；
 * - HTML 引用的 JS/CSS 使用内容哈希文件名，可安全长缓存 immutable；
 * - 无哈希的旧路径仍保留兼容，但同样只允许校验后复用。
 * 这样面板更新不会被旧 JS/CSS 卡住，重复打开也不必全量重下。
 */
const HTML_CACHE = 'private, no-cache, must-revalidate'
const REVALIDATE_CACHE = 'private, no-cache, must-revalidate'
const IMMUTABLE_CACHE = 'private, max-age=31536000, immutable'

function versionedName(name: string, body: string): string {
  const dot = name.lastIndexOf('.')
  return `${name.slice(0, dot)}.${assetFingerprint(body)}${name.slice(dot)}`
}

function rewriteAssetRefs(html: string, refs: Array<[string, string]>): string {
  let out = html
  for (const [from, to] of refs) out = out.split(from).join(to)
  return out
}

const panelStyleName = versionedName('style.css', panelCss)
const sakuraThemeName = versionedName('sakura-theme.css', sakuraThemeCss)
const panelAppName = versionedName('app.js', panelJs)
const panelLoginName = versionedName('login.js', loginJs)
const panelHtmlBody = rewriteAssetRefs(panelHtml, [
  ['/panel/style.css', `/panel/${panelStyleName}`],
  ['/panel/sakura-theme.css', `/panel/${sakuraThemeName}`],
  ['/panel/app.js', `/panel/${panelAppName}`],
])
const loginHtmlBody = rewriteAssetRefs(loginHtml, [
  ['/panel/style.css', `/panel/${panelStyleName}`],
  ['/panel/sakura-theme.css', `/panel/${sakuraThemeName}`],
  ['/panel/login.js', `/panel/${panelLoginName}`],
])

const chatStyleName = versionedName('style.css', chatCss)
const chatHighlightName = versionedName('highlight.js', chatHighlight)
const chatMarkdownBody = rewriteAssetRefs(chatMarkdown, [
  ['./highlight.js', `./${chatHighlightName}`],
])
const chatMarkdownName = versionedName('markdown.js', chatMarkdownBody)
const chatToolsName = versionedName('tools.js', chatTools)
const chatAppBody = rewriteAssetRefs(chatApp, [
  ['./markdown.js', `./${chatMarkdownName}`],
  ['./tools.js', `./${chatToolsName}`],
])
const chatAppName = versionedName('app.js', chatAppBody)
const chatHtmlBody = rewriteAssetRefs(chatHtml, [
  ['/chat/style.css', `/chat/${chatStyleName}`],
  ['/panel/sakura-theme.css', `/panel/${sakuraThemeName}`],
  ['/chat/app.js', `/chat/${chatAppName}`],
])

function assetForVersionedPath(
  path: string,
  prefix: string,
  entries: Array<[string, string, string]>,
): StaticAsset | undefined {
  for (const [name, body, contentType] of entries) {
    if (path === `${prefix}/${name}`) return makeAsset(body, contentType, IMMUTABLE_CACHE)
  }
  return undefined
}

/** 面板静态资源路由表（路径 → 内容与类型）。 */
export function panelAsset(path: string): StaticAsset | undefined {
  switch (path) {
    case '/panel':
    case '/panel/':
      return makeAsset(panelHtmlBody, 'text/html; charset=utf-8', HTML_CACHE)
    case '/panel/style.css':
      return makeAsset(panelCss, 'text/css; charset=utf-8', REVALIDATE_CACHE)
    case '/panel/sakura-theme.css':
      return makeAsset(sakuraThemeCss, 'text/css; charset=utf-8', REVALIDATE_CACHE)
    case '/panel/app.js':
      return makeAsset(panelJs, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    case '/login':
    case '/login/':
      return makeAsset(loginHtmlBody, 'text/html; charset=utf-8', HTML_CACHE)
    case '/panel/login.js':
      return makeAsset(loginJs, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    default:
      return assetForVersionedPath(path, '/panel', [
        [panelStyleName, panelCss, 'text/css; charset=utf-8'],
        [sakuraThemeName, sakuraThemeCss, 'text/css; charset=utf-8'],
        [panelAppName, panelJs, 'application/javascript; charset=utf-8'],
        [panelLoginName, loginJs, 'application/javascript; charset=utf-8'],
      ])
  }
}

/**
 * `/chat` 静态资源路由表。
 *
 * HTML 每次校验并引用带内容哈希的 JS/CSS；模块之间的 import 也在服务端
 * 改写为哈希文件名。因此部署后新 HTML 立即指向新资源，旧哈希资源即使
 * 还在浏览器缓存里也不会被新页面引用。
 */
export function chatAsset(path: string): StaticAsset | undefined {
  switch (path) {
    case '/chat':
    case '/chat/':
      return makeAsset(chatHtmlBody, 'text/html; charset=utf-8', HTML_CACHE)
    case '/chat/style.css':
      return makeAsset(chatCss, 'text/css; charset=utf-8', REVALIDATE_CACHE)
    case '/chat/app.js':
      return makeAsset(chatAppBody, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    case '/chat/markdown.js':
      return makeAsset(chatMarkdownBody, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    case '/chat/highlight.js':
      return makeAsset(chatHighlight, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    case '/chat/tools.js':
      return makeAsset(chatTools, 'application/javascript; charset=utf-8', REVALIDATE_CACHE)
    default:
      return assetForVersionedPath(path, '/chat', [
        [chatStyleName, chatCss, 'text/css; charset=utf-8'],
        [chatAppName, chatAppBody, 'application/javascript; charset=utf-8'],
        [chatMarkdownName, chatMarkdownBody, 'application/javascript; charset=utf-8'],
        [chatHighlightName, chatHighlight, 'application/javascript; charset=utf-8'],
        [chatToolsName, chatTools, 'application/javascript; charset=utf-8'],
      ])
  }
}

/** 判断 `If-None-Match` 是否命中当前 ETag（弱比较）。 */
export function staticAssetNotModified(request: Request, asset: StaticAsset): boolean {
  const header = request.headers.get('if-none-match')
  if (header === null) return false
  const normalize = (value: string) => value.trim().replace(/^W\//, '')
  const current = normalize(asset.etag)
  return header.split(',').some((candidate) => {
    const value = candidate.trim()
    return value === '*' || normalize(value) === current
  })
}

/** 组装静态资源响应，命中 ETag 时返回 304 且不发送正文。 */
export function staticAssetResponse(
  request: Request,
  asset: StaticAsset,
  headers: Record<string, string>,
): Response {
  const allHeaders = {
    ...headers,
    'content-type': asset.contentType,
    'cache-control': asset.cacheControl,
    etag: asset.etag,
  }
  if ((request.method === 'GET' || request.method === 'HEAD')
    && staticAssetNotModified(request, asset)) {
    return new Response(null, { status: 304, headers: allHeaders })
  }
  return new Response(request.method === 'HEAD' ? null : asset.body, {
    status: 200,
    headers: allHeaders,
  })
}
