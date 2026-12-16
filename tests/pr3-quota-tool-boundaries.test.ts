/**
 * PR3「配额与工具边界」回归测试。
 *
 * 覆盖：子密钥配额原子预留/结算/释放（真实 SQLite）、存量计数种入、
 * 过期预留回收、鉴权失败滑动窗口限速、http_get 端口/userinfo/自身域名/
 * 重定向复检/超大 chunk 截断、正则灾难性模式防护与增量匹配、
 * Python 执行预算（死循环/大 range/大内存/正常脚本）、工具多桶限速与并发租约。
 *
 * 全部走真实 SQLite（node:sqlite）与 mock fetch，零真实请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import {
  checkAuthFailureRate,
  clearAuthFailures,
  migrate,
  readApiKeyUsageRow,
  recordAuthFailure,
  releaseApiKeyReservation,
  reserveApiKeyQuota,
  seedApiKeyUsageRow,
  settleApiKeyReservation,
  type SqlStorage,
} from '../src/store/db.ts'
import type { ApiKeyLimits } from '../src/store/apikeys.ts'
import { estimateRequestTokens } from '../src/gateway/authz.ts'
import { isAllowedFetchUrl, regexCatastropheRisk, runTool } from '../src/chat/tools.ts'
import { runMicroPython } from '../src/chat/micropython.ts'
import { acquireToolLease, migrateChat, releaseToolLease, takeToolQuotas } from '../src/chat/sql.ts'
import { nodeSqlAdapter } from '../src/chat/sql-adapter.ts'

const require = createRequire(import.meta.url)

interface DatabaseSyncLike {
  exec(query: string): void
  prepare(query: string): {
    all(...bindings: unknown[]): unknown[]
    run(...bindings: unknown[]): { changes: number | bigint }
  }
}

/** 把 node:sqlite 包成 DO SqlStorage 形状（与 PR2 测试同一 harness）。 */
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

const NOW = 1_800_000_000_000

function limits(patch: Partial<ApiKeyLimits> = {}): ApiKeyLimits {
  return {
    maxRequests: 0, maxTokens: 0, windowHours: 24,
    models: [], allowedIps: [], expiresAt: 0, ...patch,
  }
}

let seq = 0
function reserve(
  sql: SqlStorage,
  patch: Partial<ApiKeyLimits>,
  estimatedTokens: number,
  now = NOW,
  ttlMs = 30 * 60 * 1000,
) {
  seq += 1
  return reserveApiKeyQuota(sql, {
    id: 'key-1', limits: limits(patch), ip: '203.0.113.7', model: 'm',
    estimatedTokens, reservationId: `r-${seq}`, now, ttlMs,
  })
}

// ─────────────────────────── A. 配额原子预留/结算 ───────────────────────────

test('🔴 配额：并发预留打不穿 maxRequests（同步原子判定）', () => {
  const sql = makeSql()
  const results = Array.from({ length: 20 }, () => reserve(sql, { maxRequests: 5 }, 0))
  assert.equal(results.filter((r) => r.ok).length, 5, '只应放行 5 次')
  assert.equal(readApiKeyUsageRow(sql, 'key-1')?.requests, 5)
  assert.equal(readApiKeyUsageRow(sql, 'key-1')?.rejected, 15, '拒绝也要记账（不丢）')
})

test('🔴 配额：token 预留占额，第二个请求被拒；结算实际值后额度恢复', () => {
  const sql = makeSql()
  const first = reserve(sql, { maxTokens: 1000 }, 900)
  assert.equal(first.ok, true)
  const second = reserve(sql, { maxTokens: 1000 }, 200)
  assert.equal(second.ok, false, '已预留 900 时再预留 200 应超 1000 被拒')
  if (first.ok) {
    const settled = settleApiKeyReservation(sql, {
      reservationId: first.reservationId, input: 100, output: 50,
      ip: '203.0.113.7', model: 'm', now: NOW + 1,
    })
    assert.equal(settled, true)
  }
  const usage = readApiKeyUsageRow(sql, 'key-1')
  assert.equal(usage?.reservedTokens, 0, '结算后预留应退掉')
  assert.equal((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0), 150, '按实际 usage 记账')
  assert.equal(reserve(sql, { maxTokens: 1000 }, 800).ok, true, '结算后额度恢复')
})

