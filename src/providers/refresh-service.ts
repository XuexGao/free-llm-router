/**
 * 续期**统一入口**：所有调用点（cron / 网关两条 / 目录重试）都走这里。
 *
 * ## 为什么必须收口（PR2）
 *
 * 多家供应商的 refresh_token 是一次性轮换的。续期入口若各写各的，
 * 并发时同一把旧 RT 会被消费多次：赢家拿到新 RT，输家 `invalid_grant`
 * 并把健康账号标成「需重新登录」。收口后三层防护叠加：
 *
 * 1. **同 isolate 单飞闸门**（`refresh-gate.ts`，key = realm+provider+uid）：
 *    并发调用共享同一次续期；
 * 2. **锁内重读比对**：进闸门后先重读账号池里的当前凭据 —— 若 access/
 *    refresh token 已与调用方所持不同，说明别人已经续过了，直接用新凭据，
 *    **不再消费旧 RT**；
 * 3. **DO 租约跨 isolate 互斥**（`AccountPoolDO.tryAcquireRefreshLease`）：
 *    闸门只在单 isolate 有效，Workers 水平扩展时靠 DO SQLite 里的租约
 *    保证同一账号同时只有一个 isolate 在消费 RT。抢不到租约的等待并
 *    轮询重读凭据，持有者续完后直接用新凭据返回。
 *
 * ## 残余风险（如实说明）
 *
 * - 租约有 TTL（默认 90s，续期超时 30s）：持有者在续期中途被回收时，
 *   等待者要等租约过期才能接管；接管前会重读比对，若持有者其实已续完
 *   并落盘，等待者直接用新凭据，不会重复消费。
 * - 若持有者续期成功但**落盘前**被回收，新 RT 丢失、旧 RT 已作废 ——
 *   这是任何客户端续期都无法消除的窗口，只能靠重新登录恢复。
 * - 直接调用 `provider.refresh()`（绕过本入口）仍不受保护；
 *   生产调用点已全部收口，新增入口必须走这里。
 */

import { withRefreshGate } from './refresh-gate.js'
import type { ProviderCredential } from './types.js'

/** 账号池的最小面（DO stub 或测试替身都满足）。 */
export interface RefreshPool {
  getCredential(uid: string): Promise<unknown | undefined>
  putCredential(uid: string, credential: unknown, now: number, expectedCredential?: unknown): Promise<boolean | void>
  tryAcquireRefreshLease?(uid: string, owner: string, ttlMs: number, now: number): Promise<boolean>
  releaseRefreshLease?(uid: string, owner: string): Promise<void>
}

export interface RefreshAndPersistOptions {
  pool: RefreshPool
  realm: string
  providerId: string
  /** 调用方所持的凭据（可能已过期/已被别人刷新）。 */
  credential: ProviderCredential
  /** 真正的续期逻辑（通常是 `provider.refresh`）。入参是锁内重读后的最新凭据。 */
  refresh: (credential: ProviderCredential) => Promise<ProviderCredential>
  /** 租约 TTL（毫秒）。须大于续期超时。默认 90s。 */
  leaseTtlMs?: number
  /** 等待别人续期的最长毫秒数。默认 45s。 */
  waitMs?: number
  /** 等待轮询间隔（毫秒，测试可调小）。默认 200。 */
  pollMs?: number
  /** 睡眠实现（测试注入）。 */
  sleep?: (ms: number) => Promise<void>
  /** 当前时刻（测试注入）。 */
  now?: () => number
}

/** 当前凭据是否已被别人刷新过（与调用方所持的不是同一代）。 */
function alreadyRefreshed(
  current: ProviderCredential | undefined,
  held: ProviderCredential,
): current is ProviderCredential {
  if (current === undefined) return false
  if (typeof current.accessToken !== 'string' || typeof current.refreshToken !== 'string') return false
  // 任一令牌不同 ⇒ 凭据已换代。只比 RT 不够：不轮换 RT 的家续期后
  // RT 不变、accessToken 变；只比 access 也不够：个别家 access 不变而 RT 轮换。
  return current.accessToken !== held.accessToken || current.refreshToken !== held.refreshToken
}

/**
 * 续期并落盘（统一入口）。
 *
 * @returns 可直接使用的凭据：可能是本次新续的，也可能是别人刚续好的。
 */
export async function refreshAndPersist(options: RefreshAndPersistOptions): Promise<ProviderCredential> {
  const { pool, realm, providerId, credential, refresh } = options
  const leaseTtlMs = options.leaseTtlMs ?? 90_000
  const waitMs = options.waitMs ?? 45_000
  const pollMs = options.pollMs ?? 200
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const uid = credential.uid

  return withRefreshGate(realm, providerId, uid, async () => {
    const readCurrent = async (): Promise<ProviderCredential | undefined> => {
      try {
        return (await pool.getCredential(uid)) as ProviderCredential | undefined
      } catch {
        // 读不到当前凭据（解密失败等）时按调用方所持的走，不阻断续期本身。
        return undefined
      }
    }

    // ① 锁内重读：已被别人刷新 ⇒ 直接用新凭据，不消费旧 RT。
    const current = await readCurrent()
    if (alreadyRefreshed(current, credential)) return current

    // ② 跨 isolate 租约。池子不支持租约（旧替身）时退化为只有闸门+重读。
    const owner = crypto.randomUUID()
    let leased = false
    if (pool.tryAcquireRefreshLease !== undefined) {
      const deadline = now() + waitMs
      for (;;) {
        leased = await pool.tryAcquireRefreshLease(uid, owner, leaseTtlMs, now())
        if (leased) break
        // 抢不到 ⇒ 别的 isolate 正在续。等它续完后重读，多半直接命中新凭据。
        const waited = await readCurrent()
        if (alreadyRefreshed(waited, credential)) return waited
        if (now() >= deadline) {
          throw new Error(`账号 ${uid} 的续期正在进行中（跨 isolate 租约被占用），请稍后重试`)
        }
        await sleep(pollMs)
      }
    }

    try {
      // ③ 拿到租约后再重读一次：等待期间持有者可能刚续完并释放。
      const latest = await readCurrent()
      if (alreadyRefreshed(latest, credential)) return latest

      const base = latest ?? credential
      const fresh = await refresh(base)
      // PR6 CAS：以续期所依据的凭据为期望旧值落盘。若期间重登写入了
      // 更新凭据，拒绝用续期结果覆盖它，改用现存凭据返回。
      const written = await pool.putCredential(uid, fresh, now(), base)
      if (written === false) {
        const current = await readCurrent()
        if (current !== undefined) return current
        throw new Error(`账号 ${uid} 凭据已被更新者写入，续期结果未落盘`)
      }
      return fresh
    } finally {
      if (leased && pool.releaseRefreshLease !== undefined) {
        await pool.releaseRefreshLease(uid, owner).catch(() => {})
      }
    }
  })
}
