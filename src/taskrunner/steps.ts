/**
 * 任务步骤的**协议类型与节奏常量**。
 *
 * ## 为什么单独一个文件（而不是放在 TaskRunnerDO.ts 里）
 *
 * 这些是纯数据，被 `plans.ts` / `actions.ts` / `verify.ts` 共用。
 * 若定义在 `TaskRunnerDO.ts` 里，那三个模块 import 它就会把
 * `import { DurableObject } from 'cloudflare:workers'` **一起拽进来** ——
 * 而 `cloudflare:workers` 是 Workers 运行时内置模块，**Node 下无法解析**，
 * 导致单测（在 Node 里跑）直接崩在加载阶段。
 *
 * ⇒ 把纯数据与 DO 实现分开，依赖方向就干净了：
 * `步骤定义 → 计划/动作`，`DO → 动作`，而**动作不再依赖 DO**。
 */

/**
 * 单个任务步骤。
 *
 * `action` 是**字符串**而不是函数 —— DO 的 RPC 只传可结构化克隆的值，
 * 函数无法跨 isolate 传递（见 `TaskRunnerDO` 的文件头说明）。
 */
export interface TaskStep {
  /** 任务码（如 `chat_5` / `first_buddy`）。 */
  code: string
  /** 该步骤的动作标识 —— 字符串，由 `actions.ts` 解释。 */
  action: string
  /** 进入下一步前等待的毫秒数（从本步**结束**时刻起算）。 */
  delayMs: number
  /** 已失败并等待重试的次数（PR6；缺省 0，兼容存量队列）。 */
  attempts?: number
}

/** 单步完成摘要。`uncertain` 表示副作用可能已发生但无法确认，保守跳过。 */
export interface DoneStep {
  code: string
  action: string
  ok: boolean
  detail: string
  uncertain?: boolean
  attempts?: number
}

/** 副作用步的 write-ahead 意图：执行前落盘，完成后清除。 */
export interface PendingIntent {
  code: string
  action: string
  startedAt: number
  attempt: number
}

/** 一次任务运行的持久化状态。 */
export interface RunState {
  uid: string
  /** 待执行的步骤队列（先进先出）。 */
  queue: TaskStep[]
  /** 已完成步骤的摘要（用于回报与去重）。 */
  done: DoneStep[]
  /** 运行是否已结束。 */
  finished: boolean
  /** 最后一步的失败原因（空 = 无失败）。 */
  lastError: string
  startedAt: number
  updatedAt: number
  /** 上一步实际结束时刻；步间间隔从这里起算（PR6）。 */
  lastStepEndedAt?: number
  /** 已排定的下一次 alarm 时刻；幂等 start 补排时不早于它。 */
  nextAlarmAt?: number
  /** 正在执行的副作用步意图（write-ahead）。 */
  pendingIntent?: PendingIntent
  /** 损坏状态隔离/恢复说明（不含原始坏数据，避免把令牌等内容带进面板）。 */
  recoveryNote?: string
}

/**
 * 执行一步所需的账号上下文（由调用方在 `start` 时一并给出并持久化）。
 *
 * ⚠️ **绝不含 accessToken**：令牌是明文 bearer，落 DO storage 等于明文存盘
 *（PR2 收口）。每步执行时由 TaskRunnerDO 按 uid+realm 向账号池现取当前
 * 凭据 —— 顺带保证长任务中途续期后用的是新令牌，而不是入队时的旧令牌。
 */
export interface RunContext {
  /** 上游 uid。 */
  uid: string
  /** 昵称（事件里要用）。 */
  nickname: string
  /** 账号池分片（取凭据必须回同一分片）。 */
  realm: string
}

/**
 * 把任意形状的上下文收敛成 {@link RunContext}，**剥掉一切额外字段**。
 *
 * 用途有二：
 * 1. `start` 入口防御：旧调用方若仍传 `accessToken`，在这里丢弃，
 *    绝不让它进 storage；
 * 2. 兼容存量状态：PR2 之前持久化的 context 带明文 `accessToken`，
 *    alarm 读到时用本函数清洗并回写，进行中的任务不中断、旧令牌被清除。
 *
 * 必填字段缺失/类型不符返回 `undefined`（状态损坏，由调用方显式报错）。
 */
