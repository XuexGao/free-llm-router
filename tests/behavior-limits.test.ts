/**
 * 行为级测试：**资源使用限制**（2026-12-14 要求 P2）。
 *
 * 覆盖：
 * 1. 工具调用速率限制（滑动窗口、按租户隔离、超限回 429 + Retry-After）；
 * 2. 分区**总字节**上限（条数没超但内容大时也要淘汰）；
 * 3. 软删除记录的**物理回收**。
 *
 * ⚠️ 全部打在真实 SQLite 上（`node:sqlite`），不是 mock ——
 * 与本项目既有 `chat-store.test.ts` 同一条纪律。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'

import {
  appendMessage as sqlAppendMessage,
  insertConversation as sqlInsertConversation,
  evictByBytes,
  migrateChat,
  purgeSoftDeleted,
  softDeleteConversation,
  takeToolQuotaRow,
  totalMessageBytes,
  type SqlLike,
} from '../src/chat/sql.ts'
import { nodeSqlAdapter } from '../src/chat/sql-adapter.ts'
import { MAX_TENANT_MESSAGE_BYTES, SOFT_DELETE_RETENTION_MS } from '../src/chat/types.ts'

function freshDb(): SqlLike {
  const db = new DatabaseSync(':memory:')
  const sql = nodeSqlAdapter(db as never)
  migrateChat(sql)
  return sql
}

/** 造一条指定字节数的消息（content 为指定长度的 'x' 字符串）。 */
function seedMessage(sql: SqlLike, conversationId: string, bytes: number, now: number): void {
  sqlAppendMessage(sql, {
    id: `m${Math.random().toString(16).slice(2, 26)}`,
    conversationId,
    role: 'user',
    content: 'x'.repeat(bytes),
    reasoning: '',
    status: 'done',
    model: '',
    createdAt: now,
    clientToken: '',
    toolCalls: '[]',
    toolResults: '[]',
  })
}

// ─────────────────────────── 总字节上限 ───────────────────────────

test('🔴 行为：总字节超限时按最旧优先淘汰（条数没超也要触发）', () => {
  const sql = freshDb()
  // 5 个会话，每个 100 KB —— 总 500 KB，但会话数远低于 500 的上限
  for (let i = 0; i < 5; i += 1) {
    const id = `c${String(i).padStart(24, '0')}`
    sqlInsertConversation(sql, { id, title: 't', model: '', params: '{}', now: 1000 + i })
    seedMessage(sql, id, 100 * 1024, 1000 + i)
  }
  const before = totalMessageBytes(sql)
  assert.ok(before > 450 * 1024, `前置条件：应有约 500 KB，实际 ${before}`)

  // 上限设为原来的一半 ⇒ 应淘汰掉最旧的若干会话
  const victims = evictByBytes(sql, Math.floor(before / 2))
  assert.ok(victims.length > 0, '必须淘汰一些会话')
  const after = totalMessageBytes(sql)
  assert.ok(after <= before / 2 + 1024, `淘汰后应低于上限，实际 ${after} vs ${Math.floor(before / 2)}`)
  // 最旧的必须是被淘汰的那批
  assert.ok(victims.includes('c' + '0'.repeat(24)), '最早创建的会话必须优先被淘汰')
})

test('⚠️ 行为：未超上限时不淘汰任何会话', () => {
  const sql = freshDb()
  const id = 'c' + '1'.repeat(24)
  sqlInsertConversation(sql, { id, title: 't', model: '', params: '{}', now: 1 })
  seedMessage(sql, id, 1024, 1)
  const victims = evictByBytes(sql, MAX_TENANT_MESSAGE_BYTES)
  assert.deepEqual(victims, [])
})

test('⚠️ 行为：上限为 0 视为「不限制」而不是「全删」', () => {
  const sql = freshDb()
  const id = 'c' + '2'.repeat(24)
  sqlInsertConversation(sql, { id, title: 't', model: '', params: '{}', now: 1 })
  seedMessage(sql, id, 1024, 1)
  assert.deepEqual(evictByBytes(sql, 0), [])
})

