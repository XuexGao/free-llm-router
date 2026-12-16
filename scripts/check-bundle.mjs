#!/usr/bin/env node
// Bundle 体积预算门禁（PR8）：跑 wrangler dry-run 并解析 Total Upload。
// 阈值基于 2026-12-16 实测 gzip 约 852 KiB 留约 12% 余量；超限说明
// 新增代码/资源需要先评估 Free 计划体积与 CPU，而不是无声膨胀。
import { spawnSync } from 'node:child_process'

const MAX_GZIP_KIB = 960
const MAX_TOTAL_KIB = 2800
const r = spawnSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir=.build'], {
  encoding: 'utf8',
})
const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
process.stdout.write(out)
if (r.status !== 0) process.exit(r.status ?? 1)
const m = /Total Upload:\s*([\d.]+) KiB \/ gzip:\s*([\d.]+) KiB/.exec(out)
if (!m) {
  console.error('无法解析 wrangler 体积输出，门禁失败（宁可红不可假绿）')
  process.exit(1)
}
const total = Number(m[1])
const gzip = Number(m[2])
console.log(`bundle: total=${total} KiB (上限 ${MAX_TOTAL_KIB}), gzip=${gzip} KiB (上限 ${MAX_GZIP_KIB})`)
if (total > MAX_TOTAL_KIB || gzip > MAX_GZIP_KIB) {
  console.error('bundle 超预算：请评估新增体积或有意识地上调 scripts/check-bundle.mjs 阈值并说明理由')
  process.exit(1)
}
