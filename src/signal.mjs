// signal.mjs —— 宿主取消信号与本地截止的共享合并（wallet / probe 共用）
//
// 0.1.3（第四轮审计 B5）：旧 mergeSignal 的兜底 `abort ?? deadline` 在 AbortSignal.any
//   缺失且 abort 在场时把已建好的 deadline 直接丢掉——本地超时形同虚设。
//   engines（Node≥22.19 / Bun）都有 any()，兜底属潜伏路径，但语义不能丢：
//   手工监听两路信号转发到一个 controller，任一触发即取消。

/** 等待不信任 fetch/body 的取消实现；保留第一触发源并及时摘监听。 */
export async function awaitSignal(value, signal) {
  signal?.throwIfAborted()
  if (!signal) return await value
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("已取消", "AbortError"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const result = await Promise.race([value, aborted])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/** 合并宿主取消信号与本地超时；任何一路触发都取消。 */
export function mergeSignal(abort, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  if (!abort) return deadline
  if (typeof AbortSignal.any === "function") return AbortSignal.any([abort, deadline])
  const ctl = new AbortController()
  // 第五轮 W1：settle 时摘掉两路监听（once 只在触发时自摘，另一路监听留在
  //   宿主信号上是泄漏），并 ctl.abort(src.reason) 保留触发源 reason
  //   （deadline 的 TimeoutError / 宿主的取消原因），不再裸 abort() 丢 reason。
  const settle = (src) => {
    abort.removeEventListener("abort", onAbort)
    deadline.removeEventListener("abort", onDeadline)
    ctl.abort(src.reason)
  }
  const onAbort = () => settle(abort)
  const onDeadline = () => settle(deadline)
  if (abort.aborted || deadline.aborted) {
    settle(abort.aborted ? abort : deadline)
    return ctl.signal
  }
  abort.addEventListener("abort", onAbort, { once: true })
  deadline.addEventListener("abort", onDeadline, { once: true })
  return ctl.signal
}