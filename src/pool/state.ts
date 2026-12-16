/**
 * 账号状态模型：四维**正交**的惩罚状态机。
 *
 * ## 为什么是「四维正交」而不是一个统一的「不可用」标志
 *
 * 移植自 Go 侧 `internal/pool/entry.go` + `transition.go` 的实测设计。四个维度
 * 由**不同的现实原因**驱动，混在一起会导致误伤：
 *
 * | 维度 | 触发原因 | 语义 | 恢复条件 |
 * |---|---|---|---|
 * | `until` / `coolKind` | 402 余额耗尽、429 限流、403 WAF | 「近期被限流/没钱」 | 到期，或余额恢复（仅 CoolHard） |
 * | `modelCooldowns` | 429 `code=6004`、`11102` | 「仅对**某几个模型**不可用」 | 各模型自己的重置墙钟 |
 * | `breakerUntil` | 连续 5xx/网络失败 | 「这个号反复失败，先别打」 | 指数退避到期 |
 * | `degradeUntil` | 连续业务失败 | 「降权，别当首选」 | 固定时长到期 |
 *
 * **关键正交性**（Go 侧 `transition.go:9-26` 明确记录）：
 * - `disableLocked`（禁用）只清**冷却域**，**不动熔断** —— 禁用是授权/session
 *   终态，不应覆盖熔断观测；
 * - `NoteSuccess` 清熔断与降权，**不碰 `modelCooldowns`** —— 一次成功不能证明
 *   某个模型已解除限流。
 *
 * `healthy()` 是**并列或门**（任一未到期即不可选），天然「取最远者」，不需要
 * 显式比较长短。
 */

/** 冷却种类。`hard` 是余额耗尽（到次日 04:00），`soft` 是可恢复的限流。 */
export type CoolKind = '' | 'soft' | 'hard'

/**
 * 单个 (账号, 模型) 的独立冷却记录。
 *
 * 承载**两种语义**（Go 侧 `entry.go:141-160`）：
 * - **6004 限流**：`until` 对齐上游重置墙钟（`resetAt` 保留原始值供展示）；
 * - **11102 该后端无此模型**：指数退避（6h 起，封顶 24h）。
 */
export interface ModelCooldown {
  /** 冷却截止（epoch ms）。 */
  until: number
  /** 上游给出的原始重置时刻（epoch ms）；0 表示无。 */
  resetAt: number
  /** 原因标签，用于区分 6004 与 11102（清理由此判定，不可混淆）。 */
  reason: string
  /**
   * 已连续命中次数，驱动 11102 的指数退避。
   * ⚠️ 刻意**不落盘**（Go 侧同口径）：重启后从基数重新学习，避免陈旧计数永久放大。
   */
  hits: number
  /**
   * 仅审计用途，**不参与**可用性判定。
   * ⚠️ `healthyForModel` / `modelExempt` 必须忽略它，否则审计条目会误伤选号。
   */
  auditOnly: boolean
}

/** 实测扣费账本条目（用于判断某模型是否免费，决定积分保底是否拦截）。 */
export interface ModelCost {
  /** 每 1k token 的实测单价。 */
  per1k: number
  /** 最近一次观测时间（epoch ms）。 */
  lastSeen: number
}

/** 令牌用量统计（纯观测，不影响调度）。 */
export interface TokenUsage {
  input: number
  output: number
}

/**
 * 账号的完整持久化状态。
 *
 * ⚠️ 与 Go 侧 `stateAccount` 的差异：Go 用 `*time.Time` + `omitempty` 实现
 * 「过期不落盘」。这里用 `number`（epoch ms）+ `0` 表示「无」——
 * `0` 在 JS 里是 falsy 但**语义明确**，且 JSON 里可省略。
 * 判据统一走 {@link isActive}，不靠 truthiness。
 */
