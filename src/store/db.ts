/**
 * 存储抽象：DO SQLite 之上的极薄封装。
 *
 * ## 为什么不用 KV
 *
 * AGENTS.md §8.2.3 定案：**Free 计划的 KV 只有 1,000 写/天**，且是**最终一致**
 * （≤60s 全局同步）。账号冷却/熔断/租约需要**强一致 + 高频写**，KV 两条都不满足。
 * 故全部状态落在 **DO SQLite**（天然强一致 + 单线程串行）。
 *
 * ## 设计纪律
 *
 * 1. **一次调用 = 一步**（AGENTS.md §8.2.2）：这里的每个方法都只做**一次**
 *    SQLite 往返，不做批量循环。批量遍历由调用方在多次 alarm 里分片完成。
 * 2. **不整包读写**：账号状态按 uid 逐条存取，不把整池序列化成一个大 JSON
 *    （那样每次选号都要反序列化全池，10ms CPU 预算吃不消）。
 */

/**
 * DO SQLite 的类型别名。
 *
 * ⚠️ **不要自己手写这个接口**：最初版本为了让单测能提供替身而自定义了一个
 * `exec<T>(...): SqlCursor<T>`，结果与平台真实签名（`exec<T extends
 * Record<string, SqlStorageValue>>`）**不兼容**，所有调用点都报类型错误。
 * 平台类型本身已经是结构化接口，单测替身照它的形状实现即可。
 */
export type SqlStorage = DurableObjectStorage['sql']

import {
  type ApiKeyLimits,
  type ApiKeyUsage,
  emptyApiKeyUsage,
  isWindowExpired,
  resetUsageWindow,
} from './apikeys.js'