export function sanitizeRunContext(raw: unknown): RunContext | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const { uid, nickname, realm } = record
  if (typeof uid !== 'string' || uid === '') return undefined
  if (typeof realm !== 'string' || realm === '') return undefined
  return {
    uid,
    nickname: typeof nickname === 'string' ? nickname : '',
    realm,
  }
}

/**
 * 各步骤之间的默认安全间隔（Go 侧**实测**值，见 AGENTS.md §2.4）。
 *
 * ⚠️ **不要为了「跑快」调小它们。** 这些是反风控间隔，不是性能参数：
 * `mpChatEvent`（45s）是服务端**回滚进度**的下限；
 * `report`（1050ms）是连续上报的最小间隔。
 */
export const GAP = {
  /** `reportGap`：事件上报之间的间隔。 */
  report: 1050,
  /** `claimPollGap`：进度回读之间的间隔。 */
  claimPoll: 3000,
  /** `mpActionGap`：mp 任务动作间隔。 */
  mpAction: 2000,
  /** `mpChatEventGap`：mp 对话事件间隔（**必须**够长，否则服务端回滚进度）。 */
  mpChatEvent: 45_000,
} as const


/** 单步最多执行次数（含首次）。有界重试，避免毒丸步永久占队。 */
export const MAX_TASK_ATTEMPTS = 3

/**
 * 不可逆/会真实消耗的动作：崩溃后无法确认是否已执行时**宁可跳过**。
 * 真实对话会消耗积分，抽奖/兑换/旅行会消耗活动次数；重复执行的代价
 * 高于漏做一次。只读、签到、领奖（上游幂等）不在此列。
 */
export const IRREVERSIBLE_ACTIONS = new Set([
  'expert5', 'expertTeamUse3', 'skill1', 'expertLighthouse', 'blackCat',
  'lottery', 'travel', 'redeemStreak',
])

/** 该动作是否需要 write-ahead 意图记录。 */
export function isIrreversibleAction(action: string): boolean {
  return IRREVERSIBLE_ACTIONS.has(action)
}

const RETRYABLE_DETAIL = /(429|500|502|503|504|timeout|timed out|network|fetch failed|temporar|稍后重试|服务繁忙|系统繁忙|请求频繁|频率|未达标|进度未达标|门槛|尚未|not yet|rate limit|too many requests)/i
const DETERMINISTIC_DETAIL = /(未注册的动作|401|403|400|inactive|无领取资格|不具备|已结束|活动已结束|invalid|unauthorized|forbidden|凭据|上下文缺失|状态损坏)/i

/**
 * 失败是否值得重试。判据保守：确定性失败（鉴权/参数/无资格/未注册）
 * 不重试；网络、超时、429/5xx、计分未达标等瞬时形态有限重试。
 * 未知失败默认不重试，避免对不可逆步盲目重放。
 */
export function isRetryableTaskFailure(detail: string): boolean {
  if (DETERMINISTIC_DETAIL.test(detail) && !/(429|500|502|503|504)/.test(detail)) return false
  return RETRYABLE_DETAIL.test(detail)
}

/**
 * 该步失败后是否重试：有界 + 可重试分类 + 不可逆步额外收紧。
 * 不可逆步遇到模糊的 5xx/网络失败时，副作用可能已发生，绝不重放；
 * 只有明确「未达标/门槛未到」这类确定未消耗的失败才允许重试。
 */
export function shouldRetryTaskStep(step: TaskStep, detail: string, attempts: number): boolean {
  if (attempts >= MAX_TASK_ATTEMPTS) return false
  if (!isRetryableTaskFailure(detail)) return false
  if (isIrreversibleAction(step.action)) {
    return /(未达标|门槛|尚未|not yet)/i.test(detail)
  }
  return true
}

/** 第 `attempt` 次失败后的退避（attempt 从 1 起），并尊重步骤自身间隔。 */
export function retryDelayMs(step: TaskStep, attempt: number): number {
  const backoff = Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt - 1))
  return Math.max(Math.max(0, step.delayMs), backoff)
}

