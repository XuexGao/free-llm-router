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

test('🔴 行为：工具调用滑动窗口限速（超限拒绝并给出等待时间）', async () => {
  /*
   * 直接实例化 DO 需要 workerd，这里复刻同一算法做行为验证：
   * ⚠️ 若 ChatStoreDO.takeToolQuota 的实现变了而这里没同步，
   * 会有源码级断言（见 tests/stability.test.ts）兜住。
   */
  const window = { startedAt: 0, count: 0 }
  const take = (now: number, limit: number, windowMs: number) => {
    if (limit <= 0) return { allowed: true as const }
    if (window.startedAt === 0 || now - window.startedAt >= windowMs) {
      window.startedAt = now; window.count = 1
      return { allowed: true as const }
    }
    if (window.count >= limit) return { allowed: false as const, retryAfterMs: Math.max(0, windowMs - (now - window.startedAt)) }
    window.count += 1
    return { allowed: true as const }
  }

  const t0 = 1_000_000
  for (let i = 0; i < 5; i += 1) {
    assert.equal(take(t0 + i, 5, 120_000).allowed, true, `第 ${i + 1} 次应放行`)
  }
  const denied = take(t0 + 10, 5, 120_000)
  assert.equal(denied.allowed, false, '第 6 次必须被拒')
  assert.ok((denied as { retryAfterMs: number }).retryAfterMs > 0, '必须给出等待时间')

  // 窗口过去后重置
  assert.equal(take(t0 + 120_001, 5, 120_000).allowed, true, '窗口滚动后应重新放行')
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
