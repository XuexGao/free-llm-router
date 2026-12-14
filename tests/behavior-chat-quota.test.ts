/**
 * 行为级测试：**聊天存储配额**（2026-12-14 审查 P2）。
 *
 * ## 测的是哪一个生产函数
 *
 * `src/chat/append.ts` 的 `appendMessageWithQuota()` —— 生产里
 * `ChatStoreDO.appendMessage()` 就是直接调它（DO 只做视图转换）。
 * 所以这里断言的就是真实运行的逻辑，不是复刻。
 *
 * ## 必须覆盖的边界（审查逐条点名）
 *
 * 1. 单个会话持续追加 → 达配额时**拒绝**（不是静默删）；
 * 2. 多会话共同达总配额 → 正确拒绝；
 * 3. 中文 / Emoji / 英文混合内容的**字节数**正确（不能按字符算）；
 * 4. 并发追加不突破配额（同步 SQL + DO 单线程 ⇒ 读改写之间无 await）；
 * 5. 写入失败后数据与配额统计一致（不留半条）；
 * 6. 用户 A 的配额检查不影响用户 B（不同分区 = 不同 SQLite 库）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

import {
  appendMessageWithQuota,
  messageView,
} from '../src/chat/append.ts'
import {
  insertConversation,
  migrateChat,
  totalMessageBytes,
  utf8ByteLength,
  type SqlLike,
} from '../src/chat/sql.ts'
import { nodeSqlAdapter } from '../src/chat/sql-adapter.ts'

function freshDb(): SqlLike {
  const db = new DatabaseSync(':memory:')
  const sql = nodeSqlAdapter(db as never)
  migrateChat(sql)
  return sql
}

let seq = 0
function nextId(prefix: string): string {
  seq += 1
  return `${prefix}${String(seq).padStart(24, '0')}`.slice(0, 25)
}

function seedConversation(sql: SqlLike, now = 1000): string {
  const id = nextId('c')
  insertConversation(sql, { id, title: 't', model: '', params: '{}', now })
  return id
}

/** 追加一条消息（返回生产函数的原始结果）。 */
function append(
  sql: SqlLike,
  conversationId: string,
  content: string,
  options: { maxTenantBytes?: number, clientToken?: string, now?: number, reasoning?: string } = {},
) {
  return appendMessageWithQuota(
    sql,
    {
      conversationId,
      id: nextId('m'),
      role: 'user',
      content,
      reasoning: options.reasoning ?? '',
      status: 'done',
      model: '',
      now: options.now ?? 1000,
      clientToken: options.clientToken ?? '',
    },
    options.maxTenantBytes === undefined ? {} : { maxTenantBytes: options.maxTenantBytes },
  )
}

// ─────────────────────── 字节核算 ───────────────────────

test('🔴 totalMessageBytes 必须按 UTF-8 字节（不是 SQLite 的字符数）', () => {
  const sql = freshDb()
  const id = seedConversation(sql)

  // 纯 ASCII：字节 == 字符
  append(sql, id, 'abcdef')
  const ascii = totalMessageBytes(sql)
  assert.ok(ascii >= 6, `ASCII 6 字符应至少 6 字节，实际 ${ascii}`)

  // 中文：'汉'.repeat(1000) = 1000 字符 = **3000 字节**
  const id2 = seedConversation(sql)
  append(sql, id2, '汉'.repeat(1000))
  const delta = totalMessageBytes(sql) - ascii
  assert.ok(
    delta >= 3000,
    `🔴 1000 个汉字应计 ≥3000 字节（按字符算只会有 1000），实测增量 ${delta}`,
  )

  // Emoji：'😀'.repeat(100) = 100 字符 = **400 字节**（代理对 + UTF-8 4 字节）
  const id3 = seedConversation(sql)
  const before = totalMessageBytes(sql)
  append(sql, id3, '😀'.repeat(100))
  const emojiDelta = totalMessageBytes(sql) - before
  assert.ok(
    emojiDelta >= 400,
    `🔴 100 个 Emoji 应计 ≥400 字节（按字符算只有 200），实测增量 ${emojiDelta}`,
  )
})

test('🔴 长会话标题只属于元数据，不会随消息条数重复计入消息配额', () => {
  const sql = freshDb()
  const id = nextId('c')
  insertConversation(sql, { id, title: '很长的会话标题'.repeat(200), model: '', params: '{}', now: 1000 })

  // 每条消息的配额 = 正文 1 字节 + reasoning 0 + 两个空工具数组各 2 字节。
  // 两条恰好 10 字节；第三条必须拒绝。标题长度与消息条数无关。
  assert.equal(append(sql, id, 'x', { maxTenantBytes: 10 })?.ok, true)
  assert.equal(totalMessageBytes(sql), 5)
  assert.equal(append(sql, id, 'y', { maxTenantBytes: 10 })?.ok, true)
  assert.equal(totalMessageBytes(sql), 10)
  assert.equal(append(sql, id, 'z', { maxTenantBytes: 10 })?.ok, false)
  assert.equal(totalMessageBytes(sql), 10)
})