/** 下一次 alarm 时刻：从上一步**结束**时刻加间隔，且不早于当前时刻。 */
export function nextAlarmAfterStep(endedAt: number, delayMs: number, now: number): number {
  return Math.max(now, endedAt + Math.max(0, delayMs))
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function normalizeStep(raw: unknown): TaskStep | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.code !== 'string' || o.code === '') return undefined
  if (typeof o.action !== 'string' || o.action === '') return undefined
  const attempts = finiteNonNegative(o.attempts)
  return {
    code: o.code,
    action: o.action,
    delayMs: finiteNonNegative(o.delayMs),
    ...(attempts > 0 ? { attempts: Math.floor(attempts) } : {}),
  }
}

function normalizeDone(raw: unknown): DoneStep | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.code !== 'string' || typeof o.action !== 'string') return undefined
  const attempts = finiteNonNegative(o.attempts)
  return {
    code: o.code,
    action: o.action,
    ok: o.ok === true,
    detail: typeof o.detail === 'string' ? o.detail : '',
    ...(o.uncertain === true ? { uncertain: true } : {}),
    ...(attempts > 0 ? { attempts: Math.floor(attempts) } : {}),
  }
}

/**
 * 把持久化运行状态深归一化。坏条目逐条丢弃并留下恢复说明；整体形状
 * 不可用时返回 undefined，由 DO 隔离成已结束状态而不是抛错毒丸队列。
 */
export function normalizeRunState(raw: unknown, expectedUid?: string): RunState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const uid = typeof o.uid === 'string' && o.uid !== '' ? o.uid : expectedUid
  if (uid === undefined || uid === '') return undefined
  const rawQueue = Array.isArray(o.queue) ? o.queue : []
  const rawDone = Array.isArray(o.done) ? o.done : []
  const queue = rawQueue.map(normalizeStep).filter((x): x is TaskStep => x !== undefined)
  const done = rawDone.map(normalizeDone).filter((x): x is DoneStep => x !== undefined)
  const dropped = (rawQueue.length - queue.length) + (rawDone.length - done.length)
  let pendingIntent: PendingIntent | undefined
  if (o.pendingIntent !== null && typeof o.pendingIntent === 'object' && !Array.isArray(o.pendingIntent)) {
    const p = o.pendingIntent as Record<string, unknown>
    if (typeof p.code === 'string' && typeof p.action === 'string') {
      pendingIntent = {
        code: p.code,
        action: p.action,
        startedAt: finiteNonNegative(p.startedAt),
        attempt: Math.max(1, Math.floor(finiteNonNegative(p.attempt) || 1)),
      }
    }
  }
  const notes: string[] = []
  if (typeof o.recoveryNote === 'string' && o.recoveryNote !== '') notes.push(o.recoveryNote)
  if (dropped > 0) notes.push(`已隔离 ${dropped} 条损坏的任务记录`)
  if (!Array.isArray(o.queue) || !Array.isArray(o.done)) notes.push('任务队列形状损坏，已按可恢复部分重建')
  const lastStepEndedAt = finiteNonNegative(o.lastStepEndedAt)
  const nextAlarmAt = finiteNonNegative(o.nextAlarmAt)
  return {
    uid,
    queue,
    done,
    finished: o.finished === true || queue.length === 0,
    lastError: typeof o.lastError === 'string' ? o.lastError : '',
    startedAt: finiteNonNegative(o.startedAt),
    updatedAt: finiteNonNegative(o.updatedAt),
    ...(lastStepEndedAt > 0 ? { lastStepEndedAt } : {}),
    ...(nextAlarmAt > 0 ? { nextAlarmAt } : {}),
    ...(pendingIntent === undefined ? {} : { pendingIntent }),
    ...(notes.length === 0 ? {} : { recoveryNote: notes.join('；') }),
  }
}

/** 损坏进度隔离态：已结束、可被下一次 start 覆盖，原因可见但不回显坏数据。 */
export function quarantinedRunState(uid: string, now: number, reason: string): RunState {
  return {
    uid,
    queue: [],
    done: [],
    finished: true,
    lastError: reason,
    startedAt: now,
    updatedAt: now,
    recoveryNote: reason,
  }
}
