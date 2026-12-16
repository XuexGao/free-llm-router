/**
 * PR2「凭据与续期收口」回归测试。
 *
 * 覆盖：登录会话加密落库 + state 哈希 + 单次消费 + 存量明文兼容升级、
 * 续期统一入口（并发只消费一次 RT / 重读比对 / 跨 isolate 租约等待）、
 * 重定向凭据边界（白名单外与 HTTP 降级不跟随）、env 上游 HTTPS 校验、
 * TaskRunner 旧状态清洗与删账号 purge 接线。
 *
 * 全部走真实 SQLite（node:sqlite）与 mock fetch，零真实请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import {
  deleteProgress,
  migrate,
  readProgress,
  releaseRefreshLease,
  tryAcquireRefreshLease,
  writeLoginSession,
  writeProgress,
  type SqlStorage,
} from '../src/store/db.ts'
import {
  consumeLoginSessionDecrypted,
  getLoginSessionDecrypted,
  hashLoginState,
  saveLoginSessionEncrypted,
} from '../src/store/login-session.ts'
import { refreshAndPersist, type RefreshPool } from '../src/providers/refresh-service.ts'
import { credentialFetch } from '../src/providers/outbound.ts'
import { resolveUpstream, type Env } from '../src/env.ts'
import { fetchMinimaxIdentity } from '../src/providers/minimax.ts'
import type { ProviderCredential } from '../src/providers/types.ts'

const require = createRequire(import.meta.url)

interface DatabaseSyncLike {
  exec(query: string): void
  prepare(query: string): {
    all(...bindings: unknown[]): unknown[]
    run(...bindings: unknown[]): { changes: number | bigint }
  }
}

/** 把 node:sqlite 包成 DO SqlStorage 形状（exec 返回带 toArray/rowsWritten 的游标）。 */
function makeSql(): { sql: SqlStorage; dump: (table: string) => string } {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike
  }
  const db = new DatabaseSync(':memory:')
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (/^\s*select/i.test(query)) {
        const rows = db.prepare(query).all(...bindings)
        return { toArray: () => rows, rowsWritten: 0 }
      }
      const result = db.prepare(query).run(...bindings)
      return { toArray: () => [], rowsWritten: Number(result.changes) }
    },
  } as unknown as SqlStorage
  migrate(sql)
  return {
    sql,
    dump: (table: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()),
  }
}

const KEY = 'test-credential-key-0123456789abcdef'

function credential(patch: Partial<ProviderCredential> = {}): ProviderCredential {
  return {
    provider: 'minimax',
    uid: 'u1',
    accessToken: 'at-old',
    refreshToken: 'rt-old',
    expiresAt: Date.now() + 60_000,
    nickname: 'n',
    extras: {},
    ...patch,
  }
}

// ─────────────────────── 登录会话 ───────────────────────

test('🔴 登录会话加密落库：存储中无 state 原文、无 secret 明文', async () => {
  const { sql, dump } = makeSql()
  const state = 'state-capability-xyz'
  await saveLoginSessionEncrypted(sql, KEY, state, { kind: 'codearts', secret: 's3cr3t-value' }, Date.now() + 600_000)
  const raw = dump('login_sessions')
  assert.ok(!raw.includes(state), 'state 原文不得落库')
  assert.ok(!raw.includes('s3cr3t-value'), 'secret 明文不得落库')
  assert.ok(raw.includes(await hashLoginState(state)), 'key 应为 state 的 SHA-256 哈希')

  const got = await getLoginSessionDecrypted(sql, KEY, state, Date.now()) as { secret: string }
  assert.equal(got.secret, 's3cr3t-value')
})

test('🔴 登录会话单次消费：consume 后第二次必得 undefined', async () => {
  const { sql } = makeSql()
  const state = 'state-once'
  await saveLoginSessionEncrypted(sql, KEY, state, { credential: { accessToken: 'at' } }, Date.now() + 600_000)
  const first = await consumeLoginSessionDecrypted(sql, KEY, state, Date.now()) as { credential: unknown }
  assert.ok(first.credential !== undefined)
  assert.equal(await consumeLoginSessionDecrypted(sql, KEY, state, Date.now()), undefined)
  assert.equal(await getLoginSessionDecrypted(sql, KEY, state, Date.now()), undefined)
})

