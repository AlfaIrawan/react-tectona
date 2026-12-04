import { isExplicitRealtimeUnauthorized, realtimeRetryDelay, REALTIME_STABLE_CONNECTION_MS } from '@/lib/realtimeRetryPolicy'
import { useEffect, useRef } from 'react'

import { getSession } from '@/auth/authService'
import {
  createCollaborationPresenceWebSocketUrl,
  listChannelMessages,
  listWorkspaceChannels,
  markChannelDelivered,
  type CollaborationChannelApi,
  type CollaborationPresenceApi,
  type VoiceRecordRequestRealtimePayload,
  TECTONA_CHAT_WORKSPACE_ID,
} from '@/lib/api/collaborationContextApi'
import { readAccessibleWorkspaceIds } from '@/lib/corporateWorkspaceAccess'
import { isAllWorkspacesSelection, readStoredTenantSelection } from '@/lib/tenantWorkspaceScope'
import { useChatPanelStore } from '@/stores/chat-panel-store'
import { useChatNotificationTargetStore } from '@/stores/chat-notification-target-store'
import { useVoiceRecordRequestStore } from '@/stores/voice-record-request-store'
import { onSessionActive, onSessionCleared } from '@/auth/sessionEvents'
import {
  CHAT_INBOX_ACTIVITY_EVENT,
  emitChatChannelReceipt,
  emitChatMessageReceived,
  type ChatMessageRealtimePayload,
} from '@/lib/chat/chatRealtimeEvents'
import { createInboxPoller } from '@/lib/chat/inboxPoller'
import { notifyIncomingChatMessage } from '@/lib/notifications/notifyChatMessage'
import { ensureDesktopNotificationPermission } from '@/lib/notifications/desktopNotification'

export type PresenceRealtimeHandler = (update: CollaborationPresenceApi) => void

type MessageSentPayload = ChatMessageRealtimePayload & {
  app_id?: string
}

function readVoiceRecordPayload(payload: unknown): VoiceRecordRequestRealtimePayload | null {
  if (!payload || typeof payload !== 'object') return null
  if (!('from_user_id' in payload) || typeof payload.from_user_id !== 'string') return null
  if (!('target_user_id' in payload) || typeof payload.target_user_id !== 'string') return null
  return {
    from_user_id: payload.from_user_id,
    target_user_id: payload.target_user_id,
    app_id: 'app_id' in payload && typeof payload.app_id === 'string' ? payload.app_id : undefined,
    workspace_id: 'workspace_id' in payload && typeof payload.workspace_id === 'string' ? payload.workspace_id : undefined,
    note_hint: 'note_hint' in payload && typeof payload.note_hint === 'string' ? payload.note_hint : null,
    requested_at: 'requested_at' in payload && typeof payload.requested_at === 'string' ? payload.requested_at : undefined,
    accepted_at: 'accepted_at' in payload && typeof payload.accepted_at === 'string' ? payload.accepted_at : undefined,
  }
}

export function collaborationRealtimeWorkspaceIds(): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (raw?: string | null) => {
    const id = raw?.trim()
    if (!id || seen.has(id) || isAllWorkspacesSelection(id)) return
    seen.add(id)
    ids.push(id)
  }
  add(TECTONA_CHAT_WORKSPACE_ID)
  add(readStoredTenantSelection()?.workspaceId)
  for (const id of readAccessibleWorkspaceIds() ?? []) add(id)
  return ids.slice(0, 8)
}

function detachWebSocketHandlers(ws: WebSocket): void {
  ws.onopen = null
  ws.onmessage = null
  ws.onerror = null
  ws.onclose = null
}

/** Avoid "closed before connection is established" when tearing down a CONNECTING socket. */
function closeWebSocketQuietly(ws: WebSocket | null): void {
  if (!ws) return
  const { readyState } = ws
  if (readyState === WebSocket.CLOSED) return

  if (readyState === WebSocket.CONNECTING) {
    ws.onopen = () => {
      detachWebSocketHandlers(ws)
      ws.close()
    }
    ws.onerror = () => {
      detachWebSocketHandlers(ws)
    }
    ws.onclose = () => {
      detachWebSocketHandlers(ws)
    }
    return
  }

  detachWebSocketHandlers(ws)
  ws.close()
}

