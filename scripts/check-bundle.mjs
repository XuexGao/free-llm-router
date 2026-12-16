#!/usr/bin/env node
// Bundle 体积预算门禁（PR8）：跑 wrangler dry-run 并解析 Total Upload。
// 阈值基于 2026-12-16 实测 gzip 约 852 KiB 留约 12% 余量；超限说明
// 新增代码/资源需要先评估 Free 计划体积与 CPU，而不是无声膨胀。
//
// ## 🔴 跨平台启动（2026-12-16 修）
//
// 原实现是 `spawnSync('npx', ['wrangler', ...])`。它在 ubuntu CI 上正常，
// 但在 **Windows 上必然失败**：
//
// - 该平台没有 `npx` 可执行文件，只有 `npx.cmd`；Node 的 `spawn`（不带
//   `shell: true`）不会做 PATHEXT 解析 ⇒ 直接 `ENOENT`。
// - 而 `r.status` 此时是 `null`，旧代码随后 `process.exit(r.status ?? 1)`
//   **在打印任何诊断之前**就退出了 ⇒ 用户只看到「退出码 1、零输出」，
//   完全不知道发生了什么。
//
// ⇒ 改为直接调 `node node_modules/wrangler/bin/wrangler.js`：
//   全平台同一条命令，不依赖 shell，也不依赖 `.bin` 下那堆 `.cmd`/`.ps1` 包装。
//   并在启动失败时**打印原因**——红了就要说清为什么。
//
// ⚠️ 两个可测试性要点（都是实测踩出来的）：
// 1. **入口守卫不能用 `import.meta.url === process.argv[1]`**：本模块会被
//    `npm test` 的 esbuild 打进测试包，届时 `import.meta.url` 变成测试包的
//    URL，守卫会误判成「以脚本身份运行」而真的去跑 wrangler。
//    ⇒ 改判 `process.argv[1]` 的文件名**恰好**是 `check-bundle.mjs`。
// 2. **路径解析不能只看 `import.meta.url`**：被打包后它指向 `.build/tests/…`，
//    `../node_modules/wrangler/…` 就不存在了。
//    ⇒ 先按脚本位置找，再按 cwd 找（`npm run` 与 CI 的 cwd 都是仓库根）。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAX_GZIP_KIB = 960
export const MAX_TOTAL_KIB = 2800

/**
 * 解析「怎么启动 wrangler」。
 *
 * @param options.scriptUrl 本文件的 URL（默认 `import.meta.url`；测试可传假值）
 * @param options.cwd 备用查找根（默认 `process.cwd()`；测试可传无效目录）
 * @returns `{ command, args }`——交给 `spawnSync` 的二元组
 *
 * ⚠️ 优先项目内的 `wrangler.js`（存在即用）。只有两处都找不到（例如依赖没装）
 *    才回落到 npx，并按平台补 `.cmd` —— 回落路径的意义是让「依赖缺失」
 *    给出可读的失败，而不是伪装成「bundle 超预算」。
 */
export function resolveWranglerCommand(options = {}) {
  const scriptUrl = options.scriptUrl ?? import.meta.url
  const cwd = options.cwd ?? process.cwd()
  const candidates = [
    fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', scriptUrl)),
    resolve(cwd, 'node_modules/wrangler/bin/wrangler.js'),
  ]
  for (const bin of candidates) {
    if (existsSync(bin)) return { command: process.execPath, args: [bin] }
  }
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  return { command: npx, args: ['wrangler'] }
}

/** 从 wrangler 输出里取出 `Total Upload` 的两个数字；解析不了返回 `undefined`。 */
export function parseBundleSize(output) {
  const m = /Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/.exec(output)
  if (m === null) return undefined
  return { totalKiB: Number(m[1]), gzipKiB: Number(m[2]) }
}

/** 是否在预算内。 */
export function withinBudget(size, limits = { total: MAX_TOTAL_KIB, gzip: MAX_GZIP_KIB }) {
  return size.totalKiB <= limits.total && size.gzipKiB <= limits.gzip
}

/** CLI 主流程。返回退出码（便于测试）。 */
export function main() {
  const { command, args } = resolveWranglerCommand()
  const r = spawnSync(command, [...args, 'deploy', '--dry-run', '--outdir=.build'], {
    encoding: 'utf8',
  })

  /*
   * ⚠️ 启动层面的失败要**先报出来**再退出。
   * 旧代码在这里沉默：spawn 失败 ⇒ status=null ⇒ 直接 exit(1)，零输出。
   */
  if (r.error !== undefined) {
    console.error(`无法启动 wrangler（${command}）：${r.error.message}`)
    console.error('提示：先在项目根执行 npm ci，确保 node_modules/wrangler 存在。')
    return 1
  }

  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  process.stdout.write(out)
  if (r.status !== 0) {
    console.error(`wrangler dry-run 失败（退出码 ${r.status ?? 'null'}）`)
    return r.status ?? 1
  }

  const size = parseBundleSize(out)
  if (size === undefined) {
    console.error('无法解析 wrangler 体积输出，门禁失败（宁可红不可假绿）')
    return 1
  }
  console.log(
    `bundle: total=${size.totalKiB} KiB (上限 ${MAX_TOTAL_KIB}), `
      + `gzip=${size.gzipKiB} KiB (上限 ${MAX_GZIP_KIB})`,
  )
  if (!withinBudget(size)) {
    console.error('bundle 超预算：请评估新增体积或有意识地上调 scripts/check-bundle.mjs 阈值并说明理由')
    return 1
  }
  return 0
}

/**
 * 是否「被当作脚本直接执行」。
 *
 * ⚠️ 必须按**文件名**判，且要求恰好是 `check-bundle.mjs`（见文件头的说明：
 * 用 `import.meta.url === process.argv[1]` 会在测试打包后被误判）。
 */
export function isDirectInvocation(argv = process.argv) {
  const entry = argv[1]
  if (entry === undefined) return false
  return /(^|[\\/])check-bundle\.mjs$/.test(entry)
}

if (isDirectInvocation()) {
  process.exit(main())
}