/**
 * PR8「工程补强」行为测试：备份快照往返、拆分模块的纯函数、
 * 统一超时 helper。全部打真实 SQLite / 真实实现，不做字符串断言。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  exportBackupSnapshot,
  importBackupSnapshot,
  readAccount,
  readCredential,
  writeAccount,
  writeCredential,
  type SqlStorage,
} from '../src/store/db.ts'
import { scanModelField } from '../src/gateway/peek-model.ts'
import { parseCodeArtsCallbackQuery } from '../src/login/callback-page.ts'
import { boundedSignal } from '../src/upstream/bounded.ts'
import { makeSql } from './helpers/sql.ts'



test('备份快照往返：账号与凭据密文完整恢复，重复导入幂等', () => {
  const src = makeSql()
  writeAccount(src, 'u1', 'cn', JSON.stringify({ uid: 'u1', provider: 'trae' }), 100)
  writeCredential(src, 'u1', 'ciphertext-abc', 100)
  const snap = exportBackupSnapshot(src, 200)
  assert.equal(snap.version, 1)
  assert.equal(snap.accounts.length, 1)
  assert.equal(snap.credentials[0]?.ciphertext, 'ciphertext-abc')

  const dst = makeSql()
  assert.deepEqual(importBackupSnapshot(dst, snap), { accounts: 1, credentials: 1 })
  assert.deepEqual(importBackupSnapshot(dst, snap), { accounts: 1, credentials: 1 })
  assert.equal(readCredential(dst, 'u1'), 'ciphertext-abc')
  assert.ok((readAccount(dst, 'u1') ?? '').includes('"trae"'))
})

test('备份快照形状不合法整批拒绝，不半写', () => {
  const dst = makeSql()
  assert.throws(
    () => importBackupSnapshot(dst, {
      version: 1,
      exportedAt: 0,
      accounts: [{ uid: 'u1', realm: 'cn', state: '{bad json', updatedAt: 0 }],
      credentials: [],
    }),
    /JSON|不合法/,
  )
  assert.equal(readAccount(dst, 'u1'), undefined)
  assert.throws(
    () => importBackupSnapshot(dst, {
      version: 1,
      exportedAt: 0,
      accounts: [],
      credentials: [{ uid: 'u1', ciphertext: '', updatedAt: 0 }],
    }),
    /不合法/,
  )
})

test('scanModelField：截断 JSON 与转义模型名', () => {
  assert.equal(scanModelField('{"model":"trae/gpt-x","messages":['), 'trae/gpt-x')
  assert.equal(scanModelField('{"messages":[]}'), '')
  assert.equal(scanModelField('{"model":"a\\"b"}'), 'a"b')
})

test('parseCodeArtsCallbackQuery：secret 与拼进 state 的最坏形态', () => {
  const a = parseCodeArtsCallbackQuery(new URLSearchParams('state=s1&secret=k1'))
  assert.deepEqual(a, { state: 's1', secret: 'k1', fingerprintToken: '' })
  const b = parseCodeArtsCallbackQuery(new URLSearchParams('state=s2?secret=k2'))
  assert.equal(b.state, 's2')
  assert.equal(b.secret, 'k2')
})

test('boundedSignal：stop 后超时不再触发，客户端取消仍生效', async () => {
  const bounded = boundedSignal(undefined, 20)
  bounded.stop()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(bounded.signal.aborted, false)

  const client = new AbortController()
  const withClient = boundedSignal(client.signal, 60_000)
  client.abort()
  assert.equal(withClient.signal.aborted, true)
  withClient.stop()
})
