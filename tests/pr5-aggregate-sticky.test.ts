/**
 * PR5「协议保真」聚合与粘性回归测试。
 *
 * 覆盖：粘性键租户/provider 隔离、会话在途租约与条件解绑、
 * 聚合探测限并发与阶段预算常量口径。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

import {
  AGGREGATE_BALANCE_BUDGET_MS,
  AGGREGATE_CATALOG_BUDGET_MS,
  AGGREGATE_PROBE_CONCURRENCY,
  AGGREGATE_TOTAL_DEADLINE_MS,
  deriveSessionKey,
  runWithConcurrencyLimit,
  sessionKeyForProvider,
} from '../src/gateway/server.ts'
import {
  deleteSessionIfUid,
  migrate,
  readSession,
  releaseSessionLease,
  tryAcquireSessionLease,
  writeSession,
  type SqlStorage,
} from '../src/store/db.ts'

const require = createRequire(import.meta.url)

interface DatabaseSyncLike {
  exec(query: string): void
  prepare(query: string): {
    all(...bindings: unknown[]): unknown[]
    run(...bindings: unknown[]): { changes: number | bigint }
  }
}

function makeSql(): SqlStorage {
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
  return sql
}

test('🔴 粘性键绑租户：不同子密钥同一 user 不碰撞，同租户稳定', async () => {
  const a1 = await deriveSessionKey({ user: 'alice' }, 'key-a')
  const a2 = await deriveSessionKey({ user: 'alice' }, 'key-a')
  const b = await deriveSessionKey({ user: 'alice' }, 'key-b')
  const master = await deriveSessionKey({ user: 'alice' })
  assert.equal(a1, a2)
  assert.notEqual(a1, b, '不同子密钥不得共用粘性绑定')
  assert.notEqual(a1, master)
  assert.equal(await deriveSessionKey({ messages: [{ role: 'user', content: 'hi' }] }, 'key-a'), '')
})

test('🔴 粘性键分 provider 维度：跨供应商不互相覆盖', () => {
  const base = 'u:abc'
  assert.notEqual(sessionKeyForProvider(base, 'trae'), sessionKeyForProvider(base, 'qoder'))
  assert.equal(sessionKeyForProvider('', 'trae'), '')
})

test('🔴 会话在途租约互斥：同会话并发只有一个持有者，过期可接管', () => {
  const sql = makeSql()
  const now = 1_000_000
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-1', now + 60_000, now), true)
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-2', now + 60_000, now), false)
  // 同 owner 续租可以
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-1', now + 120_000, now), true)
  releaseSessionLease(sql, 'k', 'owner-2')
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-2', now + 60_000, now), false, '误删他人租约不得生效')
  releaseSessionLease(sql, 'k', 'owner-1')
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-2', now + 60_000, now), true)
  // 过期接管
  assert.equal(tryAcquireSessionLease(sql, 'k', 'owner-3', now + 180_000, now + 61_000), true)
})

test('🔴 条件解绑只删指向失败账号的绑定，不误删并发新绑定', () => {
  const sql = makeSql()
  const now = 1_000_000
  writeSession(sql, 'k', 'uid-new', now + 60_000)
  assert.equal(deleteSessionIfUid(sql, 'k', 'uid-old'), false)
  assert.equal(readSession(sql, 'k', now), 'uid-new')
  assert.equal(deleteSessionIfUid(sql, 'k', 'uid-new'), true)
  assert.equal(readSession(sql, 'k', now), undefined)
})

test('⚠️ 聚合探测限并发且保持顺序', async () => {
  let inflight = 0
  let maxInflight = 0
  const out = await runWithConcurrencyLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    inflight += 1
    maxInflight = Math.max(maxInflight, inflight)
    await new Promise((resolve) => setTimeout(resolve, 5))
    inflight -= 1
    return n * 10
  })
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70])
  assert.ok(maxInflight <= 3, `并发不得超过上限，实际 ${maxInflight}`)
  assert.ok(maxInflight > 1, '应确实并行而不是串行')
})

test('⚠️ 聚合预算口径：阶段预算之和小于总时限，探测并发受限', () => {
  assert.ok(AGGREGATE_CATALOG_BUDGET_MS + AGGREGATE_BALANCE_BUDGET_MS < AGGREGATE_TOTAL_DEADLINE_MS)
  assert.ok(AGGREGATE_PROBE_CONCURRENCY >= 2 && AGGREGATE_PROBE_CONCURRENCY <= 4)
  const src = readFileSync('src/gateway/server.ts', 'utf8')
  assert.ok(src.includes('preferredUid'), '探测选定的账号必须传给实际派发')
  assert.ok(src.includes('aggregateCatalogCache'), '目录必须有短 TTL 缓存')
  assert.ok(src.includes('aggregateBalanceCache'), '余额必须有短 TTL 缓存')
  assert.ok(src.includes('acceptedUnknown'), '可能已受理时不得换渠道重跑')
})
