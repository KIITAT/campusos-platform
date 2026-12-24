import { sql } from 'drizzle-orm'
import { authDb } from './client'

/**
 * Abuse limits (SEC-02, SEC-04, decisions 197 and 198): how many attempts one
 * subject -- an address, an account, an operator -- may make per window.
 * The counters live in Postgres, so every web process shares them.
 */
export const RATE_LIMITS = {
  // Offline work (P2-34): an administrator may hand over 200 entries at once.
  'offline.read': { limit: 60, windowSeconds: 60 },
  'offline.write': { limit: 300, windowSeconds: 60 },
  'signin.ip': { limit: 120, windowSeconds: 600 },
  'magiclink.ip': { limit: 20, windowSeconds: 3600 },
  'magiclink.email': { limit: 5, windowSeconds: 3600 },
  'pairing.ip': { limit: 10, windowSeconds: 900 },
  'export.account': { limit: 5, windowSeconds: 3600 },
  'console.signin.ip': { limit: 10, windowSeconds: 900 },
  'console.signin.user': { limit: 5, windowSeconds: 900 },
  'console.totp': { limit: 1, windowSeconds: 90 },
  // Second-factor attempts (P1-15c.2, decision 1857): per account and per address, every verification counts.
  'mfa.account': { limit: 5, windowSeconds: 900 },
  'mfa.ip': { limit: 20, windowSeconds: 900 },
  // Record search and student pickers (P1-09c): shared by one user in one institution.
  'search.lookup': { limit: 120, windowSeconds: 60 },
  // The on-prem assistant (P2-25a1): a question, and re-opening, exporting or printing a report.
  'assistant.ask': { limit: 6, windowSeconds: 60 },
  'assistant.output': { limit: 12, windowSeconds: 60 },
  // Saving or resetting a dashboard layout (P2-26).
  'dashboard.write': { limit: 20, windowSeconds: 60 },
  // Charts (P2-27): catalogue, list, detail, data preview and each dynamic dashboard read; saves; exports.
  'charts.read': { limit: 30, windowSeconds: 60 },
  'charts.write': { limit: 20, windowSeconds: 60 },
  'charts.export': { limit: 10, windowSeconds: 60 },
  // Public certificate verification (P1-09d): one trusted client address, across institutions.
  'certificate.verify.ip': { limit: 30, windowSeconds: 600 },
  // Chat and meetings (P2-28, decision 1960): sends, exports, stream connects, joins and guest knocks.
  'chat.send': { limit: 60, windowSeconds: 60 },
  'chat.export': { limit: 5, windowSeconds: 3600 },
  'stream.connect': { limit: 30, windowSeconds: 60 },
  'meetings.join': { limit: 20, windowSeconds: 60 },
  'meetings.guest.ip': { limit: 20, windowSeconds: 900 },
  'meetings.guest.poll': { limit: 240, windowSeconds: 600 },
  'meetings.write': { limit: 30, windowSeconds: 60 },
  // Restaurant POS (P2-24): receipt mail attempts for the till that issued the bill.
  'pos.receipt.till': { limit: 120, windowSeconds: 3600 },
  // QR table ordering (P2-24c, decision 2355): a whole dining room can share one address.
  'pos.table.read': { limit: 3000, windowSeconds: 600 },
  'pos.table.status.ip': { limit: 6000, windowSeconds: 600 },
  'pos.table.status': { limit: 120, windowSeconds: 600 },
  'pos.table.ip': { limit: 120, windowSeconds: 600 },
  'pos.table.token': { limit: 10, windowSeconds: 600 },
} as const

export type RateBucket = keyof typeof RATE_LIMITS

/**
 * Count one attempt. Returns 0 when it is allowed, or the seconds until the
 * subject may try again. Through the auth handle: the application role, which
 * plugins run as, may not call the counter (decision 197).
 */
export async function rateLimit(bucket: RateBucket, subject: string): Promise<number> {
  const { limit, windowSeconds } = RATE_LIMITS[bucket]
  const { rows } = await authDb.execute<{ wait: number }>(
    sql`select public.campusos_rate_limit(${bucket}, ${subject}, ${limit}, ${windowSeconds}) as wait`,
  )
  return Number(rows[0]!.wait)
}
