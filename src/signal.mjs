// signal.mjs —— 宿主取消信号与本地截止的共享合并（wallet / probe 共用）
//
// 0.1.3（第四轮审计 B5）：旧 mergeSignal 的兜底 `abort ?? deadline` 在 AbortSignal.any
//   缺失且 abort 在场时把已建好的 deadline 直接丢掉——本地超时形同虚设。
//   engines（Node≥22.19 / Bun）都有 any()，兜底属潜伏路径，但语义不能丢：
//   手工监听两路信号转发到一个 controller，任一触发即取消。

/** 合并宿主取消信号与本地超时；任何一路触发都取消。 */
export function mergeSignal(abort, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs)
  if (!abort) return deadline
  if (typeof AbortSignal.any === "function") return AbortSignal.any([abort, deadline])
  const ctl = new AbortController()
  const forward = () => ctl.abort()
  if (abort.aborted || deadline.aborted) {
    forward()
    return ctl.signal
  }
  abort.addEventListener("abort", forward, { once: true })
  deadline.addEventListener("abort", forward, { once: true })
  return ctl.signal
}