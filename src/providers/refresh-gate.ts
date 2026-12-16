/**
 * 续期**单飞闸门**（跨供应商共用）。
 *
 * ## 为什么必须是共享模块（真实缺陷，2026-12-13）
 *
 * 多家供应商的 `refresh_token` 是**一次性轮换**的：每次续期成功会下发新 RT，
 * 旧 RT **立即作废**。本项目的 `types.ts` 已列明 Raccoon / CodeArts / Trae
 * 都轮换，Gemini 也会「偶尔轮换」。
 *
 * 而续期入口有 **5 条**，彼此完全独立：
 *
 * 1. cron 每小时的主动续期（`refreshExpiringCredentials`）；
 * 2. 网关 `catch` 分支（provider 抛 401 时）；
 * 3. 网关 `!upstream.ok` 分支；
 * 4. 模型目录路径的 `withRefreshRetry`；
 * 5. 管理 API 的登录/刷新路径。
 *
 * ⇒ 同一个账号被并发续期时：第 1 个成功并作废旧 RT，第 2..N 个必然
 * `invalid_grant`，而**输家会把账号标成「需重新登录」** —— 一个健康账号
 * 就这样被并发打死了。
 *
 * 参考实现 `service.ts:142-154` 记录了同型事故：
 * > CodeArts 有三条各自独立的续期入口会并发消费**同一份** refresh_token…
 * > 华为 STS 在签发新凭据时**旧的那一份 refresh_token 即失效**，于是并发下
 * > 必然出现「1 个成功、其余全部 `invalid_grant`」。
 *
 * 以及 `refresh-scheduler.ts:192-195`：
 * > 一轮还没跑完就叠上另一轮，同一批账号会被并发续期两次…
 * > 宁可晚一轮，也不并发。
 *
 * ## 本实现的边界（必须如实说明）
 *
 * 闸门是**模块级 Map**，只在**单个 isolate 内**生效。Workers 会水平扩展，
 * 跨 isolate 无法共享锁 —— 那时两边各自持有凭据副本，靠 `putCredential`
 * 的「最后写入者胜」收敛。
 *
 * ⚠️ 闸门本身**不是完整解法**：跨 isolate 靠 `refresh-service.ts` 的
 * DO 租约 + 锁内重读比对补齐。生产调用点应走
 * `refreshAndPersist` 统一入口，不要直接用本闸门裸调 `provider.refresh`。
 */

/** 闸门 key：`${realm}\u0000${providerId}\u0000${uid}`（三维口径，全仓统一）。 */
export type RefreshGateKey = string

/**
 * 造一个闸门 key（统一分隔符，避免 `a:b` 与 `a` + `b` 撞键）。
 *
 * ⚠️ realm 必须入 key：同一 uid 可能同时存在于 cn/global 两个分片
 * （如国际版与国内版同名账号），只用 provider+uid 会让两个分片的
 * 续期互相阻塞、甚至共享到对方的结果。
 */
export function refreshGateKey(realm: string, providerId: string, uid: string): RefreshGateKey {
  return `${realm}\u0000${providerId}\u0000${uid}`
}

/** 一次在飞的续期。 */
interface InFlight<T> {
  promise: Promise<T>
  startedAt: number
}

/**
 * 单飞闸门。
 *
 * 用法：
 * ```ts
 * const gate = createRefreshGate<ProviderCredential>()
 * const fresh = await gate.run(key, () => provider.refresh(cred, signal))
 * ```
 */
export function createRefreshGate<T>(): {
  run: (key: RefreshGateKey, task: () => Promise<T>) => Promise<T>
  /** 当前在飞数量（诊断用）。 */
  size: () => number
} {
  const inFlight = new Map<RefreshGateKey, InFlight<T>>()

  return {
    run(key: RefreshGateKey, task: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key)
      /*
       * ⚠️ 已有在飞的续期 ⇒ **直接等它**，绝不再发一次。
       * 这不是「优化」，是正确性：并发轮换同一把一次性 RT 必然让后来者失败。
       */
      if (existing !== undefined) return existing.promise

      const startedAt = Date.now()
      const entry: InFlight<T> = { startedAt, promise: Promise.resolve() as unknown as Promise<T> }
      /*
       * ⚠️ 先放进去再调用 `task()`：`task()` 若同步抛错，我们仍要保证
       * finally 里能正确清理，且并发调用方能拿到同一个 Promise。
       */
      entry.promise = (async () => task())().finally(() => {
        // ⚠️ 只清自己那份：并发场景下 Map 里可能已被后来者替换
        if (inFlight.get(key) === entry) inFlight.delete(key)
      })
      inFlight.set(key, entry)
      return entry.promise
    },

    size(): number {
      return inFlight.size
    },
  }
}

/**
 * 进程级共享闸门（所有供应商共用）。
 *
 * ⚠️ 用 `unknown` 而不是泛型：不同供应商的 `refresh` 返回形状相同
 * （都是 `ProviderCredential`），但引入泛型会让调用点被迫指定类型参数，
 * 徒增噪音。
 */
const sharedGate = createRefreshGate<unknown>()

/**
 * 在共享闸门里执行一次续期。
 *
 * @param realm 账号池分片（与 providerId、uid 一起构成 key）
 * @param providerId 供应商 id
 * @param uid 账号 uid
 * @param task 真正的续期逻辑
 */
export function withRefreshGate<T>(
  realm: string,
  providerId: string,
  uid: string,
  task: () => Promise<T>,
): Promise<T> {
  return sharedGate.run(refreshGateKey(realm, providerId, uid), task) as Promise<T>
}

/** 共享闸门当前在飞数量（诊断/测试用）。 */
export function refreshGateSize(): number {
  return sharedGate.size()
}