// ─────────────────────────── 软删除回收 ───────────────────────────

test('🔴 行为：超过保留期的软删除会话必须被物理清除', () => {
  const sql = freshDb()
  const oldId = 'c' + '3'.repeat(24)
  const freshId = 'c' + '4'.repeat(24)
  const now = Date.now()

  sqlInsertConversation(sql, { id: oldId, title: 'old', model: '', params: '{}', now: now - 30 * 86400_000 })
  sqlInsertConversation(sql, { id: freshId, title: 'fresh', model: '', params: '{}', now: now })
  seedMessage(sql, oldId, 2048, now - 30 * 86400_000)
  seedMessage(sql, freshId, 2048, now)

  // 两个都软删除，但一个很久以前删的、一个刚删的
  softDeleteConversation(sql, oldId, now - 30 * 86400_000)
  softDeleteConversation(sql, freshId, now)

  const purged = purgeSoftDeleted(sql, now, SOFT_DELETE_RETENTION_MS)
  assert.deepEqual(purged, [oldId], '只应清除超过 7 天的那个')

  // 物理上确实没了（连行都不在）
  const remaining = sql.exec<{ id: string }>('SELECT id FROM conversations')
  assert.deepEqual(remaining.map((r) => r.id), [freshId])
  // 消息也不留孤儿
  const orphans = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', oldId)[0]
  assert.equal(orphans?.n, 0)
})

test('⚠️ 行为：保留期内不回收（给误删留恢复窗口）', () => {
  const sql = freshDb()
  const id = 'c' + '5'.repeat(24)
  const now = Date.now()
  sqlInsertConversation(sql, { id, title: 't', model: '', params: '{}', now })
  softDeleteConversation(sql, id, now - 1000) // 1 秒前删的
  assert.deepEqual(purgeSoftDeleted(sql, now, SOFT_DELETE_RETENTION_MS), [])
})

// ─────────────────────────── 工具限速 ───────────────────────────

test('🔴 行为：工具限速**直接调用生产实现** takeToolQuotaRow（真实 SQLite）', () => {
  /*
   * 🔴 2026-12-14 审查 P2：原测试自己复刻了一套内存算法 ——
   * 即使全绿也不能证明生产 SQLite 逻辑正确。
   *
   * ⇒ 现在直接调用 `takeToolQuotaRow()`（生产里 ChatStoreDO 就是调它），
   *   打在真实 SQLite 上（`node:sqlite`，与 DO 的同步 exec 语义一致）。
   */
  const sql = freshDb()
  const NOW = 1_800_000_000_000
  const LIMIT = 5
  const WINDOW = 120_000

  // ① 配额范围内：前 5 次全部放行
  for (let i = 0; i < LIMIT; i += 1) {
    const r = takeToolQuotaRow(sql, NOW + i, LIMIT, WINDOW)
    assert.equal(r.allowed, true, `第 ${i + 1} 次应放行`)
  }
  // ② 第 6 次：拒绝，并给出剩余等待时间
  const denied = takeToolQuotaRow(sql, NOW + LIMIT, LIMIT, WINDOW)
  assert.equal(denied.allowed, false, '第 6 次必须拒绝')
  assert.ok((denied as { retryAfterMs: number }).retryAfterMs > 0, '必须给出等待时间')
  assert.ok((denied as { retryAfterMs: number }).retryAfterMs <= WINDOW, '等待时间不应超过窗口')

  // ③ 窗口滚动后重置
  const afterWindow = takeToolQuotaRow(sql, NOW + WINDOW + 1, LIMIT, WINDOW)
  assert.equal(afterWindow.allowed, true, '窗口滚过后应重新放行')

  // ④ 拒绝**不消耗**配额：连续拒绝后，窗口内仍然只有 LIMIT 次
  for (let i = 0; i < 3; i += 1) {
    takeToolQuotaRow(sql, NOW + WINDOW + 2, LIMIT, WINDOW)
  }
  const row = sql.exec<{ n: number }>(
    'SELECT COUNT(*) AS n FROM tool_quota_events WHERE bucket = ? AND ts > ?',
    'all', NOW + 2,
  )[0]
  assert.ok((row?.n ?? 0) <= LIMIT + 1, `拒绝不应累加计数，实际事件数=${row?.n}`)
})

