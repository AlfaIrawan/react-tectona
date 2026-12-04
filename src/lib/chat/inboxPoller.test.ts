import { describe, expect, it, vi } from 'vitest'

import { createInboxPoller, INBOX_POLL_MAX_MS, INBOX_POLL_MS } from './inboxPoller'

function fixture(poll: () => Promise<boolean>) {
  let scheduled: { run: () => void; delay: number } | undefined
  let timerStarts = 0
  const controller = createInboxPoller({
    poll,
    setTimeout(run, delay) {
      if (scheduled) throw new Error('duplicate timer')
      timerStarts += 1
      scheduled = { run, delay }
      return 1
    },
    clearTimeout() {
      scheduled = undefined
    },
  })
  return {
    controller,
    delay: () => scheduled?.delay,
    timersStarted: () => timerStarts,
    async fire() {
      if (!scheduled) throw new Error('no pending timer')
      const { run } = scheduled
      scheduled = undefined
      run()
      await Promise.resolve()
    },
  }
}

describe('collaboration inbox polling', () => {
  it('starts at five seconds after seed and doubles the idle delay to the 60-second cap', async () => {
    const f = fixture(vi.fn<() => Promise<boolean>>().mockResolvedValue(false))
    f.controller.refresh()
    await Promise.resolve()
    const delays = [f.delay()]
    for (let i = 0; i < 5; i += 1) {
      await f.fire()
      delays.push(f.delay())
    }
    expect(delays).toEqual([INBOX_POLL_MS, 10_000, 20_000, 40_000, INBOX_POLL_MAX_MS, INBOX_POLL_MAX_MS])
  })

  it('resets to five seconds on incoming activity and on a changed poll result', async () => {
    const poll = vi.fn<() => Promise<boolean>>().mockResolvedValue(false)
    const f = fixture(poll)
    f.controller.refresh()
    await Promise.resolve()
    expect(f.delay()).toBe(INBOX_POLL_MS)
    await f.fire()
    expect(f.delay()).toBe(10_000)
    f.controller.activity()
    expect(f.delay()).toBe(INBOX_POLL_MS)
    await f.fire()
    expect(f.delay()).toBe(10_000)
    poll.mockResolvedValueOnce(true)
    await f.fire()
    expect(f.delay()).toBe(INBOX_POLL_MS)
  })

  it('does not postpone an already armed five-second poll during activity', async () => {
    const f = fixture(async () => false)
    f.controller.refresh()
    await Promise.resolve()
    f.controller.activity()
    f.controller.activity()
    expect(f.timersStarted()).toBe(1)
    expect(f.delay()).toBe(INBOX_POLL_MS)
    await f.fire()
    expect(f.delay()).toBe(10_000)
  })

  it('does not overlap requests on refresh or overwrite activity observed mid-request', async () => {
    let finish!: (changed: boolean) => void
    const poll = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve }))
    const f = fixture(poll)
    f.controller.refresh()
    f.controller.refresh()
    f.controller.activity()
    expect(poll).toHaveBeenCalledTimes(1)
    expect(f.delay()).toBeUndefined()
    finish(false)
    await Promise.resolve()
    expect(f.delay()).toBe(INBOX_POLL_MS)
  })

  it('backs off on failure and stops after disposal, including an in-flight response', async () => {
    let finish!: (changed: boolean) => void
    const poll = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve }))
    const f = fixture(poll)
    f.controller.refresh()
    await Promise.resolve()
    expect(f.delay()).toBe(INBOX_POLL_MS)
    await f.fire()
    expect(f.delay()).toBe(10_000)
    await f.fire()
    f.controller.dispose()
    finish(true)
    await Promise.resolve()
    f.controller.refresh()
    f.controller.activity()
    expect(f.delay()).toBeUndefined()
    expect(poll).toHaveBeenCalledTimes(3)
  })
})
