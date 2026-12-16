/**
 * PR6「任务与状态可靠性」回归测试。
 *
 * 覆盖：TaskRunner 自愈/重试/write-ahead/间隔、领奖判据、状态深归一化、
 * 损坏记录隔离、迁移标志、凭据 CAS、usage 降级、cron 分批、目录 401
 * 与缓存隔离、冷却解冻/resetAt 钳制、WAF 隔离、重登清自动禁用、
 * 供应商契约、MP machine id 派生。全部 mock，零真实请求。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import {
  isIrreversibleAction,
  isRetryableTaskFailure,
  nextAlarmAfterStep,
  normalizeRunState,
  quarantinedRunState,
  retryDelayMs,
  shouldRetryTaskStep,
} from '../src/taskrunner/steps.ts'
import { isClaimOutcomeOk } from '../src/taskrunner/verify.ts'
import {
  clampResetAt,
  createAccountState,
  hardCooldownExpired,
  healthy,
  normalizeAccountState,
} from '../src/pool/state.ts'
import {
  migrate,
  readCredential,
  writeAccount,
  writeCredential,
  writeCredentialCas,
  type SqlStorage,
} from '../src/store/db.ts'
import {
  compactUsageState,
  emptyUsageState,
  MAX_USAGE_MODELS_PER_DAY,
  recordUsageInto,
  summarizeUsageState,
  USAGE_OTHER_KEY,
} from '../src/store/usage.ts'
import { runBatchedWithBudget } from '../src/cron-batch.ts'
import { validateProviderContracts, LOGIN_WIRING, providerIds } from '../src/providers/index.ts'
import { deriveMpMachineId, FINGERPRINT_REGISTRY, CLIENT_VERSION } from '../src/upstream/headers.ts'

const require = createRequire(import.meta.url)
const NOW = 1_800_000_000_000

function makeSql(): SqlStorage {
  const { DatabaseSync } = require('node:sqlite') as {
    DatabaseSync: new (path: string) => {
      prepare(query: string): {
        all(...bindings: unknown[]): unknown[]
        run(...bindings: unknown[]): { changes: number | bigint }
      }
    }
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

function source(path: string): string {
  return readFileSync(`${process.cwd()}/${path}`, 'utf8')
}

// ── A. TaskRunner ──

test('PR6 A：幂等 start 补排 alarm（源码接线）', () => {
  const src = source('src/taskrunner/TaskRunnerDO.ts')
  const idempotent = src.slice(src.indexOf('existing !== undefined'), src.indexOf('const state: RunState'))
  assert.match(idempotent, /setAlarm\(resumeAt\)/, '幂等续跑必须补排 alarm')
  assert.match(idempotent, /nextAlarmAt/, '补排不早于已排定时刻')
})

test('PR6 A：损坏进度隔离成已结束状态，不毒丸队列', () => {
  const q = quarantinedRunState('u1', NOW, '任务进度损坏，已隔离重置')
  assert.equal(q.finished, true)
  assert.deepEqual(q.queue, [])
  assert.match(q.recoveryNote ?? '', /隔离/)
  const src = source('src/taskrunner/TaskRunnerDO.ts')
  assert.match(src, /quarantinedRunState\(uid/, 'load 必须隔离坏 JSON 而不是裸抛')
})

test('PR6 A：运行状态深归一化丢弃坏条目并记录原因', () => {
  const state = normalizeRunState({
    uid: 'u1',
    queue: [
      { code: 'a', action: 'checkin', delayMs: 1000 },
      { code: '', action: 'x', delayMs: -5 },
      null,
      { code: 'b', action: 'lottery', delayMs: Number.NaN, attempts: 2 },
    ],
    done: [{ code: 'z', action: 'balance', ok: true, detail: 'ok' }, 'bad'],
    finished: false,
    startedAt: NOW,
    updatedAt: NOW,
    pendingIntent: { code: 'b', action: 'lottery', startedAt: NOW, attempt: 1 },
  }, 'u1')
  assert.ok(state)
  assert.equal(state.queue.length, 2)
  assert.equal(state.queue[1]?.delayMs, 0)
  assert.equal(state.queue[1]?.attempts, 2)
  assert.equal(state.done.length, 1)
  assert.match(state.recoveryNote ?? '', /隔离/)
  assert.equal(state.pendingIntent?.action, 'lottery')
})

test('PR6 A：可重试失败有限退避，确定性失败不重试', () => {
  assert.equal(isRetryableTaskFailure('上游 503 服务繁忙'), true)
  assert.equal(isRetryableTaskFailure('fetch failed: network timeout'), true)
  assert.equal(isRetryableTaskFailure('进度未达标：0/1'), true)
  assert.equal(isRetryableTaskFailure('401 unauthorized 凭据失效'), false)
  assert.equal(isRetryableTaskFailure('未注册的动作：foo'), false)
  assert.equal(isRetryableTaskFailure('inactive 无领取资格'), false)
  assert.equal(isRetryableTaskFailure('某种未知错误'), false)
  const step = { code: 'a', action: 'checkin', delayMs: 1000 }
  assert.ok(retryDelayMs(step, 1) >= 5000)
  assert.ok(retryDelayMs(step, 2) > retryDelayMs(step, 1), '退避递增')
  assert.equal(shouldRetryTaskStep({ code: 'x', action: 'lottery', delayMs: 0 }, '上游 503', 1), false,
    '不可逆步模糊失败不重放')
  assert.equal(shouldRetryTaskStep({ code: 'x', action: 'lottery', delayMs: 0 }, '进度未达标', 1), true)
  assert.equal(shouldRetryTaskStep(step, '上游 503', 3), false, '重试有界')
})

test('PR6 A：领奖失败不报成功，幂等已领取算成功', () => {
  const verify = (done: boolean, claimed = false) => ({
    task: claimed ? { claimed: true } as never : undefined,
    done,
    attempts: 1,
    detail: '',
  })
  assert.equal(isClaimOutcomeOk({ verify: verify(false), claim: undefined }), false, '未达标不是成功')
  assert.equal(isClaimOutcomeOk({
    verify: verify(true),
    claim: { claimed: false, credit: 0, energy: 0, detail: '领奖失败：500' },
  }), false, '达标但领奖失败不是成功')
  assert.equal(isClaimOutcomeOk({
    verify: verify(true),
    claim: { claimed: true, credit: 10, energy: 0, detail: '已领取' },
  }), true)
  assert.equal(isClaimOutcomeOk({
    verify: verify(true),
    claim: { claimed: false, credit: 0, energy: 0, detail: '此前已领取过（幂等命中）' },
  }), true)
  assert.equal(isClaimOutcomeOk({ verify: verify(true, true), claim: undefined }), true)
})

test('PR6 A：write-ahead 意图与崩溃重放保守跳过不可逆步', () => {
  assert.equal(isIrreversibleAction('expert5'), true)
  assert.equal(isIrreversibleAction('lottery'), true)
  assert.equal(isIrreversibleAction('checkin'), false)
  assert.equal(isIrreversibleAction('verifyAndClaim'), false)
  const src = source('src/taskrunner/TaskRunnerDO.ts')
  assert.match(src, /pendingIntent = \{/, '执行前落盘意图')
  assert.match(src, /uncertain: true/, '崩溃重放标记不确定并跳过')
  assert.match(src, /避免重复消耗/, '保守跳过原因可见')
})

test('PR6 A：步间间隔从结束时刻起算', () => {
  assert.equal(nextAlarmAfterStep(10_000, 45_000, 12_000), 55_000)
  assert.equal(nextAlarmAfterStep(10_000, 1000, 20_000), 20_000, '不排到过去')
  const src = source('src/taskrunner/TaskRunnerDO.ts')
  assert.match(src, /const endedAt = Date\.now\(\)/, '完成时刻单独记录')
  assert.doesNotMatch(src, /setAlarm\(now \+ Math\.max\(0, step\.delayMs\)\)/, '不再用开始时刻排下一步')
})

// ── B. 状态容错与迁移 ──

test('PR6 B：normalize 深校验嵌套 null/NaN/负数/非法枚举', () => {
  const state = normalizeAccountState({
    uid: 'u1',
    provider: 'BAD PROVIDER!',
    realm: 'moon',
    disabled: true,
    reason: '已被手动停用',
    until: -100,
    coolKind: 'weird',
    fails: -3,
    successCount: 2.9,
    modelCooldowns: {
      good: { until: NOW + 1000, resetAt: NOW + 500, reason: 'x', hits: 2, auditOnly: false },
      bad: null,
      empty: { until: 0, resetAt: 0 },
      neg: { until: -1, resetAt: Number.NaN },
    },
    tokenUsage: null,
    modelCosts: { m: { per1k: -1, lastSeen: NOW }, n: null },
    credits: 100,
    creditsExpiring: 999,
    lastCheckinDay: 'not-a-date',
  })
  assert.ok(state)
  assert.equal(state.provider, 'workbuddy')
  assert.equal(state.realm, 'cn')
  assert.equal(state.until, 0)
  assert.equal(state.coolKind, '')
  assert.equal(state.fails, 0)
  assert.equal(state.successCount, 2)
  assert.deepEqual(Object.keys(state.modelCooldowns), ['good'])
  assert.deepEqual(state.tokenUsage, { input: 0, output: 0 })
  assert.equal(state.creditsExpiring, 100, '快过期子集不超过总额')
  assert.equal(state.lastCheckinDay, '')
  assert.equal(state.disabledOrigin, 'manual', '存量手动禁用保守推断')
})

test('PR6 B：存量 session_dead 自动禁用推断为 auto', () => {
  const state = normalizeAccountState({
    uid: 'u1', disabled: true, reason: 'session dead (12153 ×3)',
  })
  assert.equal(state?.disabledOrigin, 'auto')
})

test('PR6 B：损坏账号记录隔离，整表不打挂（真实 SQLite）', () => {
  const sql = makeSql()
  const good = createAccountState({ uid: 'good', nickname: '好', realm: 'cn', provider: 'buddy' })
  writeAccount(sql, 'good', 'cn', JSON.stringify(good), NOW)
  writeAccount(sql, 'bad', 'cn', '{not json', NOW)
  writeAccount(sql, 'ugly', 'cn', JSON.stringify({ uid: 'ugly', modelCooldowns: null }), NOW)
  const src = source('src/pool/AccountPoolDO.ts')
  assert.match(src, /function parseAccountRaw/, '统一安全解析入口')
  assert.doesNotMatch(src, /normalizeAccountState\(JSON\.parse\(raw\)\)/, '不再裸抛 JSON.parse')
  assert.doesNotMatch(src, /JSON\.parse\(raw\) as AccountState/, '不再裸断言')
})

test('PR6 B：迁移标志按 realm 且失败不落标志', () => {
  const src = source('src/pool/AccountPoolDO.ts')
  assert.match(src, /buddyIdMigrated:\$\{realm\}/, '标志按 realm 分开')
  assert.match(src, /if \(result\.complete\) await this\.ctx\.storage\.put\(flagKey, true\)/,
    '失败不落成功标志，可重试')
  assert.match(src, /state\.realm === 'global'/, '按账号实际 realm 判定')
})

test('PR6 B：putCredential CAS 冲突拒绝覆盖更新者（真实 SQLite）', () => {
  const sql = makeSql()
  writeCredential(sql, 'u1', 'cipher-old', NOW)
  assert.equal(writeCredentialCas(sql, 'u1', 'cipher-new', NOW + 1, 'cipher-old'), true)
  assert.equal(readCredential(sql, 'u1'), 'cipher-new')
  // 旧写者拿着过期快照再写：冲突，不覆盖
  assert.equal(writeCredentialCas(sql, 'u1', 'cipher-stale', NOW + 2, 'cipher-old'), false)
  assert.equal(readCredential(sql, 'u1'), 'cipher-new')
  // 期望无行时已有行：冲突
  assert.equal(writeCredentialCas(sql, 'u1', 'cipher-x', NOW + 3, undefined), false)
  // 期望无行且确实无行：成功
  assert.equal(writeCredentialCas(sql, 'u2', 'cipher-a', NOW, undefined), true)
  const refresh = source('src/providers/refresh-service.ts')
  assert.match(refresh, /putCredential\(uid, fresh, now\(\), base\)/, '续期带期望旧值走 CAS')
})

// ── C. 写预算与 usage 降级 ──

test('PR6 C：usage byModel 超限聚合 other，总量守恒且降级可见', () => {
  const state = emptyUsageState()
  for (let i = 0; i < MAX_USAGE_MODELS_PER_DAY + 25; i += 1) {
    recordUsageInto(state, {
      at: NOW, uid: 'u1', model: `model-${i}`, input: 10, output: 5, ok: true, ms: 100,
    }, NOW)
  }
  const day = Object.values(state.days)[0]
  assert.ok(day)
  assert.ok(Object.keys(day.byModel).length <= MAX_USAGE_MODELS_PER_DAY + 1)
  assert.ok(day.byModel[USAGE_OTHER_KEY], '溢出聚合进 other')
  assert.equal(day.count, MAX_USAGE_MODELS_PER_DAY + 25, '总量不丢')
  const summary = summarizeUsageState(state, 0, NOW)
  assert.equal(summary.total, MAX_USAGE_MODELS_PER_DAY + 25)
  assert.ok(summary.degradedKeys > 0, '降级有记录，不静默')
})

test('PR6 C：存量膨胀 usage 压缩后总量守恒', () => {
  const state = emptyUsageState()
  recordUsageInto(state, { at: NOW, uid: 'u1', model: 'm0', input: 1, output: 1, ok: true, ms: 1 }, NOW)
  const day = Object.values(state.days)[0]!
  for (let i = 0; i < 150; i += 1) {
    day.byModel[`legacy-${i}`] = { count: i + 1, input: i, output: i, failed: 0 }
  }
  const before = Object.values(day.byModel).reduce((a, d) => a + d.count, 0)
  const merged = compactUsageState(state)
  assert.ok(merged > 0)
  const after = Object.values(day.byModel).reduce((a, d) => a + d.count, 0)
  assert.equal(after, before)
  assert.ok(Object.keys(day.byModel).length <= MAX_USAGE_MODELS_PER_DAY + 1)
})

test('PR6 C：高频写合并接线（缓冲/alarm flush/会话节流/lastUsedAt 行级）', () => {
  const src = source('src/pool/AccountPoolDO.ts')
  assert.match(src, /pendingUsage/, '用量攒批')
  assert.match(src, /flushPendingWrites/, '统一 flush')
  assert.match(src, /override async alarm/, 'alarm 兜底 flush')
  assert.match(src, /existing\.expiresAt > now \+ ttlMs \/ 2/, '会话续绑节流')
  assert.doesNotMatch(src, /lastUsedAt 节流更新（面板展示用，不值得每请求重写整个记录表）\n    if/,
    '不再为 lastUsedAt 整表重写')
})

test('PR6 C：cron 分批并发上限与时间预算，剩余下轮', async () => {
  let concurrent = 0
  let maxConcurrent = 0
  const items = Array.from({ length: 20 }, (_, i) => i)
  const result = await runBatchedWithBudget(
    items,
    { concurrency: 3, maxItems: 50, deadlineAt: Date.now() + 10_000 },
    async () => {
      concurrent += 1
      maxConcurrent = Math.max(maxConcurrent, concurrent)
      await new Promise((r) => setTimeout(r, 5))
      concurrent -= 1
    },
  )
  assert.equal(result.processed, 20)
  assert.equal(result.deferred, 0)
  assert.ok(maxConcurrent <= 3, `并发不超过上限（实得 ${maxConcurrent}）`)

  let clock = 0
  const budgeted = await runBatchedWithBudget(
    items,
    { concurrency: 2, maxItems: 50, deadlineAt: 100, now: () => clock },
    async () => { clock += 60 },
  )
  assert.ok(budgeted.deferred > 0, '超预算剩余下轮')
  assert.ok(budgeted.processed < 20)

  const capped = await runBatchedWithBudget(
    items,
    { concurrency: 4, maxItems: 5, deadlineAt: Date.now() + 10_000 },
    async () => {},
  )
  assert.equal(capped.processed, 5)
  assert.equal(capped.deferred, 15)

  const index = source('src/index.ts')
  assert.match(index, /runBatchedWithBudget/, 'cron 续期走分批执行器')
  const scheduled = index.slice(index.indexOf('async function scheduled'))
  assert.ok(scheduled.indexOf('startRun') < scheduled.indexOf('refreshExpiringCredentials(env, now)'),
    '任务扇出先于续期扫描，不被阻塞')
})

// ── D. 供应商状态细节 ──

test('PR6 D：minimax 目录 401 不被兜底掩盖', async () => {
  const { minimaxProvider } = await import('../src/providers/minimax.ts')
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch
  try {
    await assert.rejects(
      minimaxProvider.listModels(
        { provider: 'minimax', uid: 'u401', accessToken: 't', refreshToken: '', expiresAt: 0, nickname: '', extras: {} },
        AbortSignal.timeout(5000),
      ),
      /401|凭据已失效/,
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test('PR6 D：codearts 目录 401 不掩盖且兜底不缓存（源码接线）', () => {
  const src = source('src/providers/codearts.ts')
  assert.match(src, /throwOnAuth/, '签名 GET 透出鉴权状态')
  assert.match(src, /if \(entries\.length > 0\)/, '只有远端目录入缓存')
  assert.match(src, /cachedModelsByUid/, '缓存按账号分键')
  assert.match(src, /remoteBenefitIdsByUid/, 'benefit 集合按账号隔离')
})

test('PR6 D：trae 目录/通道缓存按账号隔离', () => {
  const src = source('src/providers/trae.ts')
  assert.match(src, /cachedModelsByUid/, '目录缓存按 uid')
  assert.match(src, /credential\.uid.*request\.model|uid.*model/, '通道缓存带 uid 维度')
})

test('PR6 D：hard 冷却到期自动解冻，resetAt 钳制上限', () => {
  const state = createAccountState({ uid: 'u1', nickname: '', realm: 'cn', provider: 'buddy' })
  state.coolKind = 'hard'
  state.until = NOW + 60_000
  assert.equal(healthy(state, NOW), false)
  assert.equal(hardCooldownExpired(state, NOW), false)
  assert.equal(healthy(state, NOW + 61_000), true, '到期自动可选')
  assert.equal(hardCooldownExpired(state, NOW + 61_000), true)
  assert.equal(clampResetAt(NOW - 1, NOW), 0)
  assert.equal(clampResetAt(Number.NaN, NOW), 0)
  assert.equal(clampResetAt(NOW + 365 * 24 * 3600_000, NOW), NOW + 30 * 24 * 3600_000)
  assert.equal(clampResetAt(NOW + 3600_000, NOW), NOW + 3600_000)
})

test('PR6 D：WAF gate 按 provider 隔离接线', () => {
  const pool = source('src/pool/AccountPoolDO.ts')
  assert.match(pool, /wafGate:\$\{provider\}/, 'gate 键带 provider')
  const gateway = source('src/gateway/server.ts')
  assert.match(gateway, /wafGateActive\(Date\.now\(\), providerId\)/)
  assert.match(gateway, /noteWaf\(candidate\.uid, Date\.now\(\), providerId\)/)
})

test('PR6 D：重登清自动禁用、保留人工禁用接线', () => {
  const pool = source('src/pool/AccountPoolDO.ts')
  assert.match(pool, /clearAutoDisabled && state\.disabled && state\.disabledOrigin === 'auto'/)
  assert.match(pool, /state\.disabledOrigin = disabled \? 'manual' : ''/)
  const index = source('src/index.ts')
  const reviveCalls = index.match(/pool\.revive\(storageUid, now, undefined, true\)/g) ?? []
  assert.ok(reviveCalls.length >= 2, '登录与导入都清自动禁用')
})

test('PR6 D：credits 接线（余额写回快照）', () => {
  const pool = source('src/pool/AccountPoolDO.ts')
  assert.match(pool, /async noteCredits/)
  const index = source('src/index.ts')
  assert.match(index, /pool\.noteCredits\(a\.uid, b\.total/)
  const gateway = source('src/gateway/server.ts')
  assert.match(gateway, /pool\.noteCredits\(picked\.uid, balance\.total/)
})

test('PR6 D：供应商注册契约一致', () => {
  assert.deepEqual(validateProviderContracts(), [])
  assert.deepEqual(Object.keys(LOGIN_WIRING).sort(), providerIds().slice().sort(),
    '每家供应商都有登录接线登记')
})

test('PR6 D：MP machine id 按账号派生稳定值，指纹登记表一致', async () => {
  const a1 = await deriveMpMachineId('uid-a')
  const a2 = await deriveMpMachineId('uid-a')
  const b = await deriveMpMachineId('uid-b')
  assert.equal(a1, a2, '同账号恒定')
  assert.notEqual(a1, b, '不同账号不同')
  assert.match(a1, /^[0-9a-f]{32}$/)
  assert.equal(FINGERPRINT_REGISTRY.buddy.clientVersion, CLIENT_VERSION)
  assert.equal(FINGERPRINT_REGISTRY.mp.machineId, 'per-account-derived')
  const headers = source('src/upstream/headers.ts')
  assert.doesNotMatch(headers, /MP_MACHINE_ID =/, '不再有全账号共用常量')
})
