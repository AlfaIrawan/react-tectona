import { afterEach, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => {
  const session = { token: 'fixture-token', refreshToken: 'fixture-refresh' }
  return {
    ensureFreshSession: vi.fn(async () => session),
    getSession: vi.fn(() => session),
    clearSession: vi.fn(),
    notifySessionExpiredIfNeeded: vi.fn(),
    validateActiveServerSessionIfDue: vi.fn(async () => true),
  }
})

vi.mock('@/auth/authService', () => auth)

import { apiFetch } from './httpClient'
import { fetchUnreadCount, TECTONA_APP_ID } from './notificationApi'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('does not refresh or globally clear the session when the optional notification service rejects auth', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', fetch)

  await expect(fetchUnreadCount({ app_id: TECTONA_APP_ID, user_id: 'fixture-user' }))
    .rejects.toThrow('Notifications are unavailable.')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1)
  expect(auth.clearSession).not.toHaveBeenCalled()
  expect(auth.notifySessionExpiredIfNeeded).not.toHaveBeenCalled()
})

it('preserves the normal refresh and logout policy for non-optional APIs', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', fetch)

  const response = await apiFetch('/api/regular-service/v1/items')
  expect(response.status).toBe(401)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(auth.clearSession).toHaveBeenCalledTimes(1)
  expect(auth.notifySessionExpiredIfNeeded).toHaveBeenCalledWith({ reason: 'unauthorized' })
})