test('🔴 配额：失败释放退 token 预留但不退请求数；重复结算不双记', () => {
  const sql = makeSql()
  const first = reserve(sql, { maxRequests: 10, maxTokens: 1000 }, 900)
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(releaseApiKeyReservation(sql, { reservationId: first.reservationId, now: NOW + 1 }), true)
  assert.equal(releaseApiKeyReservation(sql, { reservationId: first.reservationId, now: NOW + 2 }), false, '重复释放幂等')
  let usage = readApiKeyUsageRow(sql, 'key-1')
  assert.equal(usage?.reservedTokens, 0)
  assert.equal(usage?.requests, 1, '请求数不退（失败也消耗了一次调用）')
  // 释放后结算仍补记实际 token（聚合换渠道成功场景），且只记一次
  assert.equal(settleApiKeyReservation(sql, {
    reservationId: first.reservationId, input: 10, output: 5, ip: '', model: 'm', now: NOW + 3,
  }), true)
  assert.equal(settleApiKeyReservation(sql, {
    reservationId: first.reservationId, input: 10, output: 5, ip: '', model: 'm', now: NOW + 4,
  }), false, '重复结算不双记')
  usage = readApiKeyUsageRow(sql, 'key-1')
  assert.equal((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0), 15)
})

test('⚠️ 配额：过期未结算预留被回收，不永久吃配额', () => {
  const sql = makeSql()
  const first = reserve(sql, { maxTokens: 1000 }, 900, NOW, 1000)
  assert.equal(first.ok, true)
  // TTL 过后下一次预留时回收
  const second = reserve(sql, { maxTokens: 1000 }, 900, NOW + 2000)
  assert.equal(second.ok, true, '过期预留回收后应能再次预留')
  assert.equal(readApiKeyUsageRow(sql, 'key-1')?.reservedTokens, 900)
})

test('⚠️ 配额：存量 KV 计数种入 SQL 不清零、不重复计算', () => {
  const sql = makeSql()
  const legacy = {
    windowStart: NOW, requests: 7, inputTokens: 100, outputTokens: 50,
    reservedTokens: 0, rejected: 2, lastAt: NOW, lastIp: '', lastModel: '',
  }
  seedApiKeyUsageRow(sql, 'key-1', legacy)
  seedApiKeyUsageRow(sql, 'key-1', legacy) // 并发首访重复种入
  const usage = readApiKeyUsageRow(sql, 'key-1')
  assert.equal(usage?.requests, 7, '存量请求数保留且只算一份')
  assert.equal(reserve(sql, { maxRequests: 8 }, 0).ok, true)
  assert.equal(reserve(sql, { maxRequests: 8 }, 0).ok, false, '存量 7 + 新 1 = 8 打满')
})

test('⚠️ 配额估算：输入粗估 + max_tokens 预留，输出封顶', () => {
  const small = estimateRequestTokens({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 })
  assert.ok(small >= 100 && small < 300, `估算应含输出预留，实际 ${small}`)
  const huge = estimateRequestTokens({ messages: [], max_tokens: 10_000_000 })
  assert.ok(huge <= 32768 + 100, '输出预留必须封顶')
  const noCap = estimateRequestTokens({ messages: [{ role: 'user', content: 'hi' }] })
  assert.ok(noCap >= 2048, '未给上限时按默认输出预留')
})

// ─────────────────────────── D. 鉴权失败限速 ───────────────────────────

test('🔴 鉴权失败：滑动窗口限速触发、逐条过期恢复、成功清零', () => {
  const sql = makeSql()
  const WINDOW = 5 * 60 * 1000
  for (let i = 0; i < 30; i += 1) {
    recordAuthFailure(sql, '203.0.113.9', NOW + i * 1000, WINDOW, 30)
  }
  const limited = checkAuthFailureRate(sql, '203.0.113.9', NOW + 30_000, WINDOW, 30)
  assert.equal(limited.limited, true, '30 次失败后应限速')
  assert.ok(limited.retryAfterMs > 0)
  assert.equal(checkAuthFailureRate(sql, '203.0.113.10', NOW + 30_000, WINDOW, 30).limited, false,
    '其他 IP 不受影响')
  // 窗口滑过后恢复
  assert.equal(checkAuthFailureRate(sql, '203.0.113.9', NOW + WINDOW + 31_000, WINDOW, 30).limited, false)
  // 成功清零
  recordAuthFailure(sql, '203.0.113.9', NOW, WINDOW, 30)
  clearAuthFailures(sql, '203.0.113.9')
  assert.equal(checkAuthFailureRate(sql, '203.0.113.9', NOW, WINDOW, 30).count, 0)
})

