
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