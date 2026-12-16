/**
 * TaskRunner Durable Object：**每账号一个**，把长任务拆成 alarm 步进的状态机。
 *
 * ## 为什么必须是状态机 + alarm，而不能「一个请求里 sleep 到底」
 *
 * AGENTS.md §2.4 记录了实测数据：Go 侧单账号跑完全部任务要**数分钟**
 * （`mpChatEventGap = 45s`，`Sequential_Tasks_6` 约 8 分钟）。
 * 而 Workers 的普通请求 handler **没有跨请求的后台执行**：
 * `setInterval` 只在请求上下文内有效，请求结束即冻结；`ctx.waitUntil()` 只延长 30 秒。
 *
 * ⇒ 唯一可行形态是：**每次 alarm 只执行一步**，存进度，再 `setAlarm()` 排下一步。
 *
 * ## 这个设计顺带解决了两个 Go 侧的痛点
 *
 * 1. **per-account 串行**：DO 天然单线程，**语义完全等价**于 Go 侧的
 *    `sync.Mutex TryLock`（`panel.go:96`），但不需要自己写锁。
 *    Go 侧要靠这把锁防「expert 系任务重复消耗真实对话」，这里由运行时保证。
 * 2. **可恢复**：进度存 DO storage，实例被回收后 alarm 仍会重新唤起 ——
 *    比 Go 侧「进程重启即丢队列」更强。
 *
 * ## 10ms CPU 纪律（Free 计划，AGENTS.md §8.2.2）
 *
 * 每一步只做：**发一个上游请求 → 解析小 JSON → 写一次状态 → 排下一步**。
 * 绝不在这里做批量循环。等待时间用 `setAlarm(now + delay)` 表达，**不用 sleep** ——
 * 因为 CPU 只计「实际执行代码」的时间，等待网络 I/O 不计入。
 *
 * ## ⚠️ 一个必须记住的约束：DO 不能接收函数
 *
 * DO 的 RPC 只传**可结构化克隆**的值，**函数无法跨 isolate 传递**。
 * 因此执行器**不能**由调用方注入，必须在 DO 内部按 `action` 名解析
 * （见 `resolveAction`）。这也是 `TaskStep.action` 是**字符串**而不是函数的原因。
 */

import { DurableObject } from 'cloudflare:workers'
import type { Env } from '../env.js'
import { deleteProgress, migrate, readProgress, writeProgress } from '../store/db.js'
import { executeAction, type ActionContext, type ActionResult } from './actions.js'
import {
  GAP,
  isIrreversibleAction,
  shouldRetryTaskStep,
  nextAlarmAfterStep,
  normalizeRunState,
  quarantinedRunState,
  retryDelayMs,
  sanitizeRunContext,
  type RunContext,
  type RunState,
  type TaskStep,
} from './steps.js'

