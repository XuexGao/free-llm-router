/**
 * 登录会话的存储形态（PR2 收口）：加密落库 + state 哈希索引 + 单次消费。
 *
 * ## 为什么不能明文存
 *
 * 会话载荷里有 `secret` / `credential` material / 授权码等能换取正式
 * 凭据的材料，明文落 DO SQLite 与凭据明文同级危险；而 state 本身是
 * 能力凭证，原文当主键等于把凭证写进数据库 —— 泄漏存储即可冒充回调。
 *
 * ## 形态
 *
 * - key = state 的 SHA-256 哈希（hex），state 原文不落库；
 * - payload 用凭据加密机制（AES-GCM，见 crypto.ts）加密；
 * - **存量兼容**：PR2 之前的明文会话（key=state 原文、payload 明文 JSON）
 *   读到时照常返回并就地升级为加密形态（保留原过期时刻），
 *   进行中的登录不失效；升级后旧明文行删除。
 *
 * 本模块是纯存储逻辑（不依赖 DO），AccountPoolDO 只做委托 ——
 * 这样单测能用真实 SQLite 直接验证「存储里无明文」等断言。
 */

import { decryptCredential, encryptCredential, requireCredentialKey } from './crypto.js'
import {
  deleteLoginSession,
  readLoginSessionRow,
  writeLoginSession,
  type SqlStorage,
} from './db.js'

/** state 的存储 key：SHA-256 哈希（state 原文是能力凭证，不落库）。 */
export async function hashLoginState(state: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(state))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 保存登录会话（加密 + 哈希索引）。
 * ⚠️ 未配置 CREDENTIAL_KEY 时抛错（fail-closed），不静默明文落盘。
 */
export async function saveLoginSessionEncrypted(
  sql: SqlStorage,
  credentialKey: string | undefined,
  state: string,
  payload: unknown,
  expiresAt: number,
): Promise<void> {
  const key = requireCredentialKey(credentialKey)
  const ciphertext = await encryptCredential(key, payload)
  writeLoginSession(sql, await hashLoginState(state), ciphertext, expiresAt)
  // 若该会话是存量明文行升级而来，清掉旧明文行（key=state 原文）。
  deleteLoginSession(sql, state)
}

/** 读登录会话（已过期视为不存在）。存量明文会话读后就地升级。 */
export async function getLoginSessionDecrypted(
  sql: SqlStorage,
  credentialKey: string | undefined,
  state: string,
  now: number,
): Promise<unknown | undefined> {
  const hashed = await hashLoginState(state)
  const row = readLoginSessionRow(sql, hashed, now)
  if (row !== undefined) {
    try {
      return await decryptCredential(requireCredentialKey(credentialKey), row.payload)
    } catch {
      // 解不开（换了密钥/数据损坏）⇒ 会话不可用，删掉让用户重新发起，
      // 而不是每次轮询都抛同一个错把面板打成 500。
      deleteLoginSession(sql, hashed)
      return undefined
    }
  }
  // 存量明文会话：key 是 state 原文、payload 是明文 JSON。
  const legacy = readLoginSessionRow(sql, state, now)
  if (legacy === undefined) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(legacy.payload)
  } catch {
    deleteLoginSession(sql, state)
    return undefined
  }
  // 就地升级为加密形态（保留原过期时刻，不借升级续满窗口）。
  // 升级失败（如未配密钥）不阻断本次登录：旧行保留，下次读再试。
  try {
    await saveLoginSessionEncrypted(sql, credentialKey, state, payload, legacy.expiresAt)
  } catch {
    // 如实保留旧形态；新写路径的 fail-closed 已生效。
  }
  return payload
}

/**
 * 原子消费登录会话：读出并**立即删除**，第二次消费必得 undefined。
 *
 * 用于终态落盘点（会话里已有 credential material 时）：并发双轮询
 * 只有一个能拿到材料，防重放/重复落盘。删除发生在解密之前且与读取
 * 同步相邻（中间无 await），DO 单线程下构成原子 claim。
 * 调用方若落盘失败需自行把载荷 save 回去以便重试。
 */
export async function consumeLoginSessionDecrypted(
  sql: SqlStorage,
  credentialKey: string | undefined,
  state: string,
  now: number,
): Promise<unknown | undefined> {
  const hashed = await hashLoginState(state)
  const row = readLoginSessionRow(sql, hashed, now)
  if (row !== undefined) {
    deleteLoginSession(sql, hashed)
    deleteLoginSession(sql, state)
    try {
      return await decryptCredential(requireCredentialKey(credentialKey), row.payload)
    } catch {
      return undefined
    }
  }
  const legacy = readLoginSessionRow(sql, state, now)
  if (legacy === undefined) return undefined
  deleteLoginSession(sql, state)
  try {
    return JSON.parse(legacy.payload) as unknown
  } catch {
    return undefined
  }
}

/** 删除登录会话（新旧两种 key 都删）。 */
export async function removeLoginSessionBoth(
  sql: SqlStorage,
  state: string,
): Promise<void> {
  deleteLoginSession(sql, await hashLoginState(state))
  deleteLoginSession(sql, state)
}
