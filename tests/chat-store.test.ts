/**
 * `/chat` 的存储层单测（**跑真实的 SQL**）。
 *
 * ## 为什么这个文件值得存在（以及为什么它跑的是真 SQLite）
 *
 * 聊天记录是用户数据。如果这里只测「函数被调用过」，那测不到任何真实缺陷 ——
 * SQL 拼错、索引建错、分页边界算错，全都会漏过去，然后在线上的用户数据上暴露。
 *
 * 故单测用 **`node:sqlite`**（Node 22.5+ 内置，零依赖）建一个真的 SQLite，
 * 把 `chat/sql.ts` 里的语句原样跑一遍。这与 `DurableObjectStorage['sql']`
 * 是**同一个 SQLite 引擎**（Workerd 用的也是 SQLite），差异只在 API 形状，
 * 而那一层由 `chat/sql-adapter.ts` 的 `nodeSqlAdapter` 抹平。
 *
 * ## 覆盖的缺陷类型（每一条都对应一种真实会发生的错误）
 *
 * - 幂等：重复提交同一个 `client_token` 必须**不**产生第二条消息；
 * - 分页：游标翻页不能重复也不能漏（`updated_at` 同毫秒撞车）；
 * - 隔离：软删除的会话**读不到**，且不能通过任何接口"复活"；
 * - 并发：`seq` 单调递增，同一次请求落 user + assistant 不会错序。
 *
 * 运行：`npm test`
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

// ⚠️ `node:sqlite` 是 Node 内置模块，但它的类型声明在 `@types/node` 里，
// 而本项目只装了 `@cloudflare/workers-types`（Workers 上不存在 node:sqlite）。
// 故用 `createRequire` 动态取：静态 import 会让 esbuild 把它打进 Worker 包。
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

/**
 * `DatabaseSync` 的最小形状（只用到这里出现的几个方法）。
 *
 * ⚠️ 不 import `node:sqlite` 的类型：那需要 `@types/node`，而引入它会给
 * Workers 项目带来「Node 全局类型」污染（`setTimeout` 的返回类型等会变）。
 */
interface DatabaseSyncLike {
  exec(query: string): void
  prepare(query: string): { all(...bindings: unknown[]): unknown[] }
  close(): void
}

/** 建一个内存库并返回它的 `SqlLike` 适配器。 */
function memoryDb() {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => DatabaseSyncLike
  }
  return new DatabaseSync(':memory:')
}

import {
  appendMessage,
  countLiveConversations,
  evictOldest,
  insertConversation,
  listConversations,
  listMessages,
  migrateChat,
  purgeConversation,
  readConversation,
  readMessage,
  softDeleteConversation,
  truncateFromMessage,
  updateConversation,
} from '../src/chat/sql.ts'
import { nodeSqlAdapter } from '../src/chat/sql-adapter.ts'

/** 建一个已建表的适配器。 */
function freshSql() {
  const db = memoryDb()
  const sql = nodeSqlAdapter(db)
  migrateChat(sql)
  return { db, sql }
}

const NOW = 1_700_000_000_000

// ─────────────────────────── 建表 ───────────────────────────

test('migrateChat 幂等（重复调用不报错）', () => {
  const { sql, db } = freshSql()
  // 第二次、第三次都必须安全 —— DO 构造时每次都会跑一遍
  migrateChat(sql)
  migrateChat(sql)
  const tables = sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  )
  const names = tables.map((t) => t.name)
  assert.ok(names.includes('conversations'), '缺少 conversations 表')
  assert.ok(names.includes('messages'), '缺少 messages 表')
  db.close()
})

test('⚠️ 消息的唯一索引必须存在（幂等靠它兜底）', () => {
  const { sql, db } = freshSql()
  const indexes = sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_messages%'",
  ).map((row) => row.name)
  assert.ok(indexes.includes('idx_messages_conv'), '缺少会话/seq 索引（分页要靠它）')
  assert.ok(indexes.includes('idx_messages_token'), '缺少幂等令牌索引')
  db.close()
})

// ─────────────────────────── 会话 ───────────────────────────

test('建会话后能读回，字段完整', () => {
  const { sql, db } = freshSql()
  const created = insertConversation(sql, {
    id: 'c000000000000000000000001',
    title: '第一个会话',
    model: 'buddy/glm-5.3-flash',
    params: '{"temperature":0.5}',
    now: NOW,
  })
  assert.equal(created, true)

  const row = readConversation(sql, 'c000000000000000000000001')
  assert.notEqual(row, undefined)
  assert.equal(row?.title, '第一个会话')
  assert.equal(row?.model, 'buddy/glm-5.3-flash')
  assert.equal(row?.createdAt, NOW)
  assert.equal(row?.messageCount, 0)
  db.close()
})

test('⚠️ 重复建同一个 id 不覆盖（否则会冲掉用户的改名）', () => {
  const { sql, db } = freshSql()
  const id = 'c000000000000000000000002'
  insertConversation(sql, { id, title: '原标题', model: 'a', params: '{}', now: NOW })
  updateConversation(sql, id, { title: '用户改过的标题' }, NOW + 1)

  const again = insertConversation(sql, { id, title: '又建一次', model: 'b', params: '{}', now: NOW + 2 })
  assert.equal(again, false, '第二次插入应返回 false（已存在）')

  const row = readConversation(sql, id)
  assert.equal(row?.title, '用户改过的标题', '用户的改名不能被重复建会话冲掉')
  assert.equal(row?.model, 'a', '模型也不该被覆盖')
  db.close()
})

test('⚠️ 软删除后读不到（连 GET 也必须 404）', () => {
  const { sql, db } = freshSql()
  const id = 'c000000000000000000000003'
  insertConversation(sql, { id, title: 'x', model: 'm', params: '{}', now: NOW })

  assert.equal(softDeleteConversation(sql, id, NOW + 10), true)
  assert.equal(readConversation(sql, id), undefined, '软删除后必须读不到')
  // ⚠️ 再删一次必须返回 false —— 调用方据此给 404 而不是假装成功
  assert.equal(softDeleteConversation(sql, id, NOW + 20), false, '重复删除应返回 false')
  // 但仍占着主键（不是物理删除）
  assert.equal(countLiveConversations(sql), 0, '软删除的会话不该计入存活数')
  db.close()
})

test('更新标题 / 模型 / 参数（只改传了的字段）', () => {
  const { sql, db } = freshSql()
  const id = 'c000000000000000000000004'
  insertConversation(sql, { id, title: '原标题', model: 'm1', params: '{"a":1}', now: NOW })

  updateConversation(sql, id, { title: '新标题' }, NOW + 1)
  let row = readConversation(sql, id)
  assert.equal(row?.title, '新标题')
  assert.equal(row?.model, 'm1', '没传 model 就不该被改')
  assert.equal(row?.params, '{"a":1}', '没传 params 就不该被改')

  updateConversation(sql, id, { model: 'm2' }, NOW + 2)
  row = readConversation(sql, id)
  assert.equal(row?.model, 'm2')
  assert.equal(row?.title, '新标题', '没传 title 就不该被改')
  db.close()
})

test('空补丁不改变任何东西（也不该误报成功）', () => {
  const { sql, db } = freshSql()
  const id = 'c000000000000000000000005'
  insertConversation(sql, { id, title: 't', model: 'm', params: '{}', now: NOW })
  assert.equal(updateConversation(sql, id, {}, NOW + 1), false)
  // ⚠️ 不存在 id 的空补丁也必须是 false（不是抛错）
  assert.equal(updateConversation(sql, 'c0000000000000000000000ff', {}, NOW + 1), false)
  db.close()
})

// ─────────────────────────── 列表与分页 ───────────────────────────

test('⚠️ 会话列表按 updated_at 倒序（最近的在最前）', () => {
  const { sql, db } = freshSql()
  insertConversation(sql, { id: 'c000000000000000000000011', title: '最早', model: 'm', params: '{}', now: NOW })
  insertConversation(sql, { id: 'c000000000000000000000012', title: '中间', model: 'm', params: '{}', now: NOW + 100 })
  insertConversation(sql, { id: 'c000000000000000000000013', title: '最新', model: 'm', params: '{}', now: NOW + 200 })

  const rows = listConversations(sql, { query: '', before: 0, beforeId: '', limit: 10 })
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((r) => r.title), ['最新', '中间', '最早'])
  db.close()
})

test('⚠️ 游标分页不重复也不漏（updated_at 同毫秒撞车也必须稳定）', () => {
  const { sql, db } = freshSql()
  // ⚠️ 故意让三条会话的 updated_at **完全相同** —— 这是最容易暴露分页缺陷的形态
  for (let i = 0; i < 5; i += 1) {
    insertConversation(sql, {
      id: `c0000000000000000000000${20 + i}`,
      title: `会话 ${i}`,
      model: 'm',
      params: '{}',
      now: NOW,
    })
  }

  const seen: string[] = []
  let before = 0
  let beforeId = ''
  for (let page = 0; page < 10; page += 1) {
    const rows = listConversations(sql, { query: '', before, beforeId, limit: 2 })
    if (rows.length === 0) break
    for (const row of rows) seen.push(row.id)
    const last = rows[rows.length - 1]
    before = last?.updatedAt ?? 0
    beforeId = last?.id ?? ''
  }

  assert.equal(seen.length, 5, `翻页拿到的总数不对：${seen.length}`)
  assert.equal(new Set(seen).size, 5, '翻页出现了重复项')
  db.close()
})

test('搜索按标题与最后一条消息匹配（且 `%` 不当通配符）', () => {
  const { sql, db } = freshSql()
  const id1 = 'c000000000000000000000031'
  const id2 = 'c000000000000000000000032'
  insertConversation(sql, { id: id1, title: '关于数据库的讨论', model: 'm', params: '{}', now: NOW })
  insertConversation(sql, { id: id2, title: '随便聊聊', model: 'm', params: '{}', now: NOW + 1 })

  appendMessage(sql, {
    id: 'm000000000000000000000031',
    conversationId: id2,
    role: 'user',
    content: '100% 完成了吗',
    reasoning: '',
    status: 'done',
    model: 'm',
    createdAt: NOW,
    clientToken: '',
  })

  const byTitle = listConversations(sql, { query: '数据库', before: 0, beforeId: '', limit: 10 })
  assert.equal(byTitle.length, 1)
  assert.equal(byTitle[0]?.id, id1)

  // 搜索命中「最后一条消息」
  const byMessage = listConversations(sql, { query: '完成', before: 0, beforeId: '', limit: 10 })
  assert.equal(byMessage.length, 1, '应能搜到消息内容')
  assert.equal(byMessage[0]?.id, id2)

  // ⚠️ `%` 必须被当成**字面量**：用 LIKE 实现时它会变成通配符（匹配所有会话）
  const byPercent = listConversations(sql, { query: '%', before: 0, beforeId: '', limit: 10 })
  assert.equal(byPercent.length, 1, '`%` 应当只匹配真的含 % 的那条，不是全部')
  assert.equal(byPercent[0]?.id, id2)
  db.close()
})

test('软删除的会话不出现在列表里', () => {
  const { sql, db } = freshSql()
  const id = 'c000000000000000000000041'
  insertConversation(sql, { id, title: '待删', model: 'm', params: '{}', now: NOW })
  softDeleteConversation(sql, id, NOW + 1)
  assert.equal(listConversations(sql, { query: '', before: 0, beforeId: '', limit: 10 }).length, 0)
  db.close()
})

// ─────────────────────────── 消息 ───────────────────────────

test('追加消息：seq 从 1 开始单调递增', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000051'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })

  const first = appendMessage(sql, {
    id: 'm000000000000000000000051', conversationId: cid, role: 'user', content: '你好',
    reasoning: '', status: 'done', model: 'm', createdAt: NOW, clientToken: '',
  })
  const second = appendMessage(sql, {
    id: 'm000000000000000000000052', conversationId: cid, role: 'assistant', content: '你也好',
    reasoning: '', status: 'done', model: 'm', createdAt: NOW, clientToken: '',
  })

  assert.equal(first?.message.seq, 1)
  assert.equal(second?.message.seq, 2)
  // ⚠️ 同一毫秒插入也必须按插入顺序，而不是按时间（时间撞了）
  assert.equal(first?.message.createdAt, second?.message.createdAt, '本用例刻意用同一毫秒')
  db.close()
})

test('⚠️ 幂等：同一个 clientToken 不产生第二条', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000061'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })

  const a = appendMessage(sql, {
    id: 'm000000000000000000000061', conversationId: cid, role: 'user', content: '原始内容',
    reasoning: '', status: 'done', model: 'm', createdAt: NOW, clientToken: 'tok-abcdefgh',
  })
  assert.equal(a?.created, true)

  // 重试：同一个 token，内容甚至可能不同（正常情况下不会，但也不该插第二条）
  const b = appendMessage(sql, {
    id: 'm000000000000000000000062', conversationId: cid, role: 'user', content: '重试内容',
    reasoning: '', status: 'done', model: 'm', createdAt: NOW + 5, clientToken: 'tok-abcdefgh',
  })
  assert.equal(b?.created, false, '必须识别为重复')
  assert.equal(b?.message.id, 'm000000000000000000000061', '应返回既有那条的 id')
  assert.equal(b?.message.content, '原始内容', '内容应是首次写入的')

  // 总数不变
  const page = listMessages(sql, cid, { before: 0, limit: 10 })
  assert.equal(page.messages.length, 1, '重试不能产生第二条消息')
  const conv = readConversation(sql, cid)
  assert.equal(conv?.messageCount, 1, 'message_count 不能重复累加')
  db.close()
})

test('空 clientToken 不参与幂等（每次都插入）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000071'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  for (let i = 0; i < 3; i += 1) {
    appendMessage(sql, {
      id: `m00000000000000000000007${i}`, conversationId: cid, role: 'user', content: `第 ${i} 条`,
      reasoning: '', status: 'done', model: 'm', createdAt: NOW + i, clientToken: '',
    })
  }
  assert.equal(listMessages(sql, cid, { before: 0, limit: 10 }).messages.length, 3)
  db.close()
})

test('⚠️ 消息分页取尾部，且 hasMore 判断正确', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000081'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  for (let i = 0; i < 7; i += 1) {
    appendMessage(sql, {
      id: `m${String(i).padStart(24, '0')}`, conversationId: cid, role: 'user', content: `消息 ${i}`,
      reasoning: '', status: 'done', model: 'm', createdAt: NOW + i, clientToken: '',
    })
  }

  // 第一页：最新的 3 条
  const page1 = listMessages(sql, cid, { before: 0, limit: 3 })
  assert.equal(page1.messages.length, 3)
  assert.deepEqual(page1.messages.map((m) => m.content), ['消息 4', '消息 5', '消息 6'], '应取尾部且按正序返回')
  assert.equal(page1.hasMore, true)

  // 第二页：用最小 seq 当游标
  const cursor = page1.messages[0]?.seq ?? 0
  const page2 = listMessages(sql, cid, { before: cursor, limit: 3 })
  assert.deepEqual(page2.messages.map((m) => m.content), ['消息 1', '消息 2', '消息 3'])
  assert.equal(page2.hasMore, true)

  // 第三页：只剩 1 条
  const cursor2 = page2.messages[0]?.seq ?? 0
  const page3 = listMessages(sql, cid, { before: cursor2, limit: 3 })
  assert.deepEqual(page3.messages.map((m) => m.content), ['消息 0'])
  assert.equal(page3.hasMore, false, '到底了就不该再给游标')
  db.close()
})

test('追加到不存在的会话返回 undefined（而不是插进去变成孤儿）', () => {
  const { sql, db } = freshSql()
  const result = appendMessage(sql, {
    id: 'm000000000000000000000091', conversationId: 'c0000000000000000000000ff',
    role: 'user', content: 'x', reasoning: '', status: 'done', model: 'm',
    createdAt: NOW, clientToken: '',
  })
  assert.equal(result, undefined)
  db.close()
})

test('reasoning 与 status 都如实保存（思考内容与「已停止」都不能丢）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000101'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  appendMessage(sql, {
    id: 'm000000000000000000000101', conversationId: cid, role: 'assistant',
    content: '半截回答', reasoning: '我想了很久……', status: 'stopped', model: 'm',
    createdAt: NOW, clientToken: '',
  })
  const back = readMessage(sql, cid, 'm000000000000000000000101')
  assert.equal(back?.reasoning, '我想了很久……')
  assert.equal(back?.status, 'stopped')
  db.close()
})

// ─────────────────────────── 截断（重新生成） ───────────────────────────

test('⚠️ 从某条消息起截断（重新生成不能留下并列的两条回答）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000111'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  // 定长元组：下面按下标取 id 时类型是 string（而非 string | undefined）
  const ids: [string, string, string, string] = [
    'm000000000000000000000111', 'm000000000000000000000112',
    'm000000000000000000000113', 'm000000000000000000000114',
  ]
  appendMessage(sql, {
    id: ids[0], conversationId: cid, role: 'user', content: 'U1', reasoning: '',
    status: 'done', model: 'm', createdAt: NOW, clientToken: '',
  })
  appendMessage(sql, {
    id: ids[1], conversationId: cid, role: 'assistant', content: 'A1', reasoning: '',
    status: 'done', model: 'm', createdAt: NOW + 1, clientToken: '',
  })
  appendMessage(sql, {
    id: ids[2], conversationId: cid, role: 'user', content: 'U2', reasoning: '',
    status: 'done', model: 'm', createdAt: NOW + 2, clientToken: '',
  })
  appendMessage(sql, {
    id: ids[3], conversationId: cid, role: 'assistant', content: 'A2', reasoning: '',
    status: 'done', model: 'm', createdAt: NOW + 3, clientToken: '',
  })

  // 从 A1 截断：应删掉 A1 / U2 / A2（保留 U1）
  const removed = truncateFromMessage(sql, cid, ids[1], NOW + 10)
  assert.equal(removed, 3, `应删掉 3 条，实际 ${removed}`)

  const remaining = listMessages(sql, cid, { before: 0, limit: 10 }).messages
  assert.deepEqual(remaining.map((m) => m.content), ['U1'])
  // message_count 必须跟着减
  assert.equal(readConversation(sql, cid)?.messageCount, 1)
  db.close()
})

test('截断不存在的消息返回 0（不抛错）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000121'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  assert.equal(truncateFromMessage(sql, cid, 'm000000000000000000000fed', NOW), 0)
  db.close()
})

// ─────────────────────────── 淘汰 ───────────────────────────

test('⚠️ 超上限时淘汰最旧的（不静默丢最新）', () => {
  const { sql, db } = freshSql()
  for (let i = 0; i < 5; i += 1) {
    insertConversation(sql, {
      id: `c${String(i).padStart(24, '0')}`,
      title: `会话 ${i}`, model: 'm', params: '{}', now: NOW + i,
    })
  }
  const victims = evictOldest(sql, 3)
  assert.equal(victims.length, 2, '应淘汰 2 个')
  assert.deepEqual(victims.sort(), ['c000000000000000000000000', 'c000000000000000000000001'], '应淘汰最旧的两个')

  const remaining = listConversations(sql, { query: '', before: 0, beforeId: '', limit: 10 })
  assert.equal(remaining.length, 3)
  assert.deepEqual(remaining.map((r) => r.title), ['会话 4', '会话 3', '会话 2'], '最新的必须留着')
  db.close()
})

test('未超上限时淘汰不动任何东西', () => {
  const { sql, db } = freshSql()
  insertConversation(sql, { id: 'c000000000000000000000131', title: 't', model: 'm', params: '{}', now: NOW })
  assert.deepEqual(evictOldest(sql, 10), [])
  assert.equal(countLiveConversations(sql), 1)
  db.close()
})

test('淘汰会连带删掉消息（不留孤儿行）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000141'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  appendMessage(sql, {
    id: 'm000000000000000000000141', conversationId: cid, role: 'user', content: 'x',
    reasoning: '', status: 'done', model: 'm', createdAt: NOW, clientToken: '',
  })
  evictOldest(sql, 0)
  const orphans = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?', cid)
  assert.equal(orphans[0]?.n, 0, '被淘汰会话的消息必须一起删掉')
  db.close()
})

test('purgeConversation 物理清空', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000151'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  purgeConversation(sql, cid)
  assert.equal(readConversation(sql, cid), undefined)
  assert.equal(countLiveConversations(sql), 0)
  db.close()
})

// ─────────────────────────── SQL 注入面 ───────────────────────────

test('⚠️ 标题/内容里的 SQL 特殊字符不会破坏语句（参数绑定）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000161'
  const nasty = "'; DROP TABLE conversations; --"
  insertConversation(sql, { id: cid, title: nasty, model: 'm', params: '{}', now: NOW })
  const row = readConversation(sql, cid)
  assert.equal(row?.title, nasty, '标题应原样保存')
  // 表还在 ⇒ 没被注入
  assert.equal(countLiveConversations(sql), 1, '表被 DROP 了，参数绑定失效')
  db.close()
})

// ─────────────────────────── 工具调用持久化 ───────────────────────────

/**
 * 🔴 工具调用必须能**落库并读回**（真实缺陷，2026-12-11）。
 *
 * ## 缺陷是什么
 *
 * 第一版 `messages` 表只有 `content` / `reasoning`，没有工具字段。
 * 工具调用在页面上显示正常（那是内存状态），但**一刷新就消失** ——
 * 因为落库时那两列不存在（或被 `INSERT` 忽略），读回来永远是空。
 * 而且**没有任何报错**。
 *
 * ## 为什么这个测试特别容易漏掉关键点
 *
 * 只断言「插入成功了」是不够的 —— 必须**读回来再比对**。
 * 另外必须覆盖 **schema 迁移**：`CREATE TABLE IF NOT EXISTS` 对已存在的表
 * 不会加列，故老库要能被 `ALTER TABLE` 补上，否则升级后的老会话仍然丢数据。
 */
test('🔴 工具调用必须落库并能读回（否则刷新后卡片消失）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000171'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })

  const toolCalls = [{ id: 'call_1', name: 'get_current_time', arguments: '{"timezone":"Asia/Shanghai"}' }]
  const toolResults = [{
    id: 'call_1', name: 'get_current_time',
    arguments: '{"timezone":"Asia/Shanghai"}',
    content: '{"local":"2026-05-22 15:34"}', ok: true,
  }]

  const inserted = appendMessage(sql, {
    id: 'm000000000000000000000171', conversationId: cid, role: 'assistant',
    content: '', reasoning: '', status: 'done', model: 'm', createdAt: NOW, clientToken: '',
    toolCalls: JSON.stringify(toolCalls),
    toolResults: JSON.stringify(toolResults),
  })
  assert.notEqual(inserted, undefined)

  // ⚠️ 关键：从**数据库**读回来（不是看返回值）
  const read = readMessage(sql, cid, 'm000000000000000000000171')
  assert.notEqual(read, undefined, '读不到消息')
  assert.equal(read?.toolCalls, JSON.stringify(toolCalls), '工具调用没落库')
  assert.equal(read?.toolResults, JSON.stringify(toolResults), '工具结果没落库')

  // 列表接口（前端打开会话走这条）也必须带上
  const page = listMessages(sql, cid, { before: 0, limit: 10 })
  assert.equal(page.messages.length, 1)
  assert.equal(page.messages[0]?.toolCalls, JSON.stringify(toolCalls))
  db.close()
})

test('⚠️ 不传工具字段时存空数组（不能是 NULL/undefined）', () => {
  const { sql, db } = freshSql()
  const cid = 'c000000000000000000000181'
  insertConversation(sql, { id: cid, title: 't', model: 'm', params: '{}', now: NOW })
  appendMessage(sql, {
    id: 'm000000000000000000000181', conversationId: cid, role: 'user',
    content: '只是一句话', reasoning: '', status: 'done', model: 'm',
    createdAt: NOW, clientToken: '',
  })
  const read = readMessage(sql, cid, 'm000000000000000000000181')
  // ⚠️ 前端会 `JSON.parse` 这两个字段；`undefined` 会让整个会话打不开
  assert.equal(read?.toolCalls, '[]', '缺省必须是空数组字符串')
  assert.equal(read?.toolResults, '[]', '缺省必须是空数组字符串')
  db.close()
})

/**
 * 🔴 **老库升级必须能补列**（真实缺陷的对照面）。
 *
 * 模拟「表已存在、但没有工具列」的线上老库：先按老 schema 建表并写入数据，
 * 再跑 `migrateChat`，然后确认新列出现且**老数据完好**。
 *
 * ⚠️ 这条测试是唯一能证明「已部署实例不会丢历史工具调用」的方式 ——
 * 本地全新库永远是新 schema，测不出 `CREATE TABLE IF NOT EXISTS` 的盲区。
 */
test('🔴 migrateChat 必须给已存在的旧表补上工具列（老库升级不丢数据）', () => {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => { exec(q: string): void; prepare(q: string): { all(...a: unknown[]): unknown[] }; close(): void }
  }
  const db = new DatabaseSync(':memory:')
  const sql = nodeSqlAdapter(db)

  // ① 按**老 schema** 建表（没有 tool_calls / tool_results）
  db.exec(`CREATE TABLE messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL,
    role TEXT NOT NULL, content TEXT NOT NULL, reasoning TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'done', model TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, client_token TEXT NOT NULL DEFAULT ''
  )`)
  db.exec(`CREATE TABLE conversations (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
    params TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER NOT NULL DEFAULT 0
  )`)
  insertConversation(sql, { id: 'c000000000000000000000191', title: '老会话', model: 'm', params: '{}', now: NOW })
  db.exec(`INSERT INTO messages (id, conversation_id, seq, role, content, created_at)
           VALUES ('m000000000000000000000191','c000000000000000000000191',1,'user','老消息',${NOW})`)

  // ② 升级：跑迁移（会 CREATE ... IF NOT EXISTS + ALTER TABLE 补列）
  migrateChat(sql)

  // ③ 老数据必须还在，且新列可读（回落成 '[]'）
  const old = readMessage(sql, 'c000000000000000000000191', 'm000000000000000000000191')
  assert.equal(old?.content, '老消息', '迁移把老数据弄丢了')
  assert.equal(old?.toolCalls, '[]', '新列没补上 / 回落不对')

  // ④ 补完列之后，工具调用能正常写入并读回
  appendMessage(sql, {
    id: 'm000000000000000000000192', conversationId: 'c000000000000000000000191',
    role: 'assistant', content: '结论', reasoning: '', status: 'done', model: 'm',
    createdAt: NOW + 1, clientToken: '',
    toolCalls: JSON.stringify([{ id: 'c1', name: 'calculate', arguments: '{"expression":"2+2"}' }]),
    toolResults: JSON.stringify([]),
  })
  const fresh = readMessage(sql, 'c000000000000000000000191', 'm000000000000000000000192')
  assert.ok(String(fresh?.toolCalls).includes('calculate'), '补列后仍写不进工具调用')
  db.close()
})