test('⚠️ 存量明文会话可读且读后就地升级（进行中的登录不失效）', async () => {
  const { sql, dump } = makeSql()
  const state = 'legacy-state'
  const expiresAt = Date.now() + 600_000
  // PR2 之前的形态：key=state 原文、payload 明文 JSON
  writeLoginSession(sql, state, JSON.stringify({ kind: 'trae', callback: { refreshToken: 'rt-legacy' } }), expiresAt)

  const got = await getLoginSessionDecrypted(sql, KEY, state, Date.now()) as { kind: string }
  assert.equal(got.kind, 'trae', '旧会话必须能读')
  const raw = dump('login_sessions')
  assert.ok(!raw.includes('rt-legacy'), '升级后明文材料必须消失')
  assert.ok(!raw.includes(state), '升级后 state 原文 key 必须消失')
  // 升级后仍可正常读（走加密路径）
  const again = await getLoginSessionDecrypted(sql, KEY, state, Date.now()) as { kind: string }
  assert.equal(again.kind, 'trae')
})

test('⚠️ 未配 CREDENTIAL_KEY 时保存登录会话 fail-closed（不静默明文）', async () => {
  const { sql, dump } = makeSql()
  await assert.rejects(
    saveLoginSessionEncrypted(sql, undefined, 's', { secret: 'x' }, Date.now() + 1000),
    /CREDENTIAL_KEY/,
  )
  assert.equal(dump('login_sessions'), '[]')
})

// ─────────────────────── 续期租约（db 层） ───────────────────────

test('🔴 续期租约互斥：同一账号只有一个持有者，过期可接管', () => {
  const { sql } = makeSql()
  const now = 1_000_000
  assert.equal(tryAcquireRefreshLease(sql, 'u1', 'owner-a', now + 90_000, now), true)
  assert.equal(tryAcquireRefreshLease(sql, 'u1', 'owner-b', now + 90_000, now), false, '租约期内别人抢不到')
  assert.equal(tryAcquireRefreshLease(sql, 'u2', 'owner-b', now + 90_000, now), true, '不同账号互不影响')
  // 释放只删自己那把
  releaseRefreshLease(sql, 'u1', 'owner-b')
  assert.equal(tryAcquireRefreshLease(sql, 'u1', 'owner-b', now + 90_000, now), false, '误删别人的租约不生效')
  releaseRefreshLease(sql, 'u1', 'owner-a')
  assert.equal(tryAcquireRefreshLease(sql, 'u1', 'owner-b', now + 90_000, now), true)
  // 过期接管
  assert.equal(tryAcquireRefreshLease(sql, 'u1', 'owner-c', now + 200_000, now + 100_000), true, '租约过期后可接管')
})

// ─────────────────────── 续期统一入口 ───────────────────────

function fakePool(initial: ProviderCredential): RefreshPool & { stored: ProviderCredential } {
  const pool = {
    stored: initial,
    getCredential: async () => pool.stored,
    putCredential: async (_uid: string, fresh: unknown) => { pool.stored = fresh as ProviderCredential },
  }
  return pool
}

test('🔴 并发续期只消费一次 RT（统一入口单飞）', async () => {
  const held = credential()
  const pool = fakePool(held)
  let calls = 0
  const refresh = async (c: ProviderCredential): Promise<ProviderCredential> => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { ...c, accessToken: 'at-new', refreshToken: 'rt-new' }
  }
  const results = await Promise.all([0, 1, 2].map(() => refreshAndPersist({
    pool, realm: 'cn', providerId: 'minimax', credential: held, refresh,
  })))
  assert.equal(calls, 1, `并发 3 次只应消费一次 RT，实际 ${calls}`)
  assert.ok(results.every((r) => r.refreshToken === 'rt-new'))
  assert.equal(pool.stored.refreshToken, 'rt-new', '新凭据必须落盘')
})

test('🔴 重读比对：已被别人刷新时直接用新凭据，不再消费旧 RT', async () => {
  const held = credential()
  const newer = credential({ accessToken: 'at-newer', refreshToken: 'rt-newer' })
  const pool = fakePool(newer)
  let calls = 0
  const got = await refreshAndPersist({
    pool, realm: 'cn', providerId: 'minimax', credential: held,
    refresh: async (c) => { calls += 1; return c },
  })
  assert.equal(calls, 0, '凭据已换代时绝不能再消费旧 RT')
  assert.equal(got.refreshToken, 'rt-newer')
})