test('⚠️ utf8ByteLength 与 TextEncoder 一致（中文 3 字节 / Emoji 4 字节）', () => {
  assert.equal(utf8ByteLength('abc'), 3)
  assert.equal(utf8ByteLength('汉'), 3)
  assert.equal(utf8ByteLength('😀'), 4)
})

// ─────────────────────── 拒绝而非删除 ───────────────────────

test('🔴 单个会话持续追加：达配额时**拒绝写入**且不删任何历史', () => {
  const sql = freshDb()
  const id = seedConversation(sql)

  // 造 3 条 1000 字节的消息，配额 2500 字节
  for (let i = 0; i < 2; i += 1) {
    const r = append(sql, id, 'x'.repeat(1000), { maxTenantBytes: 2500 })
    assert.equal(r?.ok, true, `第 ${i + 1} 条应写入成功`)
  }
  const beforeCount = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0
  const beforeBytes = totalMessageBytes(sql)

  // 第 3 条会超配额
  const third = append(sql, id, 'x'.repeat(1000), { maxTenantBytes: 2500 })
  assert.equal(third?.ok, false, '🔴 超配额必须拒绝')
  assert.equal((third as { reason: string }).reason, 'storage_quota')
  const denied = third as { usedBytes: number, limitBytes: number }
  assert.equal(denied.limitBytes, 2500, '错误里要带上上限，供 UI 显示')
  assert.ok(denied.usedBytes > 0, '错误里要带上已用量')

  // 🔴 关键：历史一条都不能少
  const afterCount = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0
  assert.equal(afterCount, beforeCount, '🔴 拒绝时**不得删除**任何已有消息')
  assert.equal(totalMessageBytes(sql), beforeBytes, '🔴 拒绝时字节数不应变化')
})

test('🔴 多会话共同达总配额：写入被拒，且**旧会话仍在**', () => {
  const sql = freshDb()
  const a = seedConversation(sql)
  const b = seedConversation(sql)
  append(sql, a, 'x'.repeat(1000), { maxTenantBytes: 1800 })
  append(sql, b, 'x'.repeat(700), { maxTenantBytes: 1800 })

  const blocked = append(sql, b, 'x'.repeat(1000), { maxTenantBytes: 1800 })
  assert.equal(blocked?.ok, false, '跨会话累计也必须受限')

  const convs = sql.exec<{ id: string }>('SELECT id FROM conversations WHERE deleted_at = 0')
  assert.equal(convs.length, 2, '🔴 两个会话都必须还在（不能为了腾空间删）')
})

test('⚠️ 配额充足时正常写入并返回视图', () => {
  const sql = freshDb()
  const id = seedConversation(sql)
  const r = append(sql, id, 'hello 世界')
  assert.equal(r?.ok, true)
  const ok = r as { message: { content: string, seq: number }, created: boolean, messageCount: number }
  assert.equal(ok.message.content, 'hello 世界')
  assert.equal(ok.created, true)
  assert.equal(ok.messageCount, 1)
})

test('⚠️ maxTenantBytes = 0 视为不限（合法配置）', () => {
  const sql = freshDb()
  const id = seedConversation(sql)
  for (let i = 0; i < 5; i += 1) {
    const r = append(sql, id, 'x'.repeat(10_000), { maxTenantBytes: 0 })
    assert.equal(r?.ok, true, '0 = 不限')
  }
})

// ─────────────────────── 幂等优先于配额 ───────────────────────

test('🔴 幂等命中不受配额限制（否则重试会「消息丢了」）', () => {
  const sql = freshDb()
  const id = seedConversation(sql)
  const token = 'tok-1'
  const first = append(sql, id, 'x'.repeat(1000), { maxTenantBytes: 1500, clientToken: token })
  assert.equal(first?.ok, true)

  // 把配额调到「已满」，但用**同一个 clientToken** 重试
  const retry = append(sql, id, 'x'.repeat(1000), { maxTenantBytes: 1500, clientToken: token })
  assert.equal(retry?.ok, true, '🔴 幂等重试必须成功（返回既有的那条）')
  assert.equal((retry as { created: boolean }).created, false)
  const count = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0
  assert.equal(count, 1, '不得插入第二条')
})

// ─────────────────────── 并发 ───────────────────────