export interface AccountState {
  /** 上游 uid（账号主键）。 */
  uid: string
  /**
   * 供应商 id（`workbuddy` / `cline` / …）。
   *
   * ⚠️ 加这一维是**必须**的，不是锦上添花：不同供应商的 uid 空间互相独立，
   * 且同一份凭据在不同供应商下语义完全不同（端点、鉴权、错误分类都不同）。
   * 没有它就无法回答「这个号该用哪套协议」。
   *
   * 缺省值 `workbuddy` 是为了兼容升级前已存的账号（它们只可能是 WorkBuddy）。
   */
  provider: string
  /** 昵称（仅展示）。 */
  nickname: string
  /** 域：`cn` / `global`。 */
  realm: string
  /** 是否被禁用（终态，需人工或余额恢复解冻）。 */
  disabled: boolean
  /**
   * 禁用来源（PR6）：`auto` = 系统自动禁用（session 死亡阈值等），
   * 重登成功可清除；`manual` = 人工禁用，重登不得擅自清除。
   * 存量记录无此字段时按原因推断（见 normalize）。
   */
  disabledOrigin: '' | 'auto' | 'manual'
  /** 禁用原因。 */
  reason: string

  // ── 冷却域 ──
  /** 账号级冷却截止（epoch ms，0 = 无）。 */
  until: number
  /** 冷却种类。 */
  coolKind: CoolKind
  /** 连续软冷却次数，驱动指数退避。`NoteSuccess` 清零。 */
  softStreak: number
  /** 模型级冷却表。 */
  modelCooldowns: Record<string, ModelCooldown>

  // ── 熔断域 ──
  /** 熔断截止（epoch ms，0 = 无）。 */
  breakerUntil: number
  /** 已熔断次数（指数退避的指数）。 */
  retryCount: number
  /** 连续失败计数（喂熔断器）。**唯一**权威连续失败计数。 */
  fails: number

  // ── 降权域 ──
  /** 降权截止（epoch ms，0 = 无）。 */
  degradeUntil: number
  /** 连败降权进度。 */
  consecutiveFails: number

  // ── session 死亡计数 ──
  /** 连续 12153 计数。达阈值（3）才禁用 —— 单次多为网络抖动。 */
  sessionDeadFails: number

  // ── 观测与账本 ──
  successCount: number
  errTotal: number
  lastSuccess: number
  lastErr: number
  /** 最近一次签到成功的 UTC+8 日期（`YYYY-MM-DD`）。 */
  lastCheckinDay: string
  tokenUsage: TokenUsage
  modelCosts: Record<string, ModelCost>

  // ── 积分快照 ──
  credits: number
  /** 快过期积分子集（`credits` 的子集）。 */
  creditsExpiring: number
  /** 最早到期时刻（epoch ms）。 */
  creditsEarliestExpiry: number
}

/** 连续 12153 达此值才禁用（Go 侧 `entry.go:516`）。 */
export const SESSION_DEAD_THRESHOLD = 3

/** 创建一个空白账号状态（所有计数字段显式归零，不依赖 undefined）。 */
export function createAccountState(input: {
  uid: string
  nickname: string
  realm: string
  /** 供应商 id。缺省 `workbuddy`（兼容升级前只可能是它）。 */
  provider?: string
}): AccountState {
  return {
    uid: input.uid,
    provider: input.provider ?? 'workbuddy',
    nickname: input.nickname,
    realm: input.realm,
    disabled: false,
    disabledOrigin: '',
    reason: '',
    until: 0,
    coolKind: '',
    softStreak: 0,
    modelCooldowns: {},
    breakerUntil: 0,
    retryCount: 0,
    fails: 0,
    degradeUntil: 0,
    consecutiveFails: 0,
    sessionDeadFails: 0,
    successCount: 0,
    errTotal: 0,
    lastSuccess: 0,
    lastErr: 0,
    lastCheckinDay: '',
    tokenUsage: { input: 0, output: 0 },
    modelCosts: {},
    credits: 0,
    creditsExpiring: 0,
    creditsEarliestExpiry: 0,
  }
}

/**
 * 把已存的 JSON 归一成完整 `AccountState`。
 *
 * ## 为什么需要它（而不是直接 `as AccountState`）
 *
 * 账号状态是**跨版本持久化**的：升级前存的记录里没有后来新增的字段。
 * 直接断言类型会让那些字段变成 `undefined` —— 而 `undefined` 在布尔语境里
 * 是 falsy、在算术里是 `NaN`，会在**很远的地方**引发难以定位的故障。
 *
 * 故每次从存储读出都过一遍这里，显式补默认值。
 * 这与本项目「不静默接受坏数据」的纪律一致：宁可在这里补，也不要在业务逻辑里猜。
 */
