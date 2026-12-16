/**
 * 行为级测试：**模型白名单在所有入口上一致生效**（2026-12-14 要求 P1）。
 *
 * ## 为什么必须是行为测试
 *
 * 上一轮我用的是源码断言 —— 它能防「改回去」，但**不能**证明运行时正确。
 * 审查也指出：`/v1/responses` 与 `/v1/messages` 是独立处理函数，
 * 必须确认它们具备**同等**的完整请求白名单检查。
 *
 * 这里直接调用四个真实 handler（不是复刻逻辑），断言：
 * - 未授权模型 → 403，且**不触达账号池**（说明检查在选号/上游之前）；
 * - 授权模型 → 不返回 403；
 * - `peekModel()` 只能读前 64 KiB 且取**第一个** `model`，所以：
 *   - 把 model 放到 64 KiB 之后（peek 得空串）→ 仍必须 403；
 *   - 重复键（peek 取第一个、`JSON.parse` 取最后一个）→ 仍必须 403；
 * - 畸形 JSON → 400（不是 500，也不是放行）。
 *
 * ⚠️ 这些测试**不依赖** `peekModel`：它们断言的是「完整解析后」的判据。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { handleChatCompletions } from '../src/gateway/server.ts'
import { handleResponses } from '../src/gateway/responses.ts'
import { handleMessages, handleCountTokens } from '../src/gateway/messages.ts'
import type { SubkeyContext } from '../src/gateway/authz.ts'
import type { Env } from '../src/env.ts'

/** 允许的模型。 */
const ALLOWED = 'buddy/allowed-model'
/** 未授权的模型。 */
const FORBIDDEN = 'buddy/forbidden-model'

/**
 * 造一个**会记录所有访问**的 env，并把每个方法替换成桩。
 *
 * ⚠️ 手法说明：我们**不禁止**访问账号池（授权通过的用例本来就会走到选号），
 * 只**记录**有没有走进去。被拒的用例断言 `touched()` 为空 ——
 * 那才证明「白名单在选号之前生效」，而不只是「状态码碰巧是 403」。
 */
function trapEnv(): { env: Env, touched: () => string[] } {
  const calls: string[] = []
  const stub = (area: string) => new Proxy({}, {
    get(_t: unknown, prop: string) {
      calls.push(`${area}.${prop}`)
      return async () => {
        // 账号池桩：让「授权通过」的用例能继续往下走，走到「没有可用账号」为止
        if (prop === 'listAccounts') return []
        if (prop === 'wafGateActive') return false
        // PR3 配额预留：授权用例应能继续走到选号（无账号为止）
        if (prop === 'reserveApiKeyQuota') return { ok: true, reservationId: 'test-reservation' }
        return undefined
      }
    },
  }) as never
  const env = {
    API_KEY: 'admin-secret',
    ACCOUNT_POOL: {
      idFromName: (name: string) => { calls.push(`ACCOUNT_POOL.idFromName:${name}`); return name },
      get: () => stub('ACCOUNT_POOL.get'),
    },
    CHAT_STORE: {
      idFromName: (name: string) => { calls.push(`CHAT_STORE.idFromName:${name}`); return name },
      get: () => stub('CHAT_STORE.get'),
    },
  } as unknown as Env
  return { env, touched: () => calls }
}

/** 受限子密钥上下文。 */
function subkeyWith(models: string[]): SubkeyContext {
  return {
    record: {
      id: 'key-1',
      name: 'restricted',
      hash: 'h',
      prefix: 'sk-test',
      createdAt: 0,
      lastUsedAt: 0,
      enabled: true,
      limits: { maxRequests: 0, maxTokens: 0, windowHours: 24, models, allowedIps: [], expiresAt: 0 },
    },
    ip: '203.0.113.7',
  } as unknown as SubkeyContext
}

