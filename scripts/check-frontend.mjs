#!/usr/bin/env node
// 前端资产最小检查（PR8）：.js.txt 无类型无 lint，先用 esbuild 做语法
// 校验（transform 不执行），挡住低级语法错误进 CI。checkJs 全量类型化
// 代价过大，列为后续；本脚本是可跑通的下限。
import { readdirSync, readFileSync } from 'node:fs'
import { transformSync } from 'esbuild'

const dir = new URL('../src/panel/assets/', import.meta.url)
let failed = 0
for (const name of readdirSync(dir).filter((n) => n.endsWith('.js.txt')).sort()) {
  const code = readFileSync(new URL(name, dir), 'utf8')
  try {
    transformSync(code, { loader: 'js', target: 'es2022' })
    console.log(`ok ${name}`)
  } catch (e) {
    failed += 1
    console.error(`FAIL ${name}: ${e.message}`)
  }
}
if (failed > 0) process.exit(1)