export class TaskRunnerDO extends DurableObject<Env> {
  /** 当前运行状态（内存镜像；权威副本在 SQLite）。 */
  private run: RunState | undefined
  /** 当前运行的账号上下文。 */
  private context: RunContext | undefined

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage.sql)
    })
  }

  /**
   * 启动（或续跑）一次任务运行。
   *
   * 幂等：若已有未完成的运行，**不覆盖**，直接返回当前状态 ——
   * 避免 Cron 重复触发把队列重置成初始态（Go 侧靠 `q.running` 防重入）。
   */
  async start(uid: string, steps: TaskStep[], context: RunContext, now: number): Promise<RunState> {
    const existing = await this.load(uid)
    if (existing !== undefined && !existing.finished && existing.queue.length > 0) {
      // 幂等续跑也要顺手清洗存量 context 里的明文令牌（见 alarm 里的说明），
      // 不能等到下一步 alarm 才清 —— 队列可能排在很久之后。
      const raw = await this.ctx.storage.get<unknown>('context')
      const clean = sanitizeRunContext(raw)
      if (clean !== undefined && raw !== null && typeof raw === 'object'
        && 'accessToken' in (raw as Record<string, unknown>)) {
        await this.ctx.storage.put('context', clean)
      }
      // PR6 自愈：幂等续跑必须补排 alarm。旧实现直接返回，若 alarm 曾
      // 丢失（实例回收/平台异常），队列会永久停摆且无任何报错。
      // 补排时刻不早于已排定的 nextAlarmAt，避免缩短反风控间隔。
      const resumeAt = Math.max(now, existing.nextAlarmAt ?? 0)
      existing.nextAlarmAt = resumeAt
      existing.updatedAt = now
      await this.save(existing)
      await this.ctx.storage.setAlarm(resumeAt)
      return existing
    }

    const state: RunState = {
      uid,
      queue: steps,
      done: [],
      finished: false,
      lastError: '',
      startedAt: now,
      updatedAt: now,
      ...(steps.length > 0 ? { nextAlarmAt: now } : {}),
    }
    // ⚠️ 落盘前清洗：上下文绝不含令牌（旧调用方若仍传 accessToken 在此丢弃）。
    const clean = sanitizeRunContext(context)
    if (clean === undefined) throw new Error('任务运行上下文不合法（缺 uid/realm）')
    await this.ctx.storage.put('context', clean)
    await this.save(state)

    // 立即排一次 alarm；**真正的执行在 alarm handler 里**，不在本次调用里。
    // 这样「触发」与「执行」解耦，触发方（Worker / Cron）可以立刻返回。
    if (steps.length > 0) {
      await this.ctx.storage.setAlarm(now)
    }
    return state
  }

  /** 查询当前运行状态（供面板轮询）。 */
  async status(uid: string): Promise<RunState | undefined> {
    return await this.load(uid)
  }

  /** 取消当前运行（人工干预）。 */
  async cancel(uid: string): Promise<void> {
    const state = await this.load(uid)
    if (state === undefined) return
    state.queue = []
    state.finished = true
    state.lastError = 'cancelled'
    delete state.pendingIntent
    delete state.nextAlarmAt
    await this.save(state)
    await this.ctx.storage.deleteAlarm()
  }

  /**
   * 彻底清理该账号的任务状态（删账号时调用）。
   *
   * 删：待执行队列/进度、运行上下文、currentUid 指针与已排的 alarm。
   * ⚠️ DO 按 uid 命名（一账号一实例），故这里清的只会是该账号自己的状态；
   * realm 不参与命名，删哪个分片的账号都调同一个实例。
   * 残余竞态：若 alarm 恰在执行一步，purge 后那一步收尾仍可能回写进度 ——
   * 账号与凭据已删，后续步取不到凭据只会 401 结束，不会复活账号。
   */
  async purge(uid: string): Promise<void> {
    await this.ctx.storage.deleteAlarm()
    deleteProgress(this.ctx.storage.sql, uid)
    await this.ctx.storage.delete('context')
    const currentUid = await this.ctx.storage.get<string>('currentUid')
    if (currentUid === uid) await this.ctx.storage.delete('currentUid')
    this.run = undefined
    this.context = undefined
  }

  /**
   * alarm 处理器：**每次只执行一步**。
   *
   * ## 为什么严格只做一步
   *
   * Free 计划 CPU 预算是 10ms/次调用。一步 = 一个上游请求 + 一次状态写，
   * CPU 消耗约数毫秒，稳在预算内。若在这里循环多步，上游 I/O 的排队等待会累积，
   * 且失败重试逻辑会变得难以推理。
   *
   * ## 为什么用 setAlarm 而不是 setTimeout 续期
   *
   * `setAlarm` 是**持久化**的：即使 DO 被回收，alarm 仍会触发。
   * 这是本设计能「比 Go 侧更强地抗重启」的根本原因。
   */
  override async alarm(): Promise<void> {
    const state = await this.loadCurrent()
    if (state === undefined || state.finished || state.queue.length === 0) {
      // 无事可做：不排下一次 alarm，让对象进入 idle（Free 计划下不计 Duration）。
      return
    }

    const step = state.queue[0]
    if (step === undefined) return

    const now = Date.now()
    // PR6 write-ahead 恢复：上次 alarm 在副作用步执行中崩溃，意图记录
    // 还在。不可逆步（真实对话/抽奖等）无法确认是否已消耗，保守跳过
    // 并标记 uncertain，绝不重放；可逆/幂等步清意图后正常执行。
    if (state.pendingIntent !== undefined
      && state.pendingIntent.code === step.code
      && state.pendingIntent.action === step.action) {
      if (isIrreversibleAction(step.action)) {
        state.queue.shift()
        state.done.push({
          code: step.code,
          action: step.action,
          ok: false,
          uncertain: true,
          attempts: state.pendingIntent.attempt,
          detail: '执行中中断，副作用是否已发生无法确认；为避免重复消耗已保守跳过',
        })
        state.lastError = '副作用步中断后保守跳过（结果不确定）'
        delete state.pendingIntent
        state.lastStepEndedAt = now
        state.updatedAt = now
        state.finished = state.queue.length === 0
        if (!state.finished) {
          state.nextAlarmAt = nextAlarmAfterStep(now, step.delayMs, now)
        } else {
          delete state.nextAlarmAt
        }
        await this.save(state)
        if (!state.finished && state.nextAlarmAt !== undefined) {
          await this.ctx.storage.setAlarm(state.nextAlarmAt)
        }
        return
      }
      delete state.pendingIntent
    }
    const rawContext = await this.ctx.storage.get<unknown>('context')
    const context = sanitizeRunContext(rawContext)

    if (context === undefined) {
      // 上下文缺失是**状态损坏**，不能静默跳过 —— 那会让任务永远卡在队列头部。
      state.finished = true
      state.lastError = '运行上下文缺失（状态损坏）'
      await this.save(state)
      return
    }
    // ⚠️ 存量兼容：PR2 之前持久化的 context 带明文 accessToken。
    // 读到即清洗回写（旧令牌尽快从 storage 消失），任务本身不中断 ——
    // 本步改从账号池现取凭据，效果与旧令牌等价且更新。
    if (
      rawContext !== null && typeof rawContext === 'object'
      && 'accessToken' in (rawContext as Record<string, unknown>)
    ) {
      await this.ctx.storage.put('context', context)
    }

    // PR6 write-ahead：不可逆步执行前先落盘意图。崩溃后靠它识别
    // 「可能已执行」，而不是无条件重放真实对话/抽奖。
    if (isIrreversibleAction(step.action)) {
      state.pendingIntent = {
        code: step.code,
        action: step.action,
        startedAt: now,
        attempt: (step.attempts ?? 0) + 1,
      }
      state.updatedAt = now
      await this.save(state)
    }

    let result: ActionResult
    try {
      // ⚠️ **每步现取凭据**，上下文里不存令牌（明文 bearer 不落盘）。
      // 长任务跨多次 alarm，期间凭据可能已被 cron/网关续期 ——
      // 现取保证用的是当前令牌，而不是入队时那份可能已作废的。
      // 取不到（账号已删/无凭据）保持空串，让上游如实回 401 并记进该步
      // error，而不是编造令牌掩盖真实原因。
      const pool = this.env.ACCOUNT_POOL.get(this.env.ACCOUNT_POOL.idFromName(context.realm))
      const credential = (await pool.getCredential(context.uid)) as { accessToken?: unknown } | undefined
      const accessToken = typeof credential?.accessToken === 'string' ? credential.accessToken : ''

      const actionContext: ActionContext = {
        uid: context.uid,
        nickname: context.nickname,
        realm: context.realm,
        accessToken,
        now,
      }
      result = await executeAction(step, actionContext, this.env)
    } catch (error) {
      // ⚠️ 不吞异常：把原文写进 lastError，便于面板看到真实原因（AGENTS.md §7.2）。
      result = { ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
    }

    // PR6：间隔从本步**结束**时刻起算。旧实现用开始时刻，步执行越久
    // 实际间隔越短，反风控最小间隔得不到保证。
    const endedAt = Date.now()
    state.lastStepEndedAt = endedAt
    state.updatedAt = endedAt
    delete state.pendingIntent

    const attempts = (step.attempts ?? 0) + 1
    if (!result.ok && shouldRetryTaskStep(step, result.detail, attempts)) {
      // 可重试失败：留在队首，退避后重试（有界）。不可逆步若失败形态
      // 明确为瞬时错误才重试；未知失败不重放（见分类器）。
      step.attempts = attempts
      state.lastError = result.detail
      state.nextAlarmAt = nextAlarmAfterStep(endedAt, retryDelayMs(step, attempts), endedAt)
      await this.save(state)
      await this.ctx.storage.setAlarm(state.nextAlarmAt)
      return
    }

    // 该步完成（成功或确定性/重试耗尽失败）：出队并记录
    state.queue.shift()
    state.done.push({
      code: step.code,
      action: step.action,
      ok: result.ok,
      detail: result.detail,
      ...(attempts > 1 ? { attempts } : {}),
    })
    if (!result.ok) state.lastError = result.detail
    state.finished = state.queue.length === 0

    if (!state.finished) {
      state.nextAlarmAt = nextAlarmAfterStep(endedAt, step.delayMs, endedAt)
    } else {
      delete state.nextAlarmAt
    }
    await this.save(state)

    // 排下一步：用本步声明的 delayMs 表达反风控间隔（结束时刻起算）。
    // ⚠️ 等待期间 DO 应进入 idle；不要在这里 await 一个 sleep（会白烧 CPU 预算）。
    if (!state.finished && state.queue.length > 0 && state.nextAlarmAt !== undefined) {
      await this.ctx.storage.setAlarm(state.nextAlarmAt)
    }
  }

  /** 读当前运行状态（从 storage，权威）。 */
  private async loadCurrent(): Promise<RunState | undefined> {
    if (this.run !== undefined) return this.run
    const uid = await this.ctx.storage.get<string>('currentUid')
    if (uid === undefined) return undefined
    this.run = await this.load(uid)
    return this.run
  }

  private async load(uid: string): Promise<RunState | undefined> {
    const raw = readProgress(this.ctx.storage.sql, uid)
    if (raw === undefined) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      // PR6 毒丸隔离：损坏 JSON 不再让每次 load 抛错、队列永久停摆。
      // 隔离成已结束状态并记录原因，下一次 start 可直接覆盖重跑。
      const quarantined = quarantinedRunState(uid, Date.now(), '任务进度损坏，已隔离重置')
      await this.save(quarantined)
      return quarantined
    }
    const normalized = normalizeRunState(parsed, uid)
    if (normalized === undefined) {
      const quarantined = quarantinedRunState(uid, Date.now(), '任务进度形状损坏，已隔离重置')
      await this.save(quarantined)
      return quarantined
    }
    return normalized
  }

  private async save(state: RunState): Promise<void> {
    this.run = state
    writeProgress(this.ctx.storage.sql, state.uid, JSON.stringify(state), state.updatedAt)
    await this.ctx.storage.put('currentUid', state.uid)
  }
}

// 保持既有 import 路径可用（类型定义已移到 steps.ts，见那里的说明）。
export { GAP } from './steps.js'
export type { RunContext, RunState, TaskStep } from './steps.js'
