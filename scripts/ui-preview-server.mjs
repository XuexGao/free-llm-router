/**
 * 静态预览服务器（仅用于本轮 UI 视觉验收）。
 *
 * ⚠️ 为什么不用 `wrangler dev`：本机沙箱里 workerd 起不来
 *（它要在自己的 cwd 下创建 `miniflare-email-store`，被系统拒绝）。
 * 而本轮**禁止覆盖生产**，所以用「真实 HTML/CSS/JS + 内存 mock」的方式
 * 渲染页面做视觉验收 —— 它不验证后端逻辑（那由 935 条单测保证）。
 *
 * 用法：`node scripts/ui-preview-server.mjs <dir> [port]`
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'

const root = process.argv[2] ?? '.build/ui-preview'
const port = Number(process.argv[3] ?? 8899)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    /* ⚠️ 目录穿越防护：先 normalize 再确认仍在 root 内（`../` 会被消解）。 */
    const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '')
    const path = join(root, rel === '/' || rel === '\\' ? 'index-preview.html' : rel)
    const body = await readFile(path)
    res.writeHead(200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(body)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  }
}).listen(port, '127.0.0.1', () => {
  console.log(`ui-preview: http://127.0.0.1:${port}/index-preview.html (root=${root})`)
})