export function normalizeAccountState(raw: unknown): AccountState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const uid = typeof o.uid === 'string' ? o.uid : ''
  if (uid === '') return undefined

  const rawProvider = typeof o.provider === 'string' ? o.provider.trim().toLowerCase() : ''
  const provider = /^[a-z][a-z0-9_-]*$/.test(rawProvider) ? rawProvider : 'workbuddy'
  const realm = o.realm === 'global' ? 'global' : 'cn'
  const base = createAccountState({
    uid,
    nickname: typeof o.nickname === 'string' ? o.nickname : '',
    realm,
    // ⚠️ 升级前存的账号只可能是 WorkBuddy，故缺省值就是它
    provider,
  })

  // PR6 深校验：所有数值钳制为有限非负，计数取整，嵌套对象逐项归一化。
  // 旧实现浅校验会让嵌套 null/NaN/负数活到选号与面板计算里。
  const num = (k: string, d: number): number => {
    const v = o[k]
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d
  }
  const count = (k: string, d: number): number => Math.floor(num(k, d))
  const str = (k: string, d: string): string => (typeof o[k] === 'string' ? (o[k] as string) : d)
  const bool = (k: string, d: boolean): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : d)
  const record = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  const nestedNum = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0

  const modelCooldowns: Record<string, ModelCooldown> = {}
  for (const [model, rawInfo] of Object.entries(record(o.modelCooldowns))) {
    if (model === '') continue
    const info = record(rawInfo)
    const until = nestedNum(info.until)
    const resetAt = nestedNum(info.resetAt)
    // 无截止时刻且无重置时刻的条目没有语义，丢弃而不是留毒丸。
    if (until === 0 && resetAt === 0) continue
    modelCooldowns[model] = {
      until,
      resetAt,
      reason: typeof info.reason === 'string' ? info.reason : '',
      hits: Math.floor(nestedNum(info.hits)),
      auditOnly: info.auditOnly === true,
    }
  }
  const tokenUsageRaw = record(o.tokenUsage)
  const modelCosts: Record<string, ModelCost> = {}
  for (const [model, rawCost] of Object.entries(record(o.modelCosts))) {
    if (model === '') continue
    const cost = record(rawCost)
    const per1k = nestedNum(cost.per1k)
    const lastSeen = nestedNum(cost.lastSeen)
    if (per1k === 0 && lastSeen === 0) continue
    modelCosts[model] = { per1k, lastSeen }
  }
  const disabled = bool('disabled', base.disabled)
  const reason = str('reason', base.reason)
  // 存量推断：session 死亡自动禁用有固定原因前缀；其余已禁用记录保守
  // 视为人工禁用，避免重登擅自解开人工决定。
  const disabledOrigin: AccountState['disabledOrigin'] = !disabled
    ? ''
    : o.disabledOrigin === 'auto' || o.disabledOrigin === 'manual'
      ? o.disabledOrigin
      : /^(session_dead|session dead)/.test(reason) || reason.includes('11140') ? 'auto' : 'manual'
  const coolKindRaw = str('coolKind', base.coolKind)
  const coolKind: CoolKind = coolKindRaw === 'soft' || coolKindRaw === 'hard' ? coolKindRaw : ''
  const lastCheckinDayRaw = str('lastCheckinDay', base.lastCheckinDay)

  return {
    ...base,
    disabled,
    disabledOrigin,
    reason,
    until: num('until', base.until),
    coolKind,
    softStreak: count('softStreak', base.softStreak),
    modelCooldowns,
    breakerUntil: num('breakerUntil', base.breakerUntil),
    retryCount: count('retryCount', base.retryCount),
    fails: count('fails', base.fails),
    degradeUntil: num('degradeUntil', base.degradeUntil),
    consecutiveFails: count('consecutiveFails', base.consecutiveFails),
    sessionDeadFails: count('sessionDeadFails', base.sessionDeadFails),
    successCount: count('successCount', base.successCount),
    errTotal: count('errTotal', base.errTotal),
    lastSuccess: num('lastSuccess', base.lastSuccess),
    lastErr: num('lastErr', base.lastErr),
    lastCheckinDay: /^\d{4}-\d{2}-\d{2}$/.test(lastCheckinDayRaw) ? lastCheckinDayRaw : '',
    tokenUsage: {
      input: Math.floor(nestedNum(tokenUsageRaw.input)),
      output: Math.floor(nestedNum(tokenUsageRaw.output)),
    },
    modelCosts,
    credits: num('credits', base.credits),
    creditsExpiring: Math.min(num('credits', base.credits), num('creditsExpiring', base.creditsExpiring)),
    creditsEarliestExpiry: num('creditsEarliestExpiry', base.creditsEarliestExpiry),
  }
}