test('🔴 并发追加不会突破配额（同步 SQL 读改写无 await）', async () => {
  /*
   * 生产里 `appendMessageWithQuota` **完全同步**（`SqlLike.exec` 同步），
   * 且跑在 DO 单线程里 ⇒「读已用字节 → 判断 → 插入」之间没有让出执行权的点，
   * 并发请求不可能都通过检查再各自写入。
   *
   * ⚠️ 这里用 `Promise.all` 模拟并发是为了证明**这个同步性质**：
   * 每个任务一进来就同步跑完整个判断+写入，不会被其它任务插入。
   * 若将来有人在中间加了 `await`，这条测试会变成「超配额」。
   */
  const sql = freshDb()
  const id = seedConversation(sql)
  const limit = 3000

  const tasks = Array.from({ length: 20 }, (_, i) =>
    Promise.resolve().then(() => append(sql, id, 'y'.repeat(500), { maxTenantBytes: limit, now: 1000 + i })))

  const results = await Promise.all(tasks)
  const okCount = results.filter((r) => r?.ok === true).length
  const used = totalMessageBytes(sql)
  assert.ok(used <= limit, `🔴 并发写入后不得超配额：used=${used} > limit=${limit}`)
  assert.ok(okCount < 20, '应该有一部分被拒')
  assert.ok(okCount >= 1, '至少应写入一条')
  /*
   * ⚠️ 不要写死「恰好 N 条」：每条消息的实际字节数不只是 content
   *（还有 `tool_calls`/`tool_results` 的空数组 `[]`）。会话标题是元数据，
   * 不计入消息配额。写死数字会在无关改动后假失败。
   *
   * 真正要证明的是：**写入的条数 × 单条字节 = 实际用量，且不超上限**。
   */
  const perMessage = used / okCount
  assert.ok(perMessage > 0 && perMessage <= limit, '单条用量应在合理范围')
  assert.ok(
    used + perMessage > limit || okCount === 19,
    `再写一条就会超限（used=${used}, per=${perMessage.toFixed(1)}, limit=${limit}）—— 说明被拒的那些确实是「写不下」`,
  )
})

// ─────────────────────── 失败后一致性 ───────────────────────

test('⚠️ 被拒绝的写入不改变字节统计与消息数', () => {
  const sql = freshDb()
  const id = seedConversation(sql)
  append(sql, id, 'x'.repeat(900), { maxTenantBytes: 1000 })
  const bytesBefore = totalMessageBytes(sql)
  const countBefore = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0

  const blocked = append(sql, id, 'x'.repeat(900), { maxTenantBytes: 1000 })
  assert.equal(blocked?.ok, false)

  assert.equal(totalMessageBytes(sql), bytesBefore, '字节数不应变化')
  assert.equal(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages')[0]?.n ?? 0, countBefore, '消息数不应变化')
})

test('⚠️ 会话不存在返回 undefined（不是 500，也不是静默成功）', () => {
  const sql = freshDb()
  const r = appendMessageWithQuota(sql, {
    conversationId: 'c' + '9'.repeat(24),
    id: nextId('m'),
    role: 'user',
    content: 'hi',
    reasoning: '',
    status: 'done',
    model: '',
    now: 1,
    clientToken: '',
  })
  assert.equal(r, undefined)
})

// ─────────────────────── 跨分区隔离 ───────────────────────

test('🔴 用户 A 的配额不影响用户 B（不同 DO = 不同 SQLite 库）', () => {
  const a = freshDb()
  const b = freshDb()
  const idA = seedConversation(a)
  const idB = seedConversation(b)

  // A 打满
  append(a, idA, 'x'.repeat(900), { maxTenantBytes: 1000 })
  assert.equal(append(a, idA, 'x'.repeat(900), { maxTenantBytes: 1000 })?.ok, false, 'A 应被拒')

  // B 不受影响
  assert.equal(append(b, idB, 'x'.repeat(900), { maxTenantBytes: 1000 })?.ok, true, '🔴 B 不该受影响')
})

// ─────────────────────── 视图 ───────────────────────

test('⚠️ messageView 解析工具字段（幂等命中路径也要给数组）', () => {
  const sql = freshDb()
  const id = seedConversation(sql)
  const r = appendMessageWithQuota(sql, {
    conversationId: id,
    id: nextId('m'),
    role: 'assistant',
    content: '',
    reasoning: '',
    status: 'done',
    model: '',
    now: 1,
    clientToken: 'tk',
    toolCalls: [{ id: 't1', name: 'run_python', arguments: '{}' }],
    toolResults: [{ id: 't1', name: 'run_python', ok: true, content: 'ok' }],
  })
  assert.equal(r?.ok, true)
  const view = (r as { message: { toolCalls: unknown[], toolResults: unknown[] } }).message
  assert.equal(view.toolCalls.length, 1)
  assert.equal(view.toolResults.length, 1)

  // 幂等命中：拿到的也必须是解析后的数组
  const again = appendMessageWithQuota(sql, {
    conversationId: id,
    id: nextId('m'),
    role: 'assistant',
    content: '',
    reasoning: '',
    status: 'done',
    model: '',
    now: 1,
    clientToken: 'tk',
  })
  assert.equal(again?.ok, true)
  assert.equal((again as { created: boolean }).created, false)
  assert.deepEqual(
    (again as { message: unknown }).message,
    (r as { message: unknown }).message,
    '🔴 幂等重试必须返回与首次写入完全一致的消息视图（包括时间与工具载荷）',
  )
})

test('⚠️ messageView 对脏 JSON 回落空数组（不让会话打不开）', () => {
  const view = messageView({
    id: 'm1', seq: 1, role: 'user', content: 'x', reasoning: '', status: 'done',
    model: '', createdAt: 1, conversationId: 'c1', clientToken: '',
    toolCalls: '{not json', toolResults: 'null',
  })
  assert.deepEqual(view.toolCalls, [])
  assert.deepEqual(view.toolResults, [])
})