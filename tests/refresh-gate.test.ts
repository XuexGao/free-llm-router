/**
 * 续期单飞闸门的单测。
 *
 * ## 为什么这些断言重要
 *
 * 多家供应商的 `refresh_token` 是**一次性轮换**的。本项目有 5 条独立续期入口
 * （cron / 网关两条 / 目录重试 / 管理 API），并发消费同一把 RT 时：
 * 第 1 个成功并作废旧 RT，第 2..N 个必然 `invalid_grant`，
 * **输家会把健康账号标成「需重新登录」**。
 *
 * 这不是理论风险 —— 参考实现 `service.ts:142-154` 记录了 CodeArts 的同型事故，
 * 本项目也在 minimax 上真实发生过。
 *
 * ⇒ 这些断言锁的是「**同一账号并发只发一次上游请求**」，
 * 以及「**不同账号互不阻塞**」（否则一个慢续期会拖住整个池）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createRefreshGate, withRefreshGate, refreshGateKey } from '../src/providers/refresh-gate.ts'

test('🔴 同一 key 并发只执行一次（其余调用共享结果）', async () => {
  const gate = createRefreshGate<string>()
  let calls = 0
  const task = async (): Promise<string> => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return 'fresh'
  }
  const [a, b, c] = await Promise.all([
    gate.run('k', task),
    gate.run('k', task),
    gate.run('k', task),
  ])
  assert.equal(calls, 1, `并发 3 次只应执行 1 次，实际 ${calls} 次`)
  assert.equal(a, 'fresh')
  assert.equal(b, 'fresh')
  assert.equal(c, 'fresh')
})

test('⚠️ 不同 key 必须并行，不能被彼此阻塞', async () => {
  const gate = createRefreshGate<string>()
  const order: string[] = []
  const slow = async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 40))
    order.push('slow')
    return 's'
  }
  const fast = async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    order.push('fast')
    return 'f'
  }
  const [s, f] = await Promise.all([gate.run('slow', slow), gate.run('fast', fast)])
  assert.equal(s, 's')
  assert.equal(f, 'f')
  // 快的必须先完成 —— 若共用一把锁，顺序会反过来
  assert.deepEqual(order, ['fast', 'slow'], '不同账号必须并行')
})

test('⚠️ 失败后闸门必须释放（否则该账号再也续不了）', async () => {
  const gate = createRefreshGate<string>()
  let calls = 0
  await assert.rejects(
    gate.run('k', async () => {
      calls += 1
      throw new Error('boom')
    }),
  )
  // 第二次必须能重新执行
  const ok = await gate.run('k', async () => {
    calls += 1
    return 'ok'
  })
  assert.equal(ok, 'ok')
  assert.equal(calls, 2, '失败后必须允许重试')
  assert.equal(gate.size(), 0, '完成后不得残留条目')
})

test('⚠️ key 分隔符必须避免撞键', () => {
  // `providerId='a:b', uid='c'` 与 `providerId='a', uid='b:c'`
  // 用 ':' 拼会撞成同一个 key ⇒ 两个不同账号共享一把锁。
  assert.notEqual(refreshGateKey('cn', 'a:b', 'c'), refreshGateKey('cn', 'a', 'b:c'))
  assert.notEqual(refreshGateKey('cn', 'p', 'u'), refreshGateKey('global', 'p', 'u'), 'realm 必须入 key')
})

test('🔴 跨供应商共享闸门：同 uid 不同供应商不得互相阻塞', async () => {
  /*
   * ⚠️ 这条是真实场景：`uid` 在不同供应商下可能碰巧相同（例如都从 token 派生）。
   * 若 key 只用 uid，就会让两家毫不相干的账号共用一把锁。
   */
  const order: string[] = []
  const slowA = async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 40))
    order.push('minimax')
    return 'a'
  }
  const fastB = async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    order.push('raccoon')
    return 'b'
  }
  const [a, b] = await Promise.all([
    withRefreshGate('cn', 'minimax', 'same-uid', slowA),
    withRefreshGate('cn', 'raccoon', 'same-uid', fastB),
  ])
  assert.equal(a, 'a')
  assert.equal(b, 'b')
  assert.deepEqual(order, ['raccoon', 'minimax'], '不同供应商必须并行')
})