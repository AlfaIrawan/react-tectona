/** Base wait after activity for the Collaboration Context inbox fallback. */
export const INBOX_POLL_MS = 5_000
export const INBOX_POLL_MAX_MS = 60_000

type InboxPollerOptions = {
  /** Return true for activity (including the initial successful snapshot). */
  poll: () => Promise<boolean>
  setTimeout: (callback: () => void, delay: number) => number
  clearTimeout: (timer: number) => void
}

/** One completion-based timer; slow requests never overlap or queue another request. */
export function createInboxPoller({ poll, setTimeout, clearTimeout }: InboxPollerOptions) {
  let timer: number | null = null
  let timerDelay: number | null = null
  let inFlight = false
  let disposed = false
  let delay = INBOX_POLL_MS
  let activityRevision = 0

  function clearTimer() {
    if (timer !== null) clearTimeout(timer)
    timer = null
    timerDelay = null
  }

  function schedule() {
    if (disposed || inFlight) return
    clearTimer()
    timerDelay = delay
    timer = setTimeout(() => {
      timer = null
      timerDelay = null
      void run(true)
    }, delay)
  }

  async function run(backoffWhenIdle: boolean) {
    if (disposed || inFlight) return
    inFlight = true
    const revision = activityRevision
    try {
      if (await poll()) delay = INBOX_POLL_MS
      else if (backoffWhenIdle && revision === activityRevision) delay = Math.min(delay * 2, INBOX_POLL_MAX_MS)
    } catch {
      // A failed collaboration call must not produce a rapid retry loop.
      if (backoffWhenIdle && revision === activityRevision) delay = Math.min(delay * 2, INBOX_POLL_MAX_MS)
    } finally {
      inFlight = false
      schedule()
    }
  }

  function activity() {
    if (disposed) return
    activityRevision += 1
    delay = INBOX_POLL_MS
    // Keep a pending 5s poll during a burst of chat activity.
    if (timerDelay !== INBOX_POLL_MS) schedule()
  }

  function refresh() {
    if (disposed) return
    activityRevision += 1
    delay = INBOX_POLL_MS
    clearTimer()
    void run(false)
  }

  function dispose() {
    disposed = true
    clearTimer()
  }

  return { activity, refresh, dispose }
}