// ─────────────────────────── B. http_get 边界 ───────────────────────────

test('🔴 http_get：非标准端口 / userinfo / 自身域名被拒，标准端口放行', () => {
  assert.equal(isAllowedFetchUrl('https://example.com:8443/').allowed, false)
  assert.equal(isAllowedFetchUrl('http://example.com:8080/').allowed, false)
  assert.equal(isAllowedFetchUrl('https://user:pass@example.com/').allowed, false)
  assert.equal(isAllowedFetchUrl('https://example.com/', 'example.com').allowed, false, '自身域名拒绝')
  assert.equal(isAllowedFetchUrl('https://EXAMPLE.com./', 'example.com').allowed, false, '大小写/尾点归一')
  assert.equal(isAllowedFetchUrl('https://example.com:443/').allowed, true)
  assert.equal(isAllowedFetchUrl('http://example.com:80/').allowed, true)
  assert.equal(isAllowedFetchUrl('https://other.example/', 'example.com').allowed, true)
  assert.equal(isAllowedFetchUrl('http://127.0.0.1/').allowed, false, '私网拦截不回退')
})

test('🔴 http_get：重定向到非标准端口/自身域名时第二跳被拒', async () => {
  const original = globalThis.fetch
  const seen: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input))
    return new Response(null, { status: 302, headers: { location: 'https://evil.example:8443/x' } })
  }) as typeof fetch
  try {
    const outcome = await runTool('http_get', JSON.stringify({ url: 'https://public.example/start' }), {
      model: '', allowNetwork: true, selfHost: 'self.example',
    })
    assert.equal(outcome.ok, false)
    assert.match(outcome.content, /端口/)
    assert.equal(seen.length, 1, '违规第二跳不应发出请求')
  } finally {
    globalThis.fetch = original
  }
})

test('🔴 http_get：超大单 chunk 追加前截断', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response('x'.repeat(1024 * 1024), {
    status: 200, headers: { 'content-type': 'text/plain' },
  })) as typeof fetch
  try {
    const outcome = await runTool('http_get', JSON.stringify({ url: 'https://public.example/big', maxBytes: 1024 }), {
      model: '', allowNetwork: true,
    })
    assert.equal(outcome.ok, true)
    const parsed = JSON.parse(outcome.content) as { bodyBytes: number; truncated?: boolean }
    assert.equal(parsed.bodyBytes, 1024, '只应读入上限字节')
    assert.equal(parsed.truncated, true)
  } finally {
    globalThis.fetch = original
  }
})

// ─────────────────────────── C. 正则与 Python 预算 ───────────────────────────

test('🔴 正则：灾难性模式被拒，正常模式不受影响', async () => {
  assert.ok(regexCatastropheRisk('(a+)+$') !== undefined)
  assert.ok(regexCatastropheRisk('(a|aa)+$') !== undefined)
  assert.ok(regexCatastropheRisk('(\\w)\\1') !== undefined)
  assert.equal(regexCatastropheRisk('\\d{4}-\\d{2}-\\d{2}'), undefined)
  assert.equal(regexCatastropheRisk('([a-z]+)@([a-z]+)'), undefined)

  const bad = await runTool('text_transform', JSON.stringify({
    text: 'a'.repeat(50) + '!', operation: 'regex_extract', pattern: '(a+)+$',
  }), { model: '', allowNetwork: false })
  assert.equal(bad.ok, false)
  assert.match(bad.content, /回溯/)

  const good = await runTool('text_transform', JSON.stringify({
    text: 'a1 b22 c333', operation: 'regex_extract', pattern: '\\d+',
  }), { model: '', allowNetwork: false })
  assert.equal(good.ok, true)
  assert.deepEqual((JSON.parse(good.content) as { matches: string[] }).matches, ['1', '22', '333'])
})