/** Delivered ack when chat thread UI is not actively viewing this channel. */
function shouldAckDeliveredOutsideThread(channelId: string): boolean {
  if (!useChatPanelStore.getState().open) return true
  const activeChannelId = useChatNotificationTargetStore.getState().activeChannelId
  return activeChannelId !== channelId
}

/**
 * Workspace WebSocket (presence + chat messages) with inbox poll fallback.
 */
export function useCollaborationPresenceRealtime(onPresenceUpdated: PresenceRealtimeHandler): void {
  const handlerRef = useRef(onPresenceUpdated)
  handlerRef.current = onPresenceUpdated
  const lastSequenceByChannelRef = useRef<Map<string, number>>(new Map())
  const lastPreviewByChannelRef = useRef<Map<string, string>>(new Map())
  const seenMessageIdsRef = useRef<Set<string>>(new Set())
  const inboxSeededRef = useRef(false)

  useEffect(() => {
    void ensureDesktopNotificationPermission()
  }, [])

  useEffect(() => {
    let disposed = false
    const sockets = new Map<string, WebSocket>()
    let socketGeneration = 0
    let reconnectTimer: number | null = null
    let reconnectAttempt = 0
    let sessionKey: string | null = null
    let authBlocked = false
    let inboxSessionKey: string | null = null
    let inboxSessionGeneration = 0

    const currentInboxSessionKey = () => {
      const session = getSession()
      return session?.user?.id ? JSON.stringify([session.user.id, session.sessionId]) : null
    }

    const resetInboxSession = (key: string | null) => {
      inboxSessionKey = key
      inboxSessionGeneration += 1
      inboxSeededRef.current = false
      lastSequenceByChannelRef.current.clear()
      lastPreviewByChannelRef.current.clear()
      seenMessageIdsRef.current.clear()
    }

    const syncInboxSession = () => {
      const key = currentInboxSessionKey()
      if (key === inboxSessionKey) return false
      resetInboxSession(key)
      return true
    }

    const clearReconnect = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
    }

    const rememberMessage = (messageId: string): boolean => {
      const seen = seenMessageIdsRef.current
      if (seen.has(messageId)) return false
      seen.add(messageId)
      if (seen.size > 500) {
        const drop = [...seen].slice(0, seen.size - 400)
        for (const id of drop) seen.delete(id)
      }
      return true
    }

    const dispatchIncomingMessage = (payload: MessageSentPayload, notify: boolean): boolean => {
      const session = getSession()
      if (!session?.user?.id) return false
      if (payload.sender_user_id === session.user.id) return false
      if (!rememberMessage(payload.message_id)) return false

      lastSequenceByChannelRef.current.set(payload.channel_id, payload.sequence_no)
      emitChatMessageReceived(payload)
      if (shouldAckDeliveredOutsideThread(payload.channel_id)) {
        void markChannelDelivered(payload.channel_id, payload.sequence_no).catch(() => undefined)
      }
      if (!notify) return true

      notifyIncomingChatMessage({
        channelId: payload.channel_id,
        senderUserId: payload.sender_user_id,
        body: payload.body,
        messageId: payload.message_id,
        channelType: payload.channel_type,
        channelTitle: payload.channel_title,
      })
      return true
    }

    const ingestChannelInbox = async (
      ch: CollaborationChannelApi,
      seeding: boolean,
      isCurrentInbox: () => boolean,
    ): Promise<boolean> => {
      const latestSeq = ch.last_sequence_no ?? 0
      const preview = ch.last_message_preview ?? ''
      const prevSeq = lastSequenceByChannelRef.current.get(ch.id)
      const prevPreview = lastPreviewByChannelRef.current.get(ch.id)
      lastPreviewByChannelRef.current.set(ch.id, preview)

      if (seeding || prevSeq === undefined) {
        lastSequenceByChannelRef.current.set(ch.id, latestSeq)
        return !seeding && latestSeq > 0
      }

      const seqGrew = latestSeq > prevSeq
      const previewChanged = preview !== (prevPreview ?? preview)
      if (!seqGrew && !previewChanged) return false

      lastSequenceByChannelRef.current.set(ch.id, Math.max(latestSeq, prevSeq))

      let newMessages: Awaited<ReturnType<typeof listChannelMessages>> = []
      try {
        newMessages = await listChannelMessages(ch.id, { afterSequence: prevSeq, limit: 20 })
      } catch {
        const peerId = ch.peer_user_id
        if (ch.last_message_preview?.trim() && peerId) {
          newMessages = [
            {
              id: `${ch.id}:${latestSeq}`,
              channel_id: ch.id,
              sender_user_id: peerId,
              message_role: 'user',
              body: ch.last_message_preview,
              sequence_no: latestSeq,
              message_at: ch.last_message_at ?? new Date().toISOString(),
            },
          ]
        }
      }

      if (newMessages.length === 0 && previewChanged && ch.peer_user_id && preview.trim()) {
        newMessages = [
          {
            id: `${ch.id}:${latestSeq}:${preview.slice(0, 24)}`,
            channel_id: ch.id,
            sender_user_id: ch.peer_user_id,
            message_role: 'user',
            body: preview,
            sequence_no: latestSeq,
            message_at: ch.last_message_at ?? new Date().toISOString(),
          },
        ]
      }

      for (const msg of newMessages) {
        if (!isCurrentInbox()) return false
        dispatchIncomingMessage(
          {
            channel_id: ch.id,
            message_id: msg.id,
            sender_user_id: msg.sender_user_id,
            body: msg.body,
            sequence_no: msg.sequence_no,
            channel_type: ch.channel_type,
            channel_title: ch.title,
          },
          !seeding,
        )
      }
      return isCurrentInbox()
    }

    const pollInboxForNewMessages = async (): Promise<boolean> => {
      if (disposed || navigator.onLine === false) return false
      syncInboxSession()
      const key = inboxSessionKey
      if (!key) return false
      const generation = inboxSessionGeneration
      const isCurrentInbox = () =>
        !disposed && generation === inboxSessionGeneration && currentInboxSessionKey() === key
      const seeding = !inboxSeededRef.current
      const workspaceIds = collaborationRealtimeWorkspaceIds()
      try {
        const lists = await Promise.all(
          workspaceIds.map((workspaceId) =>
            listWorkspaceChannels(workspaceId, { pageSize: 100 }).catch(() => null),
          ),
        )
        if (!isCurrentInbox()) return false
        const receivedSnapshot = lists.some((list) => list !== null)
        let activity = seeding && receivedSnapshot
        const seenChannels = new Set<string>()
        for (const res of lists) {
          if (!res) continue
          for (const ch of res.items) {
            if (!isCurrentInbox()) return false
            if (seenChannels.has(ch.id)) continue
            seenChannels.add(ch.id)
            activity = (await ingestChannelInbox(ch, seeding, isCurrentInbox)) || activity
          }
        }
        if (!isCurrentInbox()) return false
        if (receivedSnapshot) inboxSeededRef.current = true
        return activity
      } catch {
        return false
      }
    }

    const inboxPoller = createInboxPoller({
      poll: pollInboxForNewMessages,
      setTimeout: (callback, delay) => window.setTimeout(callback, delay),
      clearTimeout: (timer) => window.clearTimeout(timer),
    })

    const closeAllSockets = () => {
      for (const ws of sockets.values()) closeWebSocketQuietly(ws)
      sockets.clear()
    }

    const attachSocketHandlers = (ws: WebSocket, workspaceId: string, generation: number) => {
      let openedAt: number | null = null
      ws.onopen = () => {
        if (disposed || generation !== socketGeneration || sockets.get(workspaceId) !== ws) return
        openedAt = Date.now()
      }

      ws.onmessage = (event) => {
        if (disposed || generation !== socketGeneration || sockets.get(workspaceId) !== ws) return
        try {
          const parsed = JSON.parse(String(event.data)) as {
            type?: string
            payload?: CollaborationPresenceApi & MessageSentPayload
          }
          if (parsed.type === 'presence.updated' && parsed.payload?.user_id) {
            handlerRef.current(parsed.payload)
            return
          }
          if (parsed.type === 'message.sent' && parsed.payload?.channel_id && parsed.payload.message_id) {
            syncInboxSession()
            if (dispatchIncomingMessage(parsed.payload, true)) inboxPoller.activity()
            return
          }
          if (parsed.type === 'channel.read' && parsed.payload?.channel_id) {
            const p = parsed.payload as {
              channel_id?: string
              user_id?: string
              sequence_no?: number
            }
            if (p.channel_id && p.user_id && p.sequence_no != null) {
              emitChatChannelReceipt({
                channel_id: p.channel_id,
                user_id: p.user_id,
                sequence_no: Number(p.sequence_no),
                kind: 'read',
              })
            }
            return
          }
          if (parsed.type === 'channel.delivered' && parsed.payload?.channel_id) {
            const p = parsed.payload as {
              channel_id?: string
              user_id?: string
              sequence_no?: number
            }
            if (p.channel_id && p.user_id && p.sequence_no != null) {
              emitChatChannelReceipt({
                channel_id: p.channel_id,
                user_id: p.user_id,
                sequence_no: Number(p.sequence_no),
                kind: 'delivered',
              })
            }
            return
          }
          if (parsed.type === 'voice.record_request' && parsed.payload) {
            const p = readVoiceRecordPayload(parsed.payload)
            if (!p) return
            const sessionUserId = getSession()?.user?.id
            if (
              sessionUserId
              && p.target_user_id === sessionUserId
              && p.from_user_id
              && p.from_user_id !== sessionUserId
            ) {
              useVoiceRecordRequestStore.getState().setPendingFromRealtime(p)
            }
            return
          }
          if (parsed.type === 'voice.record_accepted' && parsed.payload) {
            const p = readVoiceRecordPayload(parsed.payload)
            if (!p) return
            const sessionUserId = getSession()?.user?.id
            if (sessionUserId) {
              useVoiceRecordRequestStore.getState().applyAcceptedFromRealtime(p, sessionUserId)
            }
          }
        } catch {
          // ignore malformed frames
        }
      }

      ws.onclose = (event) => {
        if (disposed || generation !== socketGeneration || sockets.get(workspaceId) !== ws) return
        sockets.delete(workspaceId)
        if (isExplicitRealtimeUnauthorized(event.code, event.reason)) {
          authBlocked = true
          return
        }
        if (sockets.size > 0) return
        if (openedAt !== null && Date.now() - openedAt >= REALTIME_STABLE_CONNECTION_MS) reconnectAttempt = 0
        scheduleReconnect()
      }

    }

    const scheduleReconnect = () => {
      if (disposed || authBlocked || reconnectTimer !== null || !navigator.onLine) return
      const delay = realtimeRetryDelay(reconnectAttempt++)
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null
        connect()
      }, delay)
    }

    const connect = () => {
      if (disposed || !navigator.onLine) return
      const session = getSession()
      if (!session) return
      const key = JSON.stringify([session.user.id, session.sessionId])
      if (key !== sessionKey) {
        socketGeneration += 1
        closeAllSockets()
        clearReconnect()
        sessionKey = key
        authBlocked = false
        reconnectAttempt = 0
      }
      if (authBlocked || sockets.size || reconnectTimer !== null) return

      const generation = ++socketGeneration
      const workspaceId = TECTONA_CHAT_WORKSPACE_ID
      const url = createCollaborationPresenceWebSocketUrl({
        workspaceId,
        token: session.token,
      })
      let ws: WebSocket
      try { ws = new WebSocket(url) } catch { scheduleReconnect(); return }
      sockets.set(workspaceId, ws)
      attachSocketHandlers(ws, workspaceId, generation)
    }

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') inboxPoller.refresh()
    }

    const onActive = () => {
      connect()
      if (syncInboxSession()) inboxPoller.refresh()
    }

    connect()
    const stopSessionActive = onSessionActive(onActive)
    const stopSessionCleared = onSessionCleared(() => {
      resetInboxSession(null)
      sessionKey = null
      socketGeneration += 1
      clearReconnect()
      closeAllSockets()
    })
    const onOnline = () => {
      connect()
      onVisibilityOrFocus()
    }
    inboxPoller.refresh()
    window.addEventListener(CHAT_INBOX_ACTIVITY_EVENT, inboxPoller.activity)
    document.addEventListener('visibilitychange', onVisibilityOrFocus)
    window.addEventListener('focus', onVisibilityOrFocus)
    window.addEventListener('online', onOnline)

    return () => {
      disposed = true
      socketGeneration += 1
      stopSessionActive?.()
      stopSessionCleared()
      clearReconnect()
      inboxPoller.dispose()
      window.removeEventListener(CHAT_INBOX_ACTIVITY_EVENT, inboxPoller.activity)
      document.removeEventListener('visibilitychange', onVisibilityOrFocus)
      window.removeEventListener('focus', onVisibilityOrFocus)
      window.removeEventListener('online', onOnline)
      closeAllSockets()
    }
  }, [])
}
