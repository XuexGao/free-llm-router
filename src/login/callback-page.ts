/** 登录回调结果页与回调 query 解析（PR8 从 index.ts 拆出，行为不变）。 */
import { securityHeaders } from '../panel/index.js'

/**
 * 渲染**浏览器回跳登录**的结果页（codearts 与 trae 共用）。
 *
 * ## 为什么是**纯静态 HTML**
 *
 * 页面必须**不带任何脚本**：面板的 CSP 是 `default-src 'none'; script-src 'self'`，
 * 而这里复用同一套安全头（`securityHeaders()`）。要放脚本就得放开
 * `unsafe-inline`，那等于放弃 XSS 防护（`src/panel/index.ts` 的原注释）。
 * 用户只需要「看一眼说明 + 点回面板」，静态 HTML 完全够用。
 *
 * ⚠️ 所有插值都经 `escapeHtml`：`detail` 可能包含**上游原文**
 * （如 ticket 端点返回的错误文案），不转义就是反射型 XSS。
 *
 * ## ⚠️ 为什么两家必须共用（而不是各写一份）
 *
 * codearts 与 trae 的回调页做的是**同一件事**（告诉用户「回面板去，凭据由面板
 * 写」），差异只有标题与说明文字。各写一份必然漂移 —— 上一轮 codearts 的页面
 * 就出现过「文案说有脚本、实际没有」这种只有一处改到的问题。
 * 故这里只保留**一个**渲染函数，两家传不同文案。
 */
export function loginCallbackPage(input: {
  status: number
  ok: boolean
  title: string
  detail: string
}): Response {
  const color = input.ok ? '#1a7f37' : '#b42318'
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,'Segoe UI',sans-serif">
<main style="max-width:640px;margin:12vh auto;padding:28px 32px;background:#161b22;border:1px solid #30363d;border-radius:12px">
<h1 style="margin:0 0 12px;font-size:20px;color:${color}">${escapeHtml(input.title)}</h1>
<p style="margin:0 0 18px;line-height:1.7;font-size:14px;color:#c9d1d9">${escapeHtml(input.detail)}</p>
<p style="margin:0 0 8px;line-height:1.7;font-size:14px;color:#8b949e">
凭据由<b>面板</b>负责写入（本页不写任何凭据）。请回到面板查看结果，无需关闭本页。
</p>
<p style="margin:18px 0 0"><a href="/panel/" style="color:#58a6ff;font-size:14px">返回管理面板</a></p>
</main>
</body>
</html>`
  return new Response(body, {
    status: input.status,
    headers: { ...securityHeaders(), 'content-type': 'text/html; charset=utf-8' },
  })
}

/** HTML 转义（回调页会插入上游原文，必须转义）。 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 从华为回调的 query 里解出 `state` 与 `secret`（**纯函数**）。
 *
 * ## ⚠️ 为什么必须抽出来（而不是留在回调处理器里）
 *
 * 「手动粘贴回调链接」那条路径（`/admin/providers/login/submit-callback`）也要
 * 解析**同一种** URL。若在那边再写一遍参数提取，就会出现两份实现 ——
 * 而本仓库反复踩过「同一个 bug 只修一半」（`parseSseLine` 那次最典型：
 * 一处容忍 `data:` 无空格、另一处不容忍，于是错误帧永远扫不到）。
 *
 * 故判据只此一份：回调处理器与手动提交都调它。
 *
 * ## 三种完成信号都要认（实测）
 *
 * 1. `?secret=<值>` —— 标准形态；
 * 2. `?fingerprint=<base64(URL)>` —— 解出内层 URL，从它的 query 取 token；
 *    ⚠️ 实测它**未必带 token**（可能只是 `/doer/login?...` 自身地址）；
 * 3. `?token=` / `access_token` / `accessToken` / `authCode` —— 直接回传。
 *
 * @returns `secret` 为**空串**表示「还没完成」（不是错误）
 */
export function parseCodeArtsCallbackQuery(
  search: URLSearchParams,
): { state: string; secret: string; fingerprintToken: string } {
  let state = search.get('state') ?? ''
  let secret = search.get('secret') ?? ''

  // ② `fingerprint` 内层 URL 的 token（解不出就留空，不当作错误）
  let fingerprintToken = ''
  const fingerprintRaw = search.get('fingerprint') ?? ''
  if (fingerprintRaw !== '') {
    try {
      // Workers 里没有 Buffer，用 atob 解 base64（含 URL-safe 变体）
      const normalized = fingerprintRaw.replaceAll('-', '+').replaceAll('_', '/')
      const decoded = atob(normalized)
      const inner = new URLSearchParams(new URL(decoded).search)
      fingerprintToken = inner.get('token')
        ?? inner.get('access_token')
        ?? inner.get('accessToken')
        ?? inner.get('authCode')
        ?? ''
    } catch {
      // 解码失败：不当作错误（它可能只是我们看不懂的中间态），继续走 secret 分支
    }
  }

  // ⚠️ 最坏情况：上游把 `?secret=` 直接拼在了已有 query 后面，
  // 于是 state 变成 `"<state>?secret=<secret>"`。剥出来，否则两边都拿不到。
  const questionMark = state.indexOf('?')
  if (questionMark >= 0) {
    const inner = new URLSearchParams(state.slice(questionMark + 1))
    if (secret === '') secret = inner.get('secret') ?? ''
    state = state.slice(0, questionMark)
  }

  // ③ 直接回传 token
  const directToken = search.get('token')
    ?? search.get('access_token')
    ?? search.get('accessToken')
    ?? search.get('authCode')
    ?? ''
  if (directToken !== '') secret = secret === '' ? directToken : secret

  return { state, secret, fingerprintToken }
}