test('⚠️ 正则：增量匹配设上限，零宽匹配不死循环', async () => {
  const many = await runTool('text_transform', JSON.stringify({
    text: 'a'.repeat(5000), operation: 'regex_extract', pattern: 'a',
  }), { model: '', allowNetwork: false })
  const parsed = JSON.parse(many.content) as { count: number; truncated?: boolean }
  assert.equal(parsed.count, 200)
  assert.equal(parsed.truncated, true)

  const zeroWidth = await runTool('text_transform', JSON.stringify({
    text: 'abc', operation: 'regex_extract', pattern: 'x*',
  }), { model: '', allowNetwork: false })
  assert.equal(zeroWidth.ok, true, '零宽匹配必须终止')
})

test('🔴 Python：死循环被预算终止，正常脚本不受影响', () => {
  const loop = runMicroPython('x = 0\nwhile True:\n    x += 1')
  assert.equal(loop.ok, false)
  assert.match(loop.error ?? '', /执行预算超限/)

  const inline = runMicroPython('while True: pass')
  assert.equal(inline.ok, false)
  assert.match(inline.error ?? '', /执行预算超限/)

  const normal = runMicroPython('print(sum(range(100)))\nfor i in range(3):\n    print(i)')
  assert.equal(normal.ok, true)
  assert.match(normal.output, /4950/)
})

test('🔴 Python：大 range / 大内存 / 大输出被预算终止', () => {
  const bigRange = runMicroPython('print(sum(range(10**9)))')
  assert.equal(bigRange.ok, false)
  assert.match(bigRange.error ?? '', /range 长度超过/)

  const bigMem = runMicroPython('x = [0] * 10000000\nprint(len(x))')
  assert.equal(bigMem.ok, false, '大内存分配应失败而非吃满 Worker')

  const bigOut = runMicroPython('print("x" * 100000)')
  assert.equal(bigOut.ok, true)
  assert.ok(bigOut.output.length < 30_000, '输出必须截断')
  assert.match(bigOut.output, /输出已截断/)
})

// ─────────────────────────── C. 工具多桶限速与并发租约 ───────────────────────────

test('🔴 工具限速：多桶原子扣减（高成本桶拒时不消耗总量桶）', () => {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike
  }
  const db = new DatabaseSync(':memory:')
  const sql = nodeSqlAdapter(db as never)
  migrateChat(sql)
  const buckets = (cost: number) => [
    { bucket: 'all', limit: 40, windowMs: 120_000, cost: 1 },
    { bucket: 'high', limit: 6, windowMs: 120_000, cost },
  ]
  assert.equal(takeToolQuotas(sql, NOW, buckets(3)).allowed, true)
  assert.equal(takeToolQuotas(sql, NOW + 1, buckets(3)).allowed, true)
  assert.equal(takeToolQuotas(sql, NOW + 2, buckets(3)).allowed, false, '高成本桶打满')
  // 被拒的那次不应消耗总量桶：普通工具仍可继续
  assert.equal(takeToolQuotas(sql, NOW + 3, [
    { bucket: 'all', limit: 40, windowMs: 120_000, cost: 1 },
  ]).allowed, true)
  const allCount = sql.exec<{ n: number }>(
    'SELECT COUNT(*) AS n FROM tool_quota_events WHERE bucket = ?', 'all',
  )[0]
  assert.equal(allCount?.n, 3, '总量桶只记成功扣减的 3 次')
})

test('🔴 工具并发租约：上限内放行、超限拒绝、释放/过期后恢复', () => {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike
  }
  const db = new DatabaseSync(':memory:')
  const sql = nodeSqlAdapter(db as never)
  migrateChat(sql)
  const a = acquireToolLease(sql, 'python', 2, NOW, 60_000)
  const b = acquireToolLease(sql, 'python', 2, NOW, 60_000)
  assert.ok(a !== undefined && b !== undefined)
  assert.equal(acquireToolLease(sql, 'python', 2, NOW, 60_000), undefined, '第三个并发应拒绝')
  assert.ok(acquireToolLease(sql, 'http', 2, NOW, 60_000) !== undefined, '不同桶互不影响')
  releaseToolLease(sql, a as string)
  assert.ok(acquireToolLease(sql, 'python', 2, NOW, 60_000) !== undefined, '释放后恢复')
  // 过期租约自动回收（持有者崩溃不永久锁死）
  assert.ok(acquireToolLease(sql, 'python', 2, NOW + 61_000, 60_000) !== undefined)
})