test('🔴 行为：滑动窗口挡住固定窗口的边界双倍突发（PR3）', () => {
  const sql = freshDb()
  const NOW = 1_800_000_000_000
  const LIMIT = 5
  const WINDOW = 120_000
  // 窗口末尾打满
  for (let i = 0; i < LIMIT; i += 1) {
    assert.equal(takeToolQuotaRow(sql, NOW + WINDOW - LIMIT + i, LIMIT, WINDOW).allowed, true)
  }
  // 刚跨过原固定窗口边界：固定窗口会整表重置再放 5 次，滑动窗口必须仍拒绝
  assert.equal(takeToolQuotaRow(sql, NOW + WINDOW + 1, LIMIT, WINDOW).allowed, false,
    '🔴 边界双倍突发必须被挡住')
  // 最旧事件过期后逐个放行（不是整表重置）
  assert.equal(takeToolQuotaRow(sql, NOW + 2 * WINDOW - LIMIT, LIMIT, WINDOW).allowed, true)
  assert.equal(takeToolQuotaRow(sql, NOW + 2 * WINDOW - LIMIT, LIMIT, WINDOW).allowed, false,
    '只过期 1 个事件时只放行 1 次')
})

test('🔴 行为：不同分区（不同 DO）的配额互相隔离', () => {
  /*
   * 每个子密钥有自己的 ChatStoreDO 实例 ⇒ 各自的 `tool_quota` 行。
   * 这里用两个独立的 SQLite 库模拟两个分区：A 打满不应该影响 B。
   */
  const a = freshDb()
  const b = freshDb()
  const NOW = 1_800_000_000_000
  const LIMIT = 3
  const WINDOW = 120_000

  for (let i = 0; i < LIMIT; i += 1) takeToolQuotaRow(a, NOW + i, LIMIT, WINDOW)
  assert.equal(takeToolQuotaRow(a, NOW + LIMIT, LIMIT, WINDOW).allowed, false, 'A 应被限流')
  assert.equal(takeToolQuotaRow(b, NOW + LIMIT, LIMIT, WINDOW).allowed, true, '🔴 B 不该受影响')
})

test('⚠️ 行为：limit=0 视为不限（合法配置，不是「全拒」）', () => {
  const sql = freshDb()
  for (let i = 0; i < 100; i += 1) {
    assert.equal(takeToolQuotaRow(sql, 1_800_000_000_000 + i, 0, 120_000).allowed, true)
  }
})

test('⚠️ 行为：SQLite 异常时抛错（而不是静默放行或静默拒绝）', () => {
  /*
   * 配额表不存在时 `exec` 会抛。生产环境里 `migrateChat` 必然先建表，
   * 但「抛」是正确行为：静默 catch 掉会让限速失效而不留痕迹。
   */
  const db = new DatabaseSync(':memory:')
  const raw = nodeSqlAdapter(db as never)
  assert.throws(() => takeToolQuotaRow(raw, 1_800_000_000_000, 5, 120_000), /no such table/i)
})
test('⚠️ 源码：takeToolQuota 必须真的被 /chat/api/tools 调用且先于执行', () => {
  // 这条是**补充**（行为测试在 workerd 外无法实例化 DO），不是替代。
  const api = readSource('src/chat/api.ts')
  const idx = api.indexOf('takeToolQuota')
  const runIdx = api.indexOf('await runTool(')
  assert.ok(idx > 0, '必须调用 takeToolQuota')
  assert.ok(runIdx > idx, '🔴 限速必须在 runTool **之前**（超限的那次不能产生出站流量）')
  assert.ok(/rate_limit_exceeded/.test(api), '必须回可识别的 429 错误码')
  assert.ok(/retry-after/i.test(api), '必须带 Retry-After')
})

function readSource(path: string): string {
  return readFileSync(path, 'utf8')
}