function postJson(path: string, body: string): Request {
  return new Request(`https://example.com${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
}

// ─────────────────────── /v1/chat/completions ───────────────────────

test('🔴 chat：未授权模型必须 403，且不触达账号池', async () => {
  const { env, touched } = trapEnv()
  const request = postJson('/v1/chat/completions', JSON.stringify({
    model: FORBIDDEN,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleChatCompletions(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '必须 403')
  const body = await result.response.text()
  assert.match(body, /forbidden-model/, '错误里应带被拒的模型名')
  assert.deepEqual(touched(), [], '🔴 白名单必须在任何账号池访问之前')
})

test('🔴 chat：重复 model 键（peek 取第一个、parse 取最后一个）也必须被拦', async () => {
  const { env, touched } = trapEnv()
  /*
   * `peekModel` 用正则取**第一个** `model`（allowed），而 `JSON.parse`
   * 取**最后一个**（forbidden）。这正是审查指出的「解析不一致」绕过。
   */
  const body = `{"model":"${ALLOWED}","messages":[{"role":"user","content":"hi"}],"model":"${FORBIDDEN}"}`
  const result = await handleChatCompletions(postJson('/v1/chat/completions', body), env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '🔴 必须以实际解析值为准（最后一个键）')
  assert.deepEqual(touched(), [])
})

test('🔴 chat：model 藏在 64 KiB 之后（peek 读不到）也必须被拦', async () => {
  const { env, touched } = trapEnv()
  const padding = 'x'.repeat(70 * 1024)
  const body = `{"messages":[{"role":"user","content":"${padding}"}],"model":"${FORBIDDEN}"}`
  const result = await handleChatCompletions(postJson('/v1/chat/completions', body), env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '🔴 peek 读不到不等于放行')
  assert.deepEqual(touched(), [])
})

test('⚠️ chat：授权模型不得返回 403（放行到后续流程）', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/chat/completions', JSON.stringify({
    model: ALLOWED,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleChatCompletions(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.notEqual(result.response.status, 403, '授权模型不该被拒')
})

test('🔴 chat：畸形 JSON 必须 400（不是 500、不是放行）', async () => {
  const { env } = trapEnv()
  const result = await handleChatCompletions(postJson('/v1/chat/completions', '{not json'), env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 400)
})

test('⚠️ chat：主密钥（无 subkey）不受白名单约束', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/chat/completions', JSON.stringify({
    model: FORBIDDEN,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleChatCompletions(request, env, 'cn', undefined, undefined)
  assert.notEqual(result.response.status, 403, '主密钥不该被白名单拦')
})

// ─────────────────────── /v1/responses ───────────────────────

test('🔴 responses：未授权模型必须 403，且不触达账号池', async () => {
  const { env, touched } = trapEnv()
  const request = postJson('/v1/responses', JSON.stringify({
    model: FORBIDDEN,
    input: 'hi',
  }))
  const result = await handleResponses(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '🔴 responses 必须有同等白名单')
  assert.deepEqual(touched(), [])
})

test('🔴 responses：重复 model 键也必须被拦', async () => {
  const { env } = trapEnv()
  const body = `{"model":"${ALLOWED}","input":"hi","model":"${FORBIDDEN}"}`
  const result = await handleResponses(postJson('/v1/responses', body), env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403)
})

test('⚠️ responses：授权模型不得返回 403', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/responses', JSON.stringify({ model: ALLOWED, input: 'hi' }))
  const result = await handleResponses(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.notEqual(result.response.status, 403)
})

// ─────────────────────── /v1/messages ───────────────────────

test('🔴 messages：未授权模型必须 403，且不触达账号池', async () => {
  const { env, touched } = trapEnv()
  const request = postJson('/v1/messages', JSON.stringify({
    model: FORBIDDEN,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleMessages(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '🔴 messages 必须有同等白名单')
  assert.deepEqual(touched(), [])
})

test('🔴 messages：重复 model 键也必须被拦', async () => {
  const { env } = trapEnv()
  const body = `{"model":"${ALLOWED}","max_tokens":16,"messages":[{"role":"user","content":"hi"}],"model":"${FORBIDDEN}"}`
  const result = await handleMessages(postJson('/v1/messages', body), env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403)
})

test('⚠️ messages：授权模型不得返回 403', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/messages', JSON.stringify({
    model: ALLOWED,
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleMessages(request, env, 'cn', undefined, subkeyWith([ALLOWED]))
  assert.notEqual(result.response.status, 403)
})

// ─────────────────────── /v1/messages/count_tokens ───────────────────────

test('🔴 count_tokens：未授权模型必须 403（此前只靠 peek，可被绕过）', async () => {
  const { env, touched } = trapEnv()
  const request = postJson('/v1/messages/count_tokens', JSON.stringify({
    model: FORBIDDEN,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleCountTokens(request, env, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 403, '🔴 count_tokens 接受 model，必须同口径校验')
  assert.deepEqual(touched(), [], '本端点不碰上游，更不该碰账号池')
})

test('⚠️ count_tokens：授权模型正常估算', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/messages/count_tokens', JSON.stringify({
    model: ALLOWED,
    messages: [{ role: 'user', content: 'hello world' }],
  }))
  const result = await handleCountTokens(request, env, subkeyWith([ALLOWED]))
  assert.equal(result.response.status, 200)
  const body = await result.response.json() as { input_tokens?: number }
  assert.ok((body.input_tokens ?? 0) > 0, '应返回非零 token 估算')
})

test('⚠️ count_tokens：白名单为空 = 不限（与其它入口同语义）', async () => {
  const { env } = trapEnv()
  const request = postJson('/v1/messages/count_tokens', JSON.stringify({
    model: FORBIDDEN,
    messages: [{ role: 'user', content: 'hi' }],
  }))
  const result = await handleCountTokens(request, env, subkeyWith([]))
  assert.equal(result.response.status, 200, '空白名单表示允许全部')
})