test('🔴 跨 isolate 租约被占时等待，持有者续完后用新凭据返回', async () => {
  const held = credential()
  const newer = credential({ accessToken: 'at-other', refreshToken: 'rt-other' })
  let stored: ProviderCredential = held
  let leaseTries = 0
  const pool: RefreshPool = {
    getCredential: async () => stored,
    putCredential: async (_uid, fresh) => { stored = fresh as ProviderCredential },
    tryAcquireRefreshLease: async () => {
      leaseTries += 1
      if (leaseTries >= 3) {
        // 模拟别的 isolate 续完并落盘、释放租约
        stored = newer
        return true
      }
      return false
    },
    releaseRefreshLease: async () => {},
  }
  let calls = 0
  const got = await refreshAndPersist({
    pool, realm: 'global', providerId: 'minimaxintl', credential: held,
    refresh: async (c) => { calls += 1; return c },
    pollMs: 1,
    sleep: async () => {},
  })
  assert.equal(calls, 0, '等待期间别人已续完，不得再消费 RT')
  assert.equal(got.refreshToken, 'rt-other')
})

test('⚠️ 租约长期被占且凭据未更新时超时抛错（不无租约裸续）', async () => {
  const held = credential()
  const pool: RefreshPool = {
    getCredential: async () => held,
    putCredential: async () => {},
    tryAcquireRefreshLease: async () => false,
    releaseRefreshLease: async () => {},
  }
  let tick = 0
  await assert.rejects(
    refreshAndPersist({
      pool, realm: 'cn', providerId: 'minimax', credential: held,
      refresh: async (c) => c,
      waitMs: 10, pollMs: 1,
      sleep: async () => { tick += 5 },
      now: () => 1_000_000 + tick,
    }),
    /续期正在进行中/,
  )
})

// ─────────────────────── 重定向凭据边界 ───────────────────────

interface RecordedCall { url: string; init: RequestInit }

function recordingFetcher(responses: Response[]): { fetcher: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  let i = 0
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    const res = responses[Math.min(i, responses.length - 1)] as Response
    i += 1
    return res
  }) as typeof fetch
  return { fetcher, calls }
}

function redirectTo(location: string, status = 307): Response {
  return new Response(null, { status, headers: { location } })
}

test('🔴 重定向到白名单外主机不跟随：凭据与 body 不外发', async () => {
  const { fetcher, calls } = recordingFetcher([redirectTo('https://evil.example.com/steal')])
  const res = await credentialFetch('https://agent.minimax.cn/v1/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer secret' },
    body: '{"prompt":"hi"}',
  }, { fetcher, allowedHosts: ['agent.minimax.cn', 'account.minimax.cn'] })
  assert.equal(res.status, 307, '不合规重定向原样返回，由调用方按失败处理')
  assert.equal(calls.length, 1, '绝不能向白名单外主机发第二跳')
})

test('🔴 重定向降级 HTTP 不跟随', async () => {
  const { fetcher, calls } = recordingFetcher([redirectTo('http://agent.minimax.cn/v1/messages')])
  const res = await credentialFetch('https://agent.minimax.cn/v1/messages', {
    method: 'POST', headers: { Authorization: 'Bearer secret' }, body: '{}',
  }, { fetcher, allowedHosts: ['agent.minimax.cn'] })
  assert.equal(res.status, 307)
  assert.equal(calls.length, 1)
})

test('⚠️ 白名单内跨主机重定向正常跟随并带凭据与 body', async () => {
  const { fetcher, calls } = recordingFetcher([
    redirectTo('https://account.minimax.cn/v1/messages'),
    new Response('ok', { status: 200 }),
  ])
  const res = await credentialFetch('https://agent.minimax.cn/v1/messages', {
    method: 'POST', headers: { Authorization: 'Bearer secret' }, body: '{"a":1}',
  }, { fetcher, allowedHosts: ['agent.minimax.cn', 'account.minimax.cn'] })
  assert.equal(res.status, 200)
  assert.equal(calls.length, 2)
  assert.equal(calls[1]?.url, 'https://account.minimax.cn/v1/messages')
  assert.equal(calls[1]?.init.body, '{"a":1}', '307 必须重发 body')
  assert.equal((calls[1]?.init.headers as Record<string, string>)['Authorization'], 'Bearer secret')
})