/** 该时刻是否仍在未来（`0` = 无，恒为 false）。 */
export function isActive(deadline: number, now: number): boolean {
  return deadline > 0 && now < deadline
}

/**
 * 账号当前是否可选。
 *
 * ⚠️ 这是**并列或门**，不是加权叠加：任一维度未到期即不可选。
 * 因此天然「取最远者」，无需显式比较三个截止时间的长短。
 */
export function healthy(state: AccountState, now: number): boolean {
  if (state.disabled) return false
  if (isActive(state.until, now)) return false
  if (isActive(state.breakerUntil, now)) return false
  if (isActive(state.degradeUntil, now)) return false
  return true
}

/**
 * 该账号对指定模型是否可用。
 *
 * 只有**该模型的**冷却未过期才拦截；其他模型的冷却不影响本模型 ——
 * 这正是「6004 不该罚整个账号」的实现。
 */
export function healthyForModel(state: AccountState, now: number, model: string): boolean {
  if (!healthy(state, now)) return false
  if (model === '') return true
  const mc = state.modelCooldowns[model]
  if (mc === undefined) return true
  // ⚠️ 审计条目不参与判定，否则会误伤选号。
  if (mc.auditOnly) return true
  return !isActive(mc.until, now)
}

/**
 * 是否处于「6004 模型级软冷却」形态：账号本身健康，但存在某模型的独立冷却。
 *
 * 此形态下账号**仅对限流中的模型不可用**，其他模型仍可选。
 * 供 `/healthz` 探活与选号共用，保证两者口径一致（Go 侧 issue #31 的教训）。
 */
export function modelExempt(state: AccountState, now: number): boolean {
  if (state.disabled) return false
  if (isActive(state.until, now)) return false
  if (isActive(state.degradeUntil, now)) return false
  if (isActive(state.breakerUntil, now)) return false
  for (const mc of Object.values(state.modelCooldowns)) {
    if (!mc.auditOnly && mc.until > 0) return true
  }
  return false
}

/**
 * 清理已过期的模型冷却与陈旧成本账本（惰性剪枝）。
 *
 * ⚠️ 必须**在每次读取前**调用，否则过期条目会一直留在表里，
 * 让 `modelExempt` 误报「有模型在冷却」。
 */
export function pruneExpired(state: AccountState, now: number, costTtlMs: number): boolean {
  let changed = false

  for (const [model, mc] of Object.entries(state.modelCooldowns)) {
    if (mc.until > 0 && now >= mc.until) {
      delete state.modelCooldowns[model]
      changed = true
    }
  }

  for (const [model, cost] of Object.entries(state.modelCosts)) {
    if (cost.lastSeen <= 0 || now - cost.lastSeen > costTtlMs) {
      delete state.modelCosts[model]
      changed = true
    }
  }

  return changed
}

/** resetAt 上限：上游给出的重置时刻最多采信 30 天，防止坏值把账号冻到天荒地老。 */
export const MAX_RESET_AHEAD_MS = 30 * 24 * 60 * 60 * 1000

/** 钳制上游 resetAt：非有限/已过期返回 0，远期值钳到 now+30 天。 */
export function clampResetAt(resetAt: number | undefined, now: number): number {
  if (resetAt === undefined || !Number.isFinite(resetAt) || resetAt <= now) return 0
  return Math.min(resetAt, now + MAX_RESET_AHEAD_MS)
}

/**
 * hard 冷却是否已到期自动解冻（PR6 显式判据）。
 * healthy() 本就按 until 判定；面板/选号共用此函数避免口径漂移。
 */
export function hardCooldownExpired(state: AccountState, now: number): boolean {
  return state.coolKind === 'hard' && !isActive(state.until, now)
}

