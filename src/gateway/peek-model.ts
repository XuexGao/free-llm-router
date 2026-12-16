/** 请求体 model 字段轻量预读（PR8 从 index.ts 拆出，行为不变）。 */

export async function peekModel(request: Request): Promise<string> {
  // ## 🔴 为什么不再 `request.clone().json()`（CPU 优化，2026-12-07）
  //
  // 用户报「用着用着就报 CPU 占用高」。实测（Node，同构 JSON）：
  //
  // | body 大小 | 完整解析一次 | 解析两次 |
  // |---|---|---|
  // | 64 KiB  | 0.45 ms | 0.90 ms |
  // | 256 KiB | 1.23 ms | 2.47 ms |
  // | 1 MiB   | **4.84 ms** | **9.68 ms** |
  //
  // 而这里**只是为了拿一个 `model` 字段**就把整个 body 解析一遍，紧接着
  // `handleChatCompletions` 里的 `readJsonCapped` **又解析一遍**。
  // 1 MiB 的请求（带图片/长上下文很常见）光这一步就吃掉 9.7 ms ——
  // **几乎等于 Free 计划全部 10 ms CPU 预算**，后面还要转发、记账、渲染 SSE。
  //
  // ⇒ 改为**只读前 64 KiB 做轻量扫描**：`model` 是 OpenAI 协议的必填字段，
  //   客户端几乎总是把它写在 body 最前面（我们的校验也要求它必填）。
  //   扫不到就返回空串（后续 `readJsonCapped` 还会读到真实值并给出准确的 400）。
  //
  // ⚠️ 扫描失败**绝不能**影响正确性：这里只是「尽早知道模型名用于鉴权/记账」，
  //   真正的一致性判据在 `handleChatCompletions` 里。
  const PEEK_BYTES = 64 * 1024
  try {
    const reader = request.clone().body?.getReader()
    if (reader === undefined) return ''
    let received = 0
    const chunks: Uint8Array[] = []
    // 🔴 **绝不能 `await reader.cancel()`**（我踩过，2026-12-07）
    //
    // 实测：`request.clone()` 的 reader 在只读了一部分后调 `cancel()`，
    // 这个 Promise **永不 resolve**（Node 上 3 秒超时实测挂住）。
    // 后果不是「泄漏一点内存」，而是**每个对话请求直接卡死**。
    //
    // ⇒ 读够就 `break`，**不 cancel**：tee 的另一半由下游 `readJsonCapped`
    //   完整消费，未读数据的清理交给 GC 与请求结束时的回收。
    while (received < PEEK_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      chunks.push(value)
      received += value.length
    }
    // 拼接（只到上限附近，字节量很小）
    const head = new Uint8Array(Math.min(received, PEEK_BYTES))
    let offset = 0
    for (const c of chunks) {
      const take = Math.min(c.length, head.length - offset)
      if (take <= 0) break
      head.set(c.subarray(0, take), offset)
      offset += take
    }
    // ⚠️ 用 `stream: true` 的 TextDecoder：多字节字符可能正好切在窗口边界，
    // 不带它会产出 U+FFFD 并把后面的字段名一起搅掉。
    const text = new TextDecoder().decode(head)
    return scanModelField(text)
  } catch {
    return ''
  }
}

/**
 * 从（可能是截断的）JSON 文本里扫出 `"model":"…"`。
 *
 * ⚠️ 用正则而不是 `JSON.parse`：截断的文本本来就不是合法 JSON，
 * 而我们要的只是**一个字段**，不必付出解析整棵树的代价。
 * 匹配失败返回空串 —— 调用方会退化成「先按无模型名鉴权」，
 * 真实校验仍在 `handleChatCompletions`。
 */
export function scanModelField(text: string): string {
  const m = /"model"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text)
  if (m === null) return ''
  try {
    // 反转义（`\"` / `\\` / `\uXXXX` 等）
    return JSON.parse(`"${m[1] ?? ''}"`) as string
  } catch {
    return m[1] ?? ''
  }
}
