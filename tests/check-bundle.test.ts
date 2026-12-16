/**
 * 行为测试：bundle 门禁脚本（`scripts/check-bundle.mjs`）。
 *
 * ## 为什么需要这条测试
 *
 * 2026-12-16：`npm run check:bundle` 在 Windows 上**静默失败**（退出码 1、零输出）。
 * 根因是 `spawnSync('npx', ...)` —— Windows 只有 `npx.cmd`，Node 不做 PATHEXT
 * 解析 ⇒ `ENOENT`；而旧代码在 `exit(r.status ?? 1)` 之前**没有打印任何东西**。
 *
 * 这违反了脚本自己写的「宁可红不可假绿」：它确实红了，但**不说为什么**。
 *
 * ⇒ 这里锁住三件事：
 * 1. 启动命令**不依赖** `npx`（存在项目内 wrangler 时必须用 node 直跑）；
 * 2. `parseBundleSize` / `withinBudget` 的判据正确（含边界）；
 * 3. `import` 该模块**不会**执行门禁（否则测试一 import 就会真跑 wrangler）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

import {
  MAX_GZIP_KIB,
  MAX_TOTAL_KIB,
  isDirectInvocation,
  parseBundleSize,
  resolveWranglerCommand,
  withinBudget,
} from '../scripts/check-bundle.mjs'

test('🔴 启动命令不得依赖 npx（Windows 上只有 npx.cmd）', () => {
  const { command, args } = resolveWranglerCommand()
  /*
   * ① 项目内 wrangler 存在时，必须用 `node <bin>/wrangler.js` 直跑。
   *    `command` 应是当前 node 可执行文件，`args[0]` 应是那个 js 文件。
   */
  const binPath = resolve('node_modules/wrangler/bin/wrangler.js')
  assert.ok(existsSync(binPath), '前置条件：node_modules/wrangler 已安装')

  assert.equal(command, process.execPath, '应该用当前 node 可执行文件启动')
  assert.equal(args.length, 1, '参数应只有一个 wrangler.js 路径')
  const first = args[0]
  assert.ok(first !== undefined, 'args[0] 必须存在')
  assert.equal(resolve(first), binPath, 'args[0] 应解析到 wrangler.js')
  assert.notEqual(command, 'npx', '🔴 不得退回到裸 npx（Windows 上不存在该可执行文件）')
})

test('⚠️ 回落路径在 Windows 上必须补 .cmd', () => {
  /*
   * 构造一个「wrangler.js 不存在」的场景：传入指向别处的假 scriptUrl，
   * 让 `../node_modules/wrangler/bin/wrangler.js` 解析到不存在的路径。
   */
  const fake = pathToFileURL(resolve('.build/no-such-dir/check-bundle.mjs')).href
  const { command, args } = resolveWranglerCommand({
    scriptUrl: fake,
    cwd: resolve('.build/no-such-dir'),
  })
  const expected = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  assert.equal(command, expected, `回落命令应为 ${expected}`)
  assert.deepEqual(args, ['wrangler'])
})

test('⚠️ parseBundleSize 解析真实格式', () => {
  const out = 'some log\nTotal Upload: 2581.47 KiB / gzip: 852.12 KiB\nmore log'
  assert.deepEqual(parseBundleSize(out), { totalKiB: 2581.47, gzipKiB: 852.12 })
  // 解析不了必须返回 undefined（由调用方报错退出，不能当成 0 而放行）
  assert.equal(parseBundleSize('no numbers here'), undefined)
})

test('⚠️ withinBudget 的边界：等于上限算通过，超过 1 KiB 即失败', () => {
  const limit = { total: MAX_TOTAL_KIB, gzip: MAX_GZIP_KIB }
  assert.equal(withinBudget({ totalKiB: MAX_TOTAL_KIB, gzipKiB: MAX_GZIP_KIB }, limit), true, '等于上限应通过')
  assert.equal(withinBudget({ totalKiB: MAX_TOTAL_KIB + 1, gzipKiB: 1 }, limit), false, 'total 超 1 KiB 应失败')
  assert.equal(withinBudget({ totalKiB: 1, gzipKiB: MAX_GZIP_KIB + 1 }, limit), false, 'gzip 超 1 KiB 应失败')
})

test('🔴 import 本模块不得执行门禁（不得真的跑 wrangler）', async () => {
  /*
   * 上一条 import 已经成功 ⇒ 说明没有副作用。
   * 这里再显式确认导出的 `main` 是函数（而不是在模块加载时就调用过）。
   */
  const mod = await import('../scripts/check-bundle.mjs')
  assert.equal(typeof mod.main, 'function', 'main 应为可调用函数，而不是加载即执行')
})
test('🔴 入口守卫：测试包不得被误判成 CLI（否则 import 就真跑 wrangler）', () => {
  /*
   * 实测踩到：本模块被 esbuild 打进 `.build/tests/check-bundle.test.mjs` 后，
   * `import.meta.url === process.argv[1]` 成立 ⇒ 守卫误触发 ⇒ 真的去 spawn
   * wrangler ⇒ 整个测试文件报错退出。
   */
  assert.equal(isDirectInvocation(['node', 'C:\\repo\\scripts\\check-bundle.mjs']), true, 'CLI 应识别为直接执行')
  assert.equal(isDirectInvocation(['node', '/repo/scripts/check-bundle.mjs']), true, 'POSIX 路径也应识别')
  assert.equal(isDirectInvocation(['node', 'C:\\repo\\.build\\tests\\check-bundle.test.mjs']), false, '🔴 测试包必须判为非 CLI')
  assert.equal(isDirectInvocation(['node']), false, '没有 argv[1] 时不得判为 CLI')
})