/** 创建表结构。幂等，可在构造时安全重复调用。 */
export function migrate(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      uid       TEXT PRIMARY KEY,
      realm     TEXT NOT NULL DEFAULT 'cn',
      state     TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_accounts_realm ON accounts(realm)`)

  // 会话粘性：会话键 → uid 绑定。带过期时间，由 GC 惰性清理。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      key       TEXT PRIMARY KEY,
      uid       TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`)

  // 任务执行进度：每账号一份（TaskRunner DO 用）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS task_progress (
      uid        TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // 凭据：**加密后**的密文（见 store/crypto.ts）。
  // ⚠️ 绝不存明文 —— Go 侧明文存盘是已知弱点，本项目不继承（AGENTS.md §7.1）。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS credentials (
      uid        TEXT PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // 登录会话：设备码流程的中间状态。
  // ⚠️ 必须持久化（不能放 Worker 内存）：isolate 随时可能被回收，
  // 「发起登录」与「轮询结果」会落到不同 isolate，表现为「state 永远未知」。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS login_sessions (
      state      TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_login_expires ON login_sessions(expires_at)`)

  // 续期租约：跨 isolate 互斥消费一次性 refresh_token（见 refresh-service）。
  // ⚠️ 必须落在 DO SQLite：模块级 Map 只在单 isolate 内有效，
  // 而 Workers 水平扩展时两个 isolate 会各自持有旧 RT 并发消费。
  // 子密钥配额（PR3）：用量一行一把钥匙，预留一行一次请求。
  // ⚠️ 必须同步 SQL 读改写：旧实现把全部用量塞一个 KV key 整表读写，
  // 并发请求交错覆盖 ⇒ 配额可被打穿、记账会丢。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS api_key_usage (
      id              TEXT PRIMARY KEY,
      window_start    INTEGER NOT NULL DEFAULT 0,
      requests        INTEGER NOT NULL DEFAULT 0,
      input_tokens    INTEGER NOT NULL DEFAULT 0,
      output_tokens   INTEGER NOT NULL DEFAULT 0,
      reserved_tokens INTEGER NOT NULL DEFAULT 0,
      rejected        INTEGER NOT NULL DEFAULT 0,
      last_at         INTEGER NOT NULL DEFAULT 0,
      last_ip         TEXT NOT NULL DEFAULT '',
      last_model      TEXT NOT NULL DEFAULT ''
    )
  `)
  sql.exec(`
    CREATE TABLE IF NOT EXISTS api_key_reservations (
      id              TEXT PRIMARY KEY,
      key_id          TEXT NOT NULL,
      reserved_tokens INTEGER NOT NULL DEFAULT 0,
      window_start    INTEGER NOT NULL DEFAULT 0,
      state           TEXT NOT NULL DEFAULT 'reserved',
      created_at      INTEGER NOT NULL,
      expires_at      INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_api_key_reservations_key ON api_key_reservations(key_id, state, expires_at)`)

  // 鉴权失败限速（PR3）：按来源 IP 的滑动窗口事件。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS auth_failures (
      ip TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_auth_failures_ip_ts ON auth_failures(ip, ts)`)
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_auth_failures_ts ON auth_failures(ts)`)

  sql.exec(`
    CREATE TABLE IF NOT EXISTS refresh_leases (
      uid        TEXT PRIMARY KEY,
      owner      TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)

  // 会话粘性在途租约（PR5）：同一会话并发请求不要全压到同一账号，
  // 上游会把先前的流踢掉。租约只决定「能不能用粘性优先」，拿不到就摊开选号。
  sql.exec(`
    CREATE TABLE IF NOT EXISTS session_leases (
      key        TEXT PRIMARY KEY,
      owner      TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `)
}

// ─────────────────────────── 凭据 ───────────────────────────

/** 读凭据密文。 */
export function readCredential(sql: SqlStorage, uid: string): string | undefined {
  return firstRow(sql.exec<{ ciphertext: string }>('SELECT ciphertext FROM credentials WHERE uid = ?', uid))
    ?.ciphertext
}

/** 写凭据密文（**入参必须是已加密的密文**，本层不做加密）。 */
export function writeCredential(sql: SqlStorage, uid: string, ciphertext: string, now: number): void {
  sql.exec(
    `INSERT INTO credentials (uid, ciphertext, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
    uid,
    ciphertext,
    now,
  )
}

/**
 * 凭据 CAS 写（PR6）：仅当现存密文仍等于 `expectedCiphertext` 时才覆盖。
 *
 * `expectedCiphertext === undefined` 表示期望「尚无凭据行」。
 * 加密是异步的，await 期间另一写者（重登/续期）可能已写入更新凭据；
 * 无条件 upsert 会让旧值覆盖新值。CAS 冲突返回 false，由调用方决定
 * 拒绝覆盖还是重读合并。同步 SQL 段内完成比对与写入，DO 单线程下原子。
 */
export function writeCredentialCas(
  sql: SqlStorage,
  uid: string,
  ciphertext: string,
  now: number,
  expectedCiphertext: string | undefined,
): boolean {
  if (expectedCiphertext === undefined) {
    const r = sql.exec(
      'INSERT OR IGNORE INTO credentials (uid, ciphertext, updated_at) VALUES (?, ?, ?)',
      uid, ciphertext, now,
    )
    return r.rowsWritten > 0
  }
  const r = sql.exec(
    'UPDATE credentials SET ciphertext = ?, updated_at = ? WHERE uid = ? AND ciphertext = ?',
    ciphertext, now, uid, expectedCiphertext,
  )
  return r.rowsWritten > 0
}

/** 删凭据。 */
export function deleteCredential(sql: SqlStorage, uid: string): void {
  sql.exec('DELETE FROM credentials WHERE uid = ?', uid)
}

/** 列出所有持有凭据的 uid（不返回密文本身 —— 调用方按需逐条解密）。 */
export function listCredentialUids(sql: SqlStorage): string[] {
  return sql
    .exec<{ uid: string }>('SELECT uid FROM credentials')
    .toArray()
    .map((r) => r.uid)
}

// ─────────────────────────── 备份快照（PR8） ───────────────────────────

/**
 * 账号池备份快照：账号状态 + **凭据密文**（不含明文、不含登录会话/租约/
 * 配额等易失状态）。恢复到新 DO 后凭同一 CREDENTIAL_KEY 即可解密；
 * 快照文件本身仍须加密保管（见 scripts/do-export.mjs 与 DEPLOY.md）。
 */
export interface BackupSnapshot {
  version: 1
  exportedAt: number
  accounts: Array<{ uid: string; realm: string; state: string; updatedAt: number }>
  credentials: Array<{ uid: string; ciphertext: string; updatedAt: number }>
}

export function exportBackupSnapshot(sql: SqlStorage, now: number): BackupSnapshot {
  const accounts = sql.exec<{ uid: string; realm: string; state: string; updated_at: number }>(
    'SELECT uid, realm, state, updated_at FROM accounts ORDER BY uid',
  ).toArray().map((r) => ({ uid: r.uid, realm: r.realm, state: r.state, updatedAt: r.updated_at }))
  const credentials = sql.exec<{ uid: string; ciphertext: string; updated_at: number }>(
    'SELECT uid, ciphertext, updated_at FROM credentials ORDER BY uid',
  ).toArray().map((r) => ({ uid: r.uid, ciphertext: r.ciphertext, updatedAt: r.updated_at }))
  return { version: 1, exportedAt: now, accounts, credentials }
}

/** 恢复快照（upsert，不删快照外账号）。形状不合法抛错，绝不半写后静默。 */
export function importBackupSnapshot(sql: SqlStorage, snap: BackupSnapshot): { accounts: number; credentials: number } {
  if (snap.version !== 1 || !Array.isArray(snap.accounts) || !Array.isArray(snap.credentials)) {
    throw new Error('备份快照版本或形状不合法')
  }
  for (const a of snap.accounts) {
    if (typeof a.uid !== 'string' || a.uid === '' || typeof a.state !== 'string') throw new Error('备份快照账号行不合法')
    JSON.parse(a.state) // 状态必须是合法 JSON，坏行整批拒绝
  }
  for (const c of snap.credentials) {
    if (typeof c.uid !== 'string' || c.uid === '' || typeof c.ciphertext !== 'string' || c.ciphertext === '') {
      throw new Error('备份快照凭据行不合法')
    }
  }
  for (const a of snap.accounts) {
    sql.exec(
      `INSERT INTO accounts (uid, realm, state, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(uid) DO UPDATE SET realm = excluded.realm, state = excluded.state, updated_at = excluded.updated_at`,
      a.uid, a.realm === 'global' ? 'global' : 'cn', a.state, a.updatedAt,
    )
  }
  for (const c of snap.credentials) writeCredential(sql, c.uid, c.ciphertext, c.updatedAt)
  return { accounts: snap.accounts.length, credentials: snap.credentials.length }
}

// ─────────────────────────── 登录会话 ───────────────────────────

/** 写登录会话（幂等 upsert）。 */
export function writeLoginSession(sql: SqlStorage, state: string, payload: string, expiresAt: number): void {
  sql.exec(
    `INSERT INTO login_sessions (state, payload, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(state) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`,
    state,
    payload,
    expiresAt,
  )
}

/** 读登录会话；已过期视为不存在（并顺手删除）。 */
export function readLoginSession(sql: SqlStorage, state: string, now: number): string | undefined {
  const row = firstRow(
    sql.exec<{ payload: string; expires_at: number }>(
      'SELECT payload, expires_at FROM login_sessions WHERE state = ?',
      state,
    ),
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) {
    sql.exec('DELETE FROM login_sessions WHERE state = ?', state)
    return undefined
  }
  return row.payload
}

/** 登录会话原始行（载荷 + 过期时刻）。 */
export interface LoginSessionRow {
  payload: string
  expiresAt: number
}

/**
 * 读登录会话原始行；已过期视为不存在（并顺手删除）。
 *
 * 与 {@link readLoginSession} 的区别：连过期时刻一起返回 ——
 * 存量明文会话升级为加密格式时必须保留**原本的**过期时刻，
 * 不能借升级把能力凭证窗口续满。
 */
export function readLoginSessionRow(sql: SqlStorage, state: string, now: number): LoginSessionRow | undefined {
  const row = firstRow(
    sql.exec<{ payload: string; expires_at: number }>(
      'SELECT payload, expires_at FROM login_sessions WHERE state = ?',
      state,
    ),
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) {
    sql.exec('DELETE FROM login_sessions WHERE state = ?', state)
    return undefined
  }
  return { payload: row.payload, expiresAt: row.expires_at }
}

/** 删登录会话（登录完成后清理）。 */
export function deleteLoginSession(sql: SqlStorage, state: string): void {
  sql.exec('DELETE FROM login_sessions WHERE state = ?', state)
}

/** 清理过期登录会话。 */
export function pruneLoginSessions(sql: SqlStorage, now: number): number {
  const before = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM login_sessions'))?.n ?? 0
  sql.exec('DELETE FROM login_sessions WHERE expires_at <= ?', now)
  const after = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM login_sessions'))?.n ?? 0
  return before - after
}

/**
 * 安全读单行。
 *
 * ⚠️ **不要直接用 `.one()`**：0 行它会**抛异常**
 * （`Expected exactly one result from SQL query, but got no results.`），
 * 而「查不到」在本项目里是完全正常的路径（账号不存在、会话未绑定、进度未创建）。
 *
 * 这个坑是**实测踩到的**：`/admin/tasks/start` 对不存在的账号返回
 * `error code: 1101`（Worker 抛异常），根因就是 `.one()`，
 * 而代码本意是想返回「账号不存在 → 404」。
 * 改用 `toArray()` 取首元素，把「查不到」变成 `undefined` 而不是异常。
 */
function firstRow<T extends Record<string, SqlStorageValue>>(cursor: { toArray(): T[] }): T | undefined {
  const rows = cursor.toArray()
  return rows.length === 0 ? undefined : rows[0]
}

/** 读单条账号状态（JSON 文本）。不存在返回 undefined。 */
export function readAccount(sql: SqlStorage, uid: string): string | undefined {
  return firstRow(sql.exec<{ state: string }>('SELECT state FROM accounts WHERE uid = ?', uid))?.state
}

/** 列出某 realm 的全部账号状态（**只取 state 列**，不取多余的）。 */
export function listAccounts(sql: SqlStorage, realm: string): string[] {
  return sql
    .exec<{ state: string }>('SELECT state FROM accounts WHERE realm = ?', realm)
    .toArray()
    .map((row) => row.state)
}

/** 写入（upsert）单条账号状态。 */
export function writeAccount(sql: SqlStorage, uid: string, realm: string, state: string, now: number): void {
  sql.exec(
    `INSERT INTO accounts (uid, realm, state, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET state = excluded.state, realm = excluded.realm, updated_at = excluded.updated_at`,
    uid,
    realm,
    state,
    now,
  )
}

/** 删除单条账号。 */
export function deleteAccount(sql: SqlStorage, uid: string): void {
  sql.exec('DELETE FROM accounts WHERE uid = ?', uid)
}

/** 读会话绑定；已过期视为不存在。 */
export function readSession(sql: SqlStorage, key: string, now: number): string | undefined {
  const row = firstRow(
    sql.exec<{ uid: string; expires_at: number }>(
      'SELECT uid, expires_at FROM sessions WHERE key = ?',
      key,
    ),
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) return undefined
  return row.uid
}

/** 读会话行（含到期时刻，供续绑节流判断是否值得重写）。 */
export function readSessionRow(sql: SqlStorage, key: string): { uid: string; expiresAt: number } | undefined {
  const row = firstRow(
    sql.exec<{ uid: string; expires_at: number }>(
      'SELECT uid, expires_at FROM sessions WHERE key = ?',
      key,
    ),
  )
  return row === undefined ? undefined : { uid: row.uid, expiresAt: row.expires_at }
}

/** 写会话绑定（含 TTL）。 */
export function writeSession(sql: SqlStorage, key: string, uid: string, expiresAt: number): void {
  sql.exec(
    `INSERT INTO sessions (key, uid, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET uid = excluded.uid, expires_at = excluded.expires_at`,
    key,
    uid,
    expiresAt,
  )
}

/** 删除会话绑定。 */
export function deleteSession(sql: SqlStorage, key: string): void {
  sql.exec('DELETE FROM sessions WHERE key = ?', key)
}

/**
 * 条件解绑：只删仍指向 `uid` 的绑定。
 *
 * 并发请求可能已经把会话改绑到健康账号；失败请求无条件删会把新绑定也删掉。
 */
export function deleteSessionIfUid(sql: SqlStorage, key: string, uid: string): boolean {
  const cursor = sql.exec('DELETE FROM sessions WHERE key = ? AND uid = ?', key, uid)
  return cursor.rowsWritten > 0
}

/** 抢会话在途租约；同 owner 可续租，过期可接管。 */
export function tryAcquireSessionLease(
  sql: SqlStorage,
  key: string,
  owner: string,
  expiresAt: number,
  now: number,
): boolean {
  sql.exec('DELETE FROM session_leases WHERE key = ? AND expires_at <= ?', key, now)
  const cursor = sql.exec(
    `INSERT INTO session_leases (key, owner, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at
       WHERE session_leases.owner = excluded.owner`,
    key,
    owner,
    expiresAt,
  )
  return cursor.rowsWritten > 0
}

/** 释放会话在途租约（只删自己那把）。 */
export function releaseSessionLease(sql: SqlStorage, key: string, owner: string): void {
  sql.exec('DELETE FROM session_leases WHERE key = ? AND owner = ?', key, owner)
}

/** 清理过期会话，返回清理条数（用于观测）。 */
export function pruneSessions(sql: SqlStorage, now: number): number {
  const before = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions'))?.n ?? 0
  sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now)
  const after = firstRow(sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM sessions'))?.n ?? 0
  return before - after
}

/** 读任务进度（TaskRunner 用）。 */
export function readProgress(sql: SqlStorage, uid: string): string | undefined {
  return firstRow(sql.exec<{ payload: string }>('SELECT payload FROM task_progress WHERE uid = ?', uid))?.payload
}

/** 写任务进度。 */
export function writeProgress(sql: SqlStorage, uid: string, payload: string, now: number): void {
  sql.exec(
    `INSERT INTO task_progress (uid, payload, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(uid) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    uid,
    payload,
    now,
  )
}

/** 删任务进度（删账号时连带清理 TaskRunner 状态）。 */
export function deleteProgress(sql: SqlStorage, uid: string): void {
  sql.exec('DELETE FROM task_progress WHERE uid = ?', uid)
}

// ─────────────────────────── 续期租约 ───────────────────────────

/**
 * 尝试获取某账号的续期租约。成功返回 true。
 *
 * ⚠️ **必须同步执行、中间不 await**：DO 单线程下同步 SQL 段是原子的，
 * 这是跨 isolate 互斥成立的前提。先清过期租约再 `INSERT OR IGNORE`，
 * 以实际写入行数判定胜负 —— 两个 isolate 同时抢，只有一个能写进去。
 *
 * 租约带过期：持有者崩溃/被回收时不会永久锁死账号，
 * 过期后等待者可接管（等待者接管前会重读凭据，见 refresh-service）。
 */
export function tryAcquireRefreshLease(
  sql: SqlStorage,
  uid: string,
  owner: string,
  expiresAt: number,
  now: number,
): boolean {
  sql.exec('DELETE FROM refresh_leases WHERE uid = ? AND expires_at <= ?', uid, now)
  const cursor = sql.exec(
    'INSERT OR IGNORE INTO refresh_leases (uid, owner, expires_at) VALUES (?, ?, ?)',
    uid,
    owner,
    expiresAt,
  )
  return cursor.rowsWritten > 0
}

/** 释放续期租约（只删自己那把，防止误删接管者的租约）。 */
export function releaseRefreshLease(sql: SqlStorage, uid: string, owner: string): void {
  sql.exec('DELETE FROM refresh_leases WHERE uid = ? AND owner = ?', uid, owner)
}

// ─────────────────────────── 子密钥配额（PR3） ───────────────────────────

interface ApiKeyUsageRow extends Record<string, SqlStorageValue> {
  window_start: number
  requests: number
  input_tokens: number
  output_tokens: number
  reserved_tokens: number
  rejected: number
  last_at: number
  last_ip: string
  last_model: string
}

function usageFromRow(row: ApiKeyUsageRow): ApiKeyUsage {
  return {
    windowStart: row.window_start,
    requests: row.requests,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    reservedTokens: row.reserved_tokens,
    rejected: row.rejected,
    lastAt: row.last_at,
    lastIp: row.last_ip,
    lastModel: row.last_model,
  }
}

function writeApiKeyUsageRow(sql: SqlStorage, id: string, usage: ApiKeyUsage): void {
  sql.exec(
    `INSERT INTO api_key_usage
       (id, window_start, requests, input_tokens, output_tokens, reserved_tokens, rejected, last_at, last_ip, last_model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       window_start = excluded.window_start,
       requests = excluded.requests,
       input_tokens = excluded.input_tokens,
       output_tokens = excluded.output_tokens,
       reserved_tokens = excluded.reserved_tokens,
       rejected = excluded.rejected,
       last_at = excluded.last_at,
       last_ip = excluded.last_ip,
       last_model = excluded.last_model`,
    id,
    usage.windowStart,
    usage.requests,
    usage.inputTokens,
    usage.outputTokens,
    usage.reservedTokens,
    usage.rejected,
    usage.lastAt,
    usage.lastIp,
    usage.lastModel,
  )
}

/** 读一把子密钥的用量行（不存在返回 undefined）。 */
export function readApiKeyUsageRow(sql: SqlStorage, id: string): ApiKeyUsage | undefined {
  const row = firstRow(sql.exec<ApiKeyUsageRow>('SELECT * FROM api_key_usage WHERE id = ?', id))
  return row === undefined ? undefined : usageFromRow(row)
}

/** 读全部子密钥用量行（面板用）。 */
export function listApiKeyUsageRows(sql: SqlStorage): Record<string, ApiKeyUsage> {
  const out: Record<string, ApiKeyUsage> = {}
  for (const row of sql.exec<ApiKeyUsageRow & { id: string }>('SELECT * FROM api_key_usage').toArray()) {
    out[row.id] = usageFromRow(row)
  }
  return out
}

/**
 * 把存量 KV 用量种进 SQL（**只在 SQL 无行时**，INSERT OR IGNORE）。
 *
 * ⚠️ 并发首访时两边都读到旧 KV 值、都试图种入：IGNORE 保证只有一份生效，
 * 后到者随后读到的就是已种入（可能已被更新）的行，不会把计数打回去。
 */
export function seedApiKeyUsageRow(sql: SqlStorage, id: string, usage: ApiKeyUsage): void {
  sql.exec(
    `INSERT OR IGNORE INTO api_key_usage
       (id, window_start, requests, input_tokens, output_tokens, reserved_tokens, rejected, last_at, last_ip, last_model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    usage.windowStart,
    usage.requests,
    usage.inputTokens,
    usage.outputTokens,
    usage.reservedTokens ?? 0,
    usage.rejected,
    usage.lastAt,
    usage.lastIp,
    usage.lastModel,
  )
}

/** 删除一把子密钥的用量与全部预留（删钥匙/重置用量用）。 */
export function deleteApiKeyUsageRows(sql: SqlStorage, id: string): void {
  sql.exec('DELETE FROM api_key_reservations WHERE key_id = ?', id)
  sql.exec('DELETE FROM api_key_usage WHERE id = ?', id)
}

/**
 * 回收过期未结算的预留：把占住的 token 退回可用额度。
 *
 * ⚠️ 这是「失败路径忘了释放」的兜底，不是主路径 —— 主路径是显式
 * settle/release。没有兜底的话，一次 Worker 被回收就永久吃掉一份额度
 * 直到窗口重置。只退**同窗口**的预留：窗口已重置时 reserved 已清零，
 * 再退会把新窗口的预留扣成负数。
 */
function sweepExpiredReservations(sql: SqlStorage, keyId: string, usage: ApiKeyUsage, now: number): ApiKeyUsage {
  const expired = sql
    .exec<{ id: string; reserved_tokens: number; window_start: number }>(
      `SELECT id, reserved_tokens, window_start FROM api_key_reservations
       WHERE key_id = ? AND state = 'reserved' AND expires_at <= ?`,
      keyId,
      now,
    )
    .toArray()
  if (expired.length === 0) return usage
  let reserved = usage.reservedTokens
  for (const row of expired) {
    if (row.window_start === usage.windowStart) reserved -= row.reserved_tokens
    sql.exec(`UPDATE api_key_reservations SET state = 'expired' WHERE id = ?`, row.id)
  }
  return { ...usage, reservedTokens: Math.max(0, reserved) }
}

/** 预留结果。 */
export type ReserveQuotaResult =
  | { ok: true; reservationId: string; reservedTokens: number; usage: ApiKeyUsage }
  | { ok: false; reason: 'requests' | 'tokens'; message: string; usage: ApiKeyUsage }

/**
 * 原子预留一次请求配额（请求数 +1、token 按估算占用）。
 *
 * ## 🔴 为什么必须整段同步、无 await
 *
 * 旧实现「鉴权时读计数判超限 → 放行后异步记账」：并发请求全部读到
 * 同一个旧计数、全部判定未超限、全部放行，maxRequests 形同虚设；
 * 记账又是整表读-改-写，交错覆盖还会把已记的账抹掉。
 * 这里窗口重置、过期预留回收、判定、占用、写预留行在**同一同步段**
 * 完成，DO 单线程下不可能被另一个请求插入 —— 这是原子性的全部来源。
 *
 * token 判定用「已结算 + 已预留 + 本次估算 > 上限 ⇒ 拒绝」：
 * 估算偏大时会误拒贴近上限的请求，这是预留制的固有取舍
 * （宁可误拒一次，也不让单次请求把额度打穿数倍）。
 */
export function reserveApiKeyQuota(
  sql: SqlStorage,
  input: {
    id: string
    limits: ApiKeyLimits
    ip: string
    model: string
    estimatedTokens: number
    reservationId: string
    now: number
    ttlMs: number
  },
): ReserveQuotaResult {
  const { limits, now } = input
  const estimated = Math.max(0, Math.floor(input.estimatedTokens))
  let usage = readApiKeyUsageRow(sql, input.id) ?? emptyApiKeyUsage()
  if (isWindowExpired(usage, limits, now)) usage = resetUsageWindow(usage, now)
  if (usage.windowStart === 0) usage = { ...usage, windowStart: now }
  usage = sweepExpiredReservations(sql, input.id, usage, now)

  const deny = (reason: 'requests' | 'tokens', message: string): ReserveQuotaResult => {
    const next = { ...usage, rejected: usage.rejected + 1, lastAt: now, lastIp: input.ip, lastModel: input.model }
    writeApiKeyUsageRow(sql, input.id, next)
    return { ok: false, reason, message, usage: next }
  }
  if (limits.maxRequests > 0 && usage.requests >= limits.maxRequests) {
    return deny('requests', `已达请求数上限（${limits.maxRequests}）`)
  }
  if (
    limits.maxTokens > 0
    && usage.inputTokens + usage.outputTokens + usage.reservedTokens + estimated > limits.maxTokens
  ) {
    return deny(
      'tokens',
      `已达 token 上限（${limits.maxTokens}，本次预估需 ${estimated}，剩余 ${
        Math.max(0, limits.maxTokens - usage.inputTokens - usage.outputTokens - usage.reservedTokens)
      }）`,
    )
  }

  const next: ApiKeyUsage = {
    ...usage,
    requests: usage.requests + 1,
    reservedTokens: usage.reservedTokens + estimated,
    lastAt: now,
    lastIp: input.ip,
    lastModel: input.model,
  }
  writeApiKeyUsageRow(sql, input.id, next)
  sql.exec(
    `INSERT INTO api_key_reservations (id, key_id, reserved_tokens, window_start, state, created_at, expires_at)
     VALUES (?, ?, ?, ?, 'reserved', ?, ?)`,
    input.reservationId,
    input.id,
    estimated,
    next.windowStart,
    now,
    now + input.ttlMs,
  )
  return { ok: true, reservationId: input.reservationId, reservedTokens: estimated, usage: next }
}

/**
 * 结算一次预留：退掉预留占用，加上实际 input/output。
 *
 * ⚠️ 幂等：已结算的预留再调直接返回 false，**绝不双记**。
 * 已释放/已过期的预留仍可结算（聚合换渠道时先释放、后成功是真实路径），
 * 只是不再退预留（已经退过了）。
 */
export function settleApiKeyReservation(
  sql: SqlStorage,
  input: { reservationId: string; input: number; output: number; ip: string; model: string; now: number },
): boolean {
  const row = firstRow(
    sql.exec<{ key_id: string; reserved_tokens: number; window_start: number; state: string }>(
      'SELECT key_id, reserved_tokens, window_start, state FROM api_key_reservations WHERE id = ?',
      input.reservationId,
    ),
  )
  if (row === undefined || row.state === 'settled') return false
  const usage = readApiKeyUsageRow(sql, row.key_id)
  if (usage !== undefined) {
    const refund = row.state === 'reserved' && row.window_start === usage.windowStart ? row.reserved_tokens : 0
    writeApiKeyUsageRow(sql, row.key_id, {
      ...usage,
      reservedTokens: Math.max(0, usage.reservedTokens - refund),
      inputTokens: usage.inputTokens + Math.max(0, Math.floor(input.input)),
      outputTokens: usage.outputTokens + Math.max(0, Math.floor(input.output)),
      lastAt: input.now,
      ...(input.ip !== '' ? { lastIp: input.ip } : {}),
      ...(input.model !== '' ? { lastModel: input.model } : {}),
    })
  }
  sql.exec(`UPDATE api_key_reservations SET state = 'settled' WHERE id = ?`, input.reservationId)
  return true
}

/**
 * 释放一次预留（请求失败/取消、未产生 usage 时）。
 *
 * ⚠️ 只退 token 预留，**不退请求数**：请求确实被放行并占用了上游尝试，
 * 与旧口径一致（放行即计数）。幂等：重复释放无副作用。
 */
export function releaseApiKeyReservation(
  sql: SqlStorage,
  input: { reservationId: string; now: number },
): boolean {
  const row = firstRow(
    sql.exec<{ key_id: string; reserved_tokens: number; window_start: number; state: string }>(
      'SELECT key_id, reserved_tokens, window_start, state FROM api_key_reservations WHERE id = ?',
      input.reservationId,
    ),
  )
  if (row === undefined || row.state !== 'reserved') return false
  const usage = readApiKeyUsageRow(sql, row.key_id)
  if (usage !== undefined && row.window_start === usage.windowStart) {
    writeApiKeyUsageRow(sql, row.key_id, {
      ...usage,
      reservedTokens: Math.max(0, usage.reservedTokens - row.reserved_tokens),
    })
  }
  sql.exec(`UPDATE api_key_reservations SET state = 'released' WHERE id = ?`, input.reservationId)
  return true
}

/** 记一次被拒（rejected+1，不动请求/token 计数）。 */
export function recordApiKeyRejected(
  sql: SqlStorage,
  input: { id: string; limits: ApiKeyLimits; ip: string; model: string; now: number },
): void {
  let usage = readApiKeyUsageRow(sql, input.id) ?? emptyApiKeyUsage()
  if (isWindowExpired(usage, input.limits, input.now)) usage = resetUsageWindow(usage, input.now)
  if (usage.windowStart === 0) usage = { ...usage, windowStart: input.now }
  writeApiKeyUsageRow(sql, input.id, {
    ...usage,
    rejected: usage.rejected + 1,
    lastAt: input.now,
    lastIp: input.ip,
    lastModel: input.model,
  })
}

/** 无预留时直接补记 token（旧调用方/兜底路径）。 */
export function adjustApiKeyTokensRow(
  sql: SqlStorage,
  input: { id: string; limits: ApiKeyLimits; ip: string; model: string; input: number; output: number; now: number },
): void {
  let usage = readApiKeyUsageRow(sql, input.id) ?? emptyApiKeyUsage()
  if (isWindowExpired(usage, input.limits, input.now)) usage = resetUsageWindow(usage, input.now)
  if (usage.windowStart === 0) usage = { ...usage, windowStart: input.now }
  writeApiKeyUsageRow(sql, input.id, {
    ...usage,
    inputTokens: usage.inputTokens + Math.max(0, Math.floor(input.input)),
    outputTokens: usage.outputTokens + Math.max(0, Math.floor(input.output)),
    lastAt: input.now,
    ...(input.ip !== '' ? { lastIp: input.ip } : {}),
    ...(input.model !== '' ? { lastModel: input.model } : {}),
  })
}

// ─────────────────────────── 鉴权失败限速（PR3） ───────────────────────────

/** 鉴权失败滑动窗口判定结果。 */
export interface AuthFailureVerdict {
  limited: boolean
  count: number
  retryAfterMs: number
}

function authFailureVerdict(
  sql: SqlStorage,
  ip: string,
  now: number,
  windowMs: number,
  limit: number,
): AuthFailureVerdict {
  const rows = sql
    .exec<{ ts: number }>(
      'SELECT ts FROM auth_failures WHERE ip = ? AND ts > ? ORDER BY ts ASC',
      ip,
      now - windowMs,
    )
    .toArray()
  const count = rows.length
  const limited = limit > 0 && count >= limit
  return {
    limited,
    count,
    retryAfterMs: limited && rows[0] !== undefined ? Math.max(0, rows[0].ts + windowMs - now) : 0,
  }
}

/** 查某 IP 当前是否已被鉴权失败限速（不记录本次）。 */
export function checkAuthFailureRate(
  sql: SqlStorage,
  ip: string,
  now: number,
  windowMs: number,
  limit: number,
): AuthFailureVerdict {
  return authFailureVerdict(sql, ip, now, windowMs, limit)
}

/**
 * 记录一次鉴权失败并返回判定（滑动窗口：事件逐条过期，无固定窗口双倍突发）。
 *
 * 顺手清理全表过期事件，避免表无限增长（失败事件本身有上限：
 * 限速命中后调用方不再记录，见 authz 的内存负缓存）。
 */
export function recordAuthFailure(
  sql: SqlStorage,
  ip: string,
  now: number,
  windowMs: number,
  limit: number,
): AuthFailureVerdict {
  sql.exec('DELETE FROM auth_failures WHERE ts <= ?', now - windowMs)
  sql.exec('INSERT INTO auth_failures (ip, ts) VALUES (?, ?)', ip, now)
  return authFailureVerdict(sql, ip, now, windowMs, limit)
}

/** 鉴权成功后清掉该 IP 的失败计数（正常客户端打错几次后改对，不该被拖累）。 */
export function clearAuthFailures(sql: SqlStorage, ip: string): void {
  sql.exec('DELETE FROM auth_failures WHERE ip = ?', ip)
}
