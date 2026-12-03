import { useCallback, useEffect, useState } from 'react'
import { getSession } from '@/auth/authService'
import {
  consumeSelfCreatedNotification,
  fetchNotificationPage,
  fetchUnreadCount,
  TECTONA_APP_ID,
} from '@/lib/api/notificationApi'
import { NOTIFICATIONS_UPDATED_EVENT } from '@/lib/chat/chatRealtimeEvents'
import { pushGlobalToast } from '@/components/ui/toast'

const POLL_MS = 30_000
const FOCUS_DEDUPE_MS = 1_000
const REQUEST_TIMEOUT_MS = 12_000
const FIRST_PAGE_SIZE = 20

export function useNotificationPolling(subject: string | undefined, sessionId: string | undefined) {
  const [badge, setBadge] = useState({ subject: '', sessionId: undefined as string | undefined, count: 0 })

  useEffect(() => {
    if (!subject) return

    let disposed = false
    let inFlight: AbortController | null = null
    let lastStarted = Number.NEGATIVE_INFINITY
    let initialized = false
    let watermark = Number.NEGATIVE_INFINITY
    const seen = new Map<string, number>()
    const pollingOnly = import.meta.env.VITE_NOTIFICATION_WS_ENABLED === 'false'

    const sameSession = () => {
      const current = getSession()
      return !disposed && current?.user.id === subject && current?.sessionId === sessionId
    }

    const refresh = async (force = false) => {
      if (!sameSession() || inFlight || (!force && Date.now() - lastStarted < FOCUS_DEDUPE_MS)) return
      lastStarted = Date.now()
      const controller = new AbortController()
      inFlight = controller
      const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const params = { app_id: TECTONA_APP_ID, user_id: subject, signal: controller.signal }
        const { unread_count } = await fetchUnreadCount(params)
        if (!sameSession() || controller.signal.aborted) return
        setBadge({ subject, sessionId, count: unread_count })
        // The WS-enabled modes keep their existing realtime toast behavior.
        if (!pollingOnly) return

        const { notifications } = await fetchNotificationPage({ ...params, page_size: FIRST_PAGE_SIZE })
        if (!sameSession() || controller.signal.aborted) return
        let newlyUnread = 0
        let nextWatermark = watermark
        for (const notification of notifications) {
          const timestamp = Date.parse(notification.created_at)
          if (!notification.id || !Number.isFinite(timestamp)) continue
          nextWatermark = Math.max(nextWatermark, timestamp)
          const firstSeen = !seen.has(notification.id)
          seen.set(notification.id, timestamp)
          const key = notification.metadata?.__client_dedupe_key
          const selfCreated = typeof key === 'string' && consumeSelfCreatedNotification(key)
          if (initialized && firstSeen && timestamp >= watermark && !notification.read && !selfCreated) newlyUnread += 1
        }
        for (const [id, timestamp] of seen) {
          if (timestamp < nextWatermark) seen.delete(id)
        }
        watermark = nextWatermark
        initialized = true
        if (newlyUnread > 0) pushGlobalToast({ variant: 'info', title: 'New notification', description: 'Open Notifications to view it.' })
      } catch {
        // Notifications are optional. Keep the shell usable when this service fails.
      } finally {
        window.clearTimeout(timeout)
        inFlight = null
      }
    }

    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    const onUpdated = () => void refresh(true)
    // Deferring the one initial read lets StrictMode clean up its trial effect first.
    const initial = window.setTimeout(() => void refresh(), 0)
    const interval = window.setInterval(refreshIfVisible, POLL_MS)
    window.addEventListener(NOTIFICATIONS_UPDATED_EVENT, onUpdated)
    document.addEventListener('visibilitychange', refreshIfVisible)
    window.addEventListener('focus', refreshIfVisible)
    return () => {
      disposed = true
      inFlight?.abort()
      window.clearTimeout(initial)
      window.clearInterval(interval)
      window.removeEventListener(NOTIFICATIONS_UPDATED_EVENT, onUpdated)
      document.removeEventListener('visibilitychange', refreshIfVisible)
      window.removeEventListener('focus', refreshIfVisible)
    }
  }, [subject, sessionId])

  const setUnreadCount = useCallback((count: number) => {
    const current = getSession()
    if (subject && current?.user.id === subject && current?.sessionId === sessionId) {
      setBadge({ subject, sessionId, count: Math.max(0, count) })
    }
  }, [subject, sessionId])

  return {
    unreadCount: subject === badge.subject && sessionId === badge.sessionId ? badge.count : 0,
    setUnreadCount,
  }
}
