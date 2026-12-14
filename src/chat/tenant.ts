/**
 * 租户分区：把**子 API Key** 映射成一个不可反推的分区名。
 *
 * ## 这是整个 `/chat` 的隔离基石，必须逐条读
 *
 * ### 1. 为什么不能直接用子密钥当 DO 名称
 *
 * DO 名称会出现在：`wrangler tail` 的输出、Cloudflare 控制台的实例列表、
 * 以及我们自己任何一处 `console.log`。**密钥绝不能出现在这些地方**
 *（要求 §3：「不得使用原始 API Key 作为 DO 名称、数据库主键或普通日志字段」）。
 *
 * ### 2. 为什么不能直接用 `SHA-256(key)` 当分区名
 *
 * 子密钥是 238 bit 随机串，SHA-256 反推不了 —— 单看这一点是够的。
 * 但本服务**已经在 `store/apikeys.ts` 里用裸 SHA-256 当查找键**，
 * 于是「知道某把密钥的 SHA-256」与「能进入它的聊天分区」变成了同一件事：
 * 一旦任何一处泄漏了那个哈希（例如面板上的记录、日志、备份），
 * 聊天记录就跟着一起暴露。
 *
 * ⇒ 用 **HMAC-SHA256(服务端密钥, 子密钥哈希)**：
 * 没有服务端密钥（`CREDENTIAL_KEY`）就算不出分区名，
 * 故「泄漏哈希」不再等于「泄漏聊天记录」。这是标准的密钥派生用法。
 *
 * ### 3. 为什么输入用「哈希」而不是「明文密钥」
 *
 * 因为调用方（路由层）在鉴权时**已经算过哈希**（`hashApiKey`），
 * 复用它省一次 SHA-256 —— 在 10ms CPU 预算下这是实打实的开销。
 * 且这样**明文密钥根本不进入本模块**，减少它被误打印的机会。
 *
 * ### 4. 结果为什么还要再哈希一次
 *
 * HMAC 的输出是 32 字节，base64url 后 43 字符 —— 直接当 DO 名可用，
 * 但再取一次 SHA-256 能保证输出**定长且只含 `[0-9a-f]`**，
 * 与 Cloudflare 对 DO 名称长度的要求（≤ 64 字节）留足余量。
 */

/**
 * 派生分区名。
 *
 * @param secret 服务端密钥（`CREDENTIAL_KEY`；未配置时调用方应拒绝整个 `/chat`）
 * @param keyHash 子密钥的 SHA-256（base64url，来自 `hashApiKey`）
 * @returns 形如 `k1-<48 hex>` 的分区名（**不可反推**）
 */
export async function chatPartitionName(secret: string, keyHash: string): Promise<string> {
  const encoder = new TextEncoder()
  // ⚠️ `importKey` 的用法是 HMAC 的标准做法：把密钥 material 导进去，
  // 由 WebCrypto 内部按块长补齐。不要自己 pad（容易与平台实现不一致）。
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  // ⚠️ 加前缀域分隔：同一个 secret 在本项目里还用于凭据加密（AES-GCM）。
  // 虽然算法不同不会直接冲突，但**域分隔是免费的保险** ——
  // 将来若把某处也改成 HMAC，前缀能保证两处派生的输出不会撞。
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`chat-partition:v1:${keyHash}`))
  const digest = await crypto.subtle.digest('SHA-256', signature)
  const bytes = new Uint8Array(digest)
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  // 48 个 hex 字符 = 192 bit 截断：碰撞概率可忽略，且远小于 64 字节上限。
  return `k1-${hex.slice(0, 48)}`
}

/**
 * 是否是可用的**子密钥**分区名（防「派生失败但没发现」）。
 *
 * ⚠️ 路由层在拿不到分区名时**必须 503**，不能退化成「共用一个分区」——
 * 那等于让所有子密钥看到彼此的聊天记录。
 *
 * ⚠️ 这个函数**只认 HMAC 派生的形状**（`k1-` + 48 hex）。
 * 管理员的固定名 `k1-admin` **不属于**它的语义 —— 调用点要单独放行
 *（见 `chat/api.ts` 的 `resolveStore`）。把它塞进来会让
 * 「子密钥分区名校验」失去意义：任何固定字符串都能伪装成派生名。
 */
export function isChatPartitionName(value: string): boolean {
  return /^k1-[0-9a-f]{48}$/.test(value)
}