/**
 * 现有昵称是否**值得**被新值替换。
 *
 * ## 线上实况（2026-11-27）：uuid 当名字
 *
 * qoder / qodercn / raccoon 的账号卡片显示的是
 * `qoder:019fabe2-ab88-7163-ba53-ca4381d67b38`、`Raccoon pu-01a1365c-…`
 * 这样一串 uuid，而**凭据里明明有真实昵称**。
 *
 * 根因在 `createAccount`：它对已存在的账号**直接 return**，昵称永不更新
 * ⇒ 重复导入修不好名字，且**不报错**（用户只觉得「导入了但名字没变」）。
 *
 * ## 取舍：只在「现有的没有信息量」时才换
 *
 * 这是为了同时避免两种相反的错误：
 * ① 永不更新 ⇒ 修不好「uuid 当名字」；
 * ② 无条件更新 ⇒ 用户在面板上手工改过的昵称被下一次导入冲掉。
 *
 * 「没有信息量」的判据（任一命中即可换）：空串、等于 uid（或去掉供应商
 * 前缀后的裸 uid —— 那正是 `nickname ?? uid` 兜底的产物）、纯 hex/uuid 形状、
 * 或 `Raccoon pu-…` 这类「名字 + uuid」拼接。
 *
 * ⚠️ 新值本身也必须「有信息量」，否则会把好不容易拿到的名字覆盖成 uid。
 */
export function nicknameWorthUpdating(current: string, next: string, uid: string): boolean {
  const trimmedNext = next.trim()
  // 新值没信息量 / 与现值相同 ⇒ 不写
  if (trimmedNext === '' || trimmedNext === current) return false

  const trimmedCurrent = current.trim()
  const bareUid = uid.includes(':') ? uid.slice(uid.indexOf(':') + 1) : uid
  // 新值也不能是 uid 本身（那等于「把名字换成编号」）
  if (trimmedNext === uid || trimmedNext === bareUid) return false

  return trimmedCurrent === ''
    || trimmedCurrent === uid
    || trimmedCurrent === bareUid
    || /^[0-9a-f]{32,}$/i.test(trimmedCurrent)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedCurrent)
    // `Raccoon pu-01a1365c-9780-…` / `qoder:pu-…` 这类「名字 + uuid」拼接
    || /^(Raccoon|qoder|qodercn|gemini)\s*[: ]?\s*(pu-)?[0-9a-f]{8}-[0-9a-f]{4}/i.test(trimmedCurrent)
    /*
     * 🔴 `<供应商>-<十六进制>` 也属于「没有信息量」（真实缺陷，2026-12-12）。
     *
     * 实测线上是 `raccoon-47470655` / `raccoon-129f45a5` —— 供应商名 + 8 位十六进制，
     * 显然是兜底产物（由 `Raccoon ${uid}` 之类拼出来的），但**不匹配上面任何一条**：
     * 它既不是纯 uuid（6 位以下），也没有 `pu-` 前缀。
     *
     * 结果就是回填时被判成「现有名字更有信息量」而跳过，
     * 用户看到的是「修了但名字没变」。
     *
     * ⚠️ 限定为**已知供应商名 + 十六进制**，避免误伤真人取名（如 `alice-2`）。
     */
    || /^(raccoon|qoder|qodercn|gemini|minimax)[-_][0-9a-f]{6,}$/i.test(trimmedCurrent)
    /*
     * 🔴 **占位名**（真实缺陷，2026-12-13）。
     *
     * 用户反馈「用户名不行」。实测线上 qoder 的两个账号昵称是 `空` 与 `g`：
     * - `空` = 空值的 JSON 序列化残留（`{}`/null 被字符串化）
     * - `g` = 单个字符，无信息量
     *
     * 两者都**不匹配上面任何一条**（既不是空串，也不是 uuid，也不是
     * `供应商-hex`）⇒ 被判成「现名更有信息量」而**永远跳过回填**，
     * 用户点多少次「回填」都不会变。
     *
     * 这正是 §9 记过的同型缺陷（`raccoon-47470655` 那次只修了那一种形状）。
     *
     * ⚠️ 判据刻意保守，只认**明确无信息量**的形态：
     * - `空` / `null` / `undefined` / `nil` / `-`（占位符）
     * - 长度 ≤ 2 的纯字母数字（`g`、`a`、`12`）—— 真人昵称几乎不会这么短
     * ⚠️ **不**用「长度 ≤ 3」：三个字符的昵称（如 `abc`）可能是真的。
     */
    || /^(空|null|undefined|nil|none|n\/a|-|--)$/i.test(trimmedCurrent)
    || /^[A-Za-z0-9]{1,2}$/.test(trimmedCurrent)
}
