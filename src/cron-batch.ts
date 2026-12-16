/**
 * Cron 批处理执行器（PR6）：并发上限 + 时间预算 + 批次上限。
 *
 * 续期扫描旧实现逐账号串行、无预算：账号一多就长时间占用 cron，
 * 还串行阻塞后面的任务扇出。现在候选先按紧急度排序，再以有限并发
 * 在预算内处理；超预算/超批次的剩余项如实回报，下轮继续。
 */

export interface BatchResult {
  /** 实际开始处理的条数。 */
  processed: number
  /** 因预算/批次上限留到下轮的条数。 */
  deferred: number
}

/**
 * 以有限并发处理 items；超过 deadline 或 maxItems 的部分不再启动。
 * 已启动的条目会等其完成（不中途取消，避免续期半途而废）。
 */
export async function runBatchedWithBudget<T>(
  items: readonly T[],
  options: {
    concurrency: number
    maxItems: number
    deadlineAt: number
    now?: () => number
  },
  worker: (item: T) => Promise<void>,
): Promise<BatchResult> {
  const now = options.now ?? Date.now
  const concurrency = Math.max(1, Math.floor(options.concurrency))
  const limit = Math.min(items.length, Math.max(0, Math.floor(options.maxItems)))
  let next = 0
  let processed = 0
  const runners = Array.from({ length: Math.min(concurrency, limit) }, async () => {
    for (;;) {
      if (next >= limit) return
      if (now() >= options.deadlineAt) return
      const item = items[next] as T
      next += 1
      processed += 1
      await worker(item)
    }
  })
  await Promise.all(runners)
  return { processed, deferred: items.length - processed }
}
