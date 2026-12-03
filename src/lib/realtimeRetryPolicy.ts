/** One retry schedule per socket; keep retries sparse even if a socket opens and immediately closes. */
export function realtimeRetryDelay(attempt: number): number {
  const capped = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))
  return Math.round(capped * (0.75 + Math.random() * 0.25))
}

export const REALTIME_STABLE_CONNECTION_MS = 30_000

/** 4401 explicitly means Unauthorized in the application close-code convention.
 * A rejected HTTP handshake is opaque to browser JS, normally seen as 1006.
 * Neither 1006 nor a generic 1008 policy violation proves that authentication failed.
 */
export function isExplicitRealtimeUnauthorized(closeCode: number, reason: string): boolean {
  return closeCode === 4401 || (closeCode === 1008 && reason === 'missing or invalid token')
}
