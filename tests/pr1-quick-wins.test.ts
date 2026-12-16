/**
 * PR1「安全与正确性急修」的回归测试。
 *
 * 覆盖审查确认的急修项中适合在本文件钉住的部分：
 * Cron 供应商过滤、Responses/Messages 取消信号、停用模型直连拒绝、
 * 回调日志脱敏。random_number / Markdown / /chat 限流 / 签到 inactive
 * 分别在各自的既有测试文件里补行为用例（复用其替身与渲染 harness）。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { handleChatCompletions } from '../src/gateway/server.ts'
import type { Env } from '../src/env.ts'

test('🔴 Cron 扇出必须按供应商过滤（别家凭据不得送往腾讯任务端点）', () => {
  const src = readFileSync('src/index.ts', 'utf8')
  const sched = src.slice(src.indexOf('async function scheduled('))
  assert.ok(sched.length > 0, '必须能找到 scheduled')
  // 过滤判据与手动入口 daily-all 逐字一致
  assert.ok(
    /\(account\.provider \?\? LEGACY_PROVIDER\) === ENV_BOUND_PROVIDER/.test(sched),
    '🔴 cron 必须只扇出 ENV_BOUND_PROVIDER 的账号',
  )
  // 过滤必须在 startRun 之前生效，且循环遍历的是过滤后的集合
  const filterAt = sched.indexOf('ENV_BOUND_PROVIDER')
  const startAt = sched.indexOf('await startRun(')
  assert.ok(filterAt > 0 && startAt > filterAt, '⚠️ 过滤必须在 startRun 之前')
  assert.ok(/for \(const account of eligible\)/.test(sched), '循环应遍历过滤后的 eligible')
})

test('🔴 Responses/Messages 合成内部请求必须传递客户端取消信号', () => {
  for (const file of ['src/gateway/responses.ts', 'src/gateway/messages.ts']) {
    const src = readFileSync(file, 'utf8')
    const at = src.indexOf('const chatRequest = new Request(')
    assert.ok(at > 0, `${file} 必须能找到合成请求`)
    const block = src.slice(at, at + 600)
    assert.ok(
      /signal:\s*request\.signal/.test(block),
      `🔴 ${file} 合成请求必须传 signal: request.signal，否则客户端断开后上游继续生成`,
    )
  }
})

test('🔴 管理员停用的模型直连调用必须 403（不能只在聚合路径过滤）', async () => {
  const env = {
    ACCOUNT_POOL: {
      idFromName: (name: string) => name,
      get: () => ({
        getProviderSettings: async () => ({ disabled: [] }),
        getDisabledModels: async (provider: string) =>
          provider === 'trae' ? ['some-model'] : [],
      }),
    },
  } as unknown as Env
  const request = new Request('https://example.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'trae/some-model',
      messages: [{ role: 'user', content: '你好' }],
    }),
  })
  const result = await handleChatCompletions(request, env, 'cn')
  assert.equal(result.response.status, 403, '停用模型直连必须被拒')
  const body = JSON.parse(await result.response.text()) as {
    error: { code: string; message: string }
  }
  assert.equal(body.error.code, 'model_disabled')
  assert.match(body.error.message, /停用/)
})

test('🔴 回调日志不得记录含 state 的原始路径', () => {
  const src = readFileSync('src/index.ts', 'utf8')
  // 两处回调诊断日志与未捕获异常日志都必须走脱敏函数
  assert.ok(
    !/path=\$\{path\.slice\(0, 60\)\}/.test(src),
    '🔴 回调日志不得再打印原始 path（其中嵌着 state 能力凭证）',
  )
  const uses = src.match(/redactedPathForLog\(/g) ?? []
  assert.ok(uses.length >= 4, `脱敏函数应被定义并在三处日志使用，实际出现 ${uses.length} 次`)
  // 脱敏规则本身：回调路径的 state 段被替换为模板
  const rule = /pathname\.replace\(\/\^\(\\\/login\\\/\[\^\/\]\+\\\/callback\)\\\/\[\^\/\]\+\/, '\$1\/<state>'\)/
  assert.ok(rule.test(src), '脱敏规则应把 /login/<provider>/callback/<state> 替换为模板')
})