test('⚠️ 同主机重定向默认跟随；跳数有上限', async () => {
  const ok = recordingFetcher([redirectTo('/next'), new Response('ok', { status: 200 })])
  const res = await credentialFetch('https://api.example.com/a', {}, { fetcher: ok.fetcher })
  assert.equal(res.status, 200)
  assert.equal(ok.calls[1]?.url, 'https://api.example.com/next')

  const loop = recordingFetcher([redirectTo('/loop')])
  const capped = await credentialFetch('https://api.example.com/a', {}, { fetcher: loop.fetcher, maxRedirects: 3 })
  assert.equal(capped.status, 307)
  assert.equal(loop.calls.length, 4, '首发 + 最多跟随 3 跳')
})

test('🔴 初始 URL 非 HTTPS 直接拒绝；loopback HTTP 放行（本地 mock）', async () => {
  const { fetcher, calls } = recordingFetcher([new Response('ok', { status: 200 })])
  await assert.rejects(
    credentialFetch('http://api.example.com/a', {}, { fetcher }),
    /HTTPS/,
  )
  assert.equal(calls.length, 0, '拒绝必须发生在发请求之前')
  const res = await credentialFetch('http://127.0.0.1:8787/a', {}, { fetcher })
  assert.equal(res.status, 200)
})

test('🔴 env 上游 base 强制 HTTPS（loopback 例外）', () => {
  assert.throws(
    () => resolveUpstream({ UPSTREAM_CHAT_BASE: 'http://copilot.tencent.com' } as Env),
    /UPSTREAM_CHAT_BASE 必须是 HTTPS/,
  )
  assert.throws(
    () => resolveUpstream({ UPSTREAM_WEB_BASE: 'not-a-url' } as Env),
    /不是合法 URL/,
  )
  const local = resolveUpstream({ UPSTREAM_CHAT_BASE: 'http://localhost:9999/' } as Env)
  assert.equal(local.chat, 'http://localhost:9999', 'loopback mock 放行且去掉尾斜杠')
  assert.equal(resolveUpstream({} as Env).chat, 'https://copilot.tencent.com')
})

test('🔴 minimax 身份查询重定向到任意主机时不带凭据跟随', async () => {
  let calls = 0
  const fetcher = (async () => {
    calls += 1
    return redirectTo('https://evil.example.com/collect')
  }) as unknown as typeof fetch
  const name = await fetchMinimaxIdentity('minimax', credential(), AbortSignal.timeout(5_000), fetcher)
  assert.equal(name, undefined)
  assert.equal(calls, 1, '身份查询的 Authorization 不得被重定向带走')
})

// ─────────────────────── TaskRunner ───────────────────────

test('⚠️ deleteProgress 清掉任务进度（purge 的存储层）', () => {
  const { sql } = makeSql()
  writeProgress(sql, 'u1', '{"queue":[]}', 1000)
  assert.ok(readProgress(sql, 'u1') !== undefined)
  deleteProgress(sql, 'u1')
  assert.equal(readProgress(sql, 'u1'), undefined)
})

test('🔴 删账号连带 purge TaskRunner，任务上下文不再带令牌（接线断言）', () => {
  const index = readFileSync('src/index.ts', 'utf8')
  assert.ok(/TASK_RUNNER\.get\(env\.TASK_RUNNER\.idFromName\(body\.uid\)\)\.purge\(body\.uid\)/.test(index),
    '删账号入口必须 purge 对应 TaskRunner')
  assert.ok(!/accessToken: credential\.accessToken,\n\s+plan:/.test(index),
    'startRun 调用不得再传 accessToken 进持久化上下文')

  const runner = readFileSync('src/taskrunner/TaskRunnerDO.ts', 'utf8')
  assert.ok(runner.includes('sanitizeRunContext'), 'TaskRunner 必须清洗上下文（含存量旧状态）')
  assert.ok(runner.includes('pool.getCredential(context.uid)'), '每步必须向账号池现取凭据')
  assert.ok(runner.includes('async purge('), 'TaskRunnerDO 必须提供 purge')
})
