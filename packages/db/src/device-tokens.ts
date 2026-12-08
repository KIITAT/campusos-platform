import { createHash, randomBytes } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { audit } from './audit'
import { authDb } from './client'
import { institutions, users } from './schema'

/**
 * API credentials for the mobile client.
 *
 * The web app authenticates with an Auth.js database session in a cookie. A
 * Flutter app cannot hold one: the OAuth redirect lands in the system browser,
 * and the cookie it sets belongs there rather than to the app. So the phone
 * gets its own credential.
 *
 * Two objects, deliberately:
 *
 *  - a *pairing code*, short and short-lived, produced by an already
 *    signed-in web session and typed into the phone once;
 *  - a *device token*, long and long-lived, which the phone then holds.
 *
 * The pairing code exists so the long-lived credential never travels through a
 * QR photo, a screenshot or a chat message. It is eight characters because it is
 * typed by a person, and short enough to type, long enough (2^40) that guessing,
 * at the claim route's limit, finds nothing, and it expires in ten minutes
 * because that is how long it takes to walk to a phone.
 *
 * Only hashes are stored. A stolen database backup yields no usable token, and
 * the hash is plain SHA-256 rather than a password KDF on purpose: these are
 * 256 bits of machine-generated randomness, not a passphrase, so there is
 * nothing to slow an attacker down about.
 */

export const deviceTokens = pgTable(
  'device_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    institutionId: uuid('institution_id')
      .notNull()
      .references(() => institutions.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** sha256 of the token, hex. The token itself is shown once and never kept. */
    tokenHash: text('token_hash').notNull().unique(),
    /** sha256 of the pairing code, until it is redeemed. */
    pairingHash: text('pairing_hash').unique(),
    pairingExpiresAt: timestamp('pairing_expires_at', { withTimezone: true }),
    deviceName: text('device_name'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** 'mobile' or 'desktop'; NULL for every pairing made before the marker existed, which keeps working (P1-15c.3). */
    client: text('client'),
    /** When the browser session that started this pairing passed the second factor; NULL for an ordinary person's pairing. */
    pairingMfaAt: timestamp('pairing_mfa_at', { withTimezone: true }),
  },
  // Deliberately not RLS-scoped, for the same reason as the Auth.js session
  // tables: a bearer token has to be resolved to a user *before* there is any
  // tenant context to scope by. Chicken and egg, and the rows hold only hashes
  // -- reading every one of them tells an attacker nothing they can present.
  // Even so, only the auth role reads or writes them (SEC-05): the application
  // role, which every request and plugin runs as, has no grant on this table.
  (t) => [index('device_tokens_user').on(t.userId, t.revokedAt), check('device_tokens_client_check', sql`${t.client} in ('mobile', 'desktop')`)],
)

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

/** Unambiguous under a bad phone camera and a worse handwriting: no 0/O, 1/I. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export const PAIRING_CODE_LENGTH = 8

const pairingCode = () => {
  const bytes = randomBytes(PAIRING_CODE_LENGTH)
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('')
}

export const PAIRING_TTL_MS = 10 * 60 * 1000

/** A device token unused this long stops working (SEC-06, decision 200). */
export const DEVICE_TOKEN_IDLE_DAYS = 90

/** A privileged person's bearer (decision 1858): 12 hours from pairing, 15 minutes unused, whichever comes first. */
export const PRIVILEGED_DEVICE_ABSOLUTE_HOURS = 12
export const PRIVILEGED_DEVICE_IDLE_MINUTES = 15

const idleSince = sql`coalesce(${deviceTokens.lastUsedAt}, ${deviceTokens.createdAt})`

/**
 * Not revoked, and within the lifetime the person's privilege allows, on the database clock. Never-used rows
 * count from their creation. The marker columns are never consulted: a bearer with none is held to the same
 * budget once its owner is privileged, and is otherwise untouched.
 */
const lifetime = (privileged: boolean) => privileged
  ? sql`${deviceTokens.revokedAt} is null and ${deviceTokens.createdAt} > now() - make_interval(hours => ${PRIVILEGED_DEVICE_ABSOLUTE_HOURS}) and ${idleSince} > now() - make_interval(mins => ${PRIVILEGED_DEVICE_IDLE_MINUTES})`
  : sql`${deviceTokens.revokedAt} is null and ${idleSince} > now() - make_interval(days => ${DEVICE_TOKEN_IDLE_DAYS})`

export interface Pairing {
  /** Shown once, on the screen the person is already looking at. */
  code: string
  expiresAt: Date
}

/**
 * Begin pairing. Returns the code to read off the screen; the row holds only
 * its hash, so a database read cannot pair a phone.
 */
export type DeviceClient = 'mobile' | 'desktop'

/** Asks whether somebody must have passed a second factor right now (the host's privilege rule, decision 1874). */
export type PrivilegeCheck = (userId: string) => Promise<boolean>

/** The pairing's browser MFA time (`mfaVerifiedAt`) comes from the host's own session row, never from request data. */
export async function startPairing(
  institutionId: string,
  userId: string,
  deviceName?: string | null,
  mfaVerifiedAt?: Date | null,
): Promise<Pairing> {
  const code = pairingCode()
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS)

  return authDb.transaction(async (tx) => {
    // A pending pairing is replaced rather than accumulated: somebody who asks
    // twice because the first code scrolled away should not leave a live one.
    const replaced = await tx
      .delete(deviceTokens)
      .where(and(eq(deviceTokens.userId, userId), isNull(deviceTokens.lastUsedAt), sql`${deviceTokens.pairingHash} is not null`))
      .returning({ id: deviceTokens.id })

    const [row] = await tx
      .insert(deviceTokens)
      .values({
        institutionId,
        userId,
        tokenHash: `unclaimed:${sha256(code)}`,
        pairingHash: sha256(code),
        pairingExpiresAt: expiresAt,
        deviceName: deviceName ?? null,
        pairingMfaAt: mfaVerifiedAt ?? null,
      })
      .returning({ id: deviceTokens.id })

    // Who can reach the institution's data changes here (NEW-10). The device
    // name is the person's own label, so it stays off the trail.
    await audit(tx, {
      institutionId, actorId: userId, moduleId: 'core', action: 'device.pairing',
      entity: 'device_tokens', entityId: row!.id, reason: 'a phone pairing was started',
      detail: { deviceId: row!.id, replaced: replaced.length },
    })
    return { code, expiresAt }
  })
}

export interface ClaimedToken {
  token: string
  userId: string
  institutionId: string
}

/**
 * Redeem a pairing code for a device token.
 *
 * Unauthenticated by necessity -- the phone has no credential yet -- so it is
 * the one endpoint in the product where an attacker can guess. Eight characters
 * from a 32-symbol alphabet is 2^40, single use, ten minutes, and the claim
 * route allows ten attempts per address per fifteen minutes (decision 199).
 *
 * The row is locked while it is redeemed, so two phones racing with one code
 * cannot both be handed a token. Only a success is audited: auditing every
 * guess would let anyone grow the trail (the route rate-limits attempts).
 */
export async function claimPairing(
  code: string,
  deviceName?: string | null,
  client?: DeviceClient | null,
  privileged?: PrivilegeCheck,
): Promise<ClaimedToken | null> {
  if (client != null && client !== 'mobile' && client !== 'desktop') throw new Error('unknown device client')
  const hash = sha256(code.trim().toUpperCase())

  // The owner of the code is read first, without a lock, so the person is locked before the row (the order
  // an MFA reset uses too); every condition is read again under both locks.
  const [candidate] = await authDb.select({ userId: deviceTokens.userId }).from(deviceTokens).where(eq(deviceTokens.pairingHash, hash))
  if (!candidate) return null

  return authDb.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, candidate.userId)).for('share')
    const [row] = await tx
      .select()
      .from(deviceTokens)
      .where(eq(deviceTokens.pairingHash, hash))
      .for('no key update')
    if (!row || row.userId !== candidate.userId) return null

    if (!row.pairingExpiresAt || row.pairingExpiresAt.getTime() < Date.now()) {
      await tx.delete(deviceTokens).where(eq(deviceTokens.id, row.id))
      return null
    }
    // Somebody privileged when they claim must have started this code from a verified browser session. An
    // unverified code is spent: it is not left to be tried again.
    if (privileged && !row.pairingMfaAt && (await privileged(row.userId))) {
      await tx.delete(deviceTokens).where(eq(deviceTokens.id, row.id))
      return null
    }

    const token = randomBytes(32).toString('base64url')
    await tx
      .update(deviceTokens)
      .set({
        tokenHash: sha256(token),
        // Single use: the code is consumed by redeeming it.
        pairingHash: null,
        pairingExpiresAt: null,
        deviceName: deviceName ?? row.deviceName,
        client: client ?? null,
        // Lifetimes count from the moment the device holds a bearer, on the database clock.
        createdAt: sql`now()`,
        lastUsedAt: sql`now()`,
      })
      .where(eq(deviceTokens.id, row.id))

    await audit(tx, {
      institutionId: row.institutionId, actorId: row.userId, moduleId: 'core', action: 'device.paired',
      entity: 'device_tokens', entityId: row.id, reason: 'a phone was paired with a code',
      detail: { deviceId: row.id, ...(client ? { client } : {}), mfa: row.pairingMfaAt !== null },
    })
    return { token, userId: row.userId, institutionId: row.institutionId }
  })
}

/**
 * Resolve a bearer token to a user id, or null.
 *
 * Looks up by hash rather than scanning, so this is an index hit regardless of
 * how many devices exist. The constant-time compare afterwards is belt and
 * braces: the lookup already leaked nothing, because the hash is what was
 * indexed.
 */
export async function userForToken(token: string, privileged?: PrivilegeCheck): Promise<string | null> {
  if (!token || token.length < 20) return null
  const hash = sha256(token)

  const [candidate] = await authDb.select({ userId: deviceTokens.userId }).from(deviceTokens).where(eq(deviceTokens.tokenHash, hash))
  if (!candidate) return null
  // The privilege rule is asked now, every time; a failure to decide refuses the request (it rejects).
  const isPrivileged = privileged ? await privileged(candidate.userId) : false

  // One conditional write is the whole acceptance: hash, not revoked, and the lifetime for this person's privilege,
  // all on the database clock, and the use is recorded by the same statement.
  const [row] = await authDb
    .update(deviceTokens)
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(deviceTokens.tokenHash, hash), lifetime(isPrivileged)))
    .returning({ userId: deviceTokens.userId })
  return row?.userId ?? null
}

/** `privileged`: the person's current privilege, so the list marks the same budget the bearers are held to. */
export async function listDevices(userId: string, privileged = false) {
  return authDb
    .select({
      id: deviceTokens.id,
      deviceName: deviceTokens.deviceName,
      lastUsedAt: deviceTokens.lastUsedAt,
      revokedAt: deviceTokens.revokedAt,
      createdAt: deviceTokens.createdAt,
      pending: sql<boolean>`${deviceTokens.pairingHash} is not null`,
      expired: sql<boolean>`${deviceTokens.revokedAt} is null and ${deviceTokens.pairingHash} is null and not (${lifetime(privileged)})`,
    })
    .from(deviceTokens)
    .where(eq(deviceTokens.userId, userId))
    .orderBy(deviceTokens.createdAt)
}

/** Revoking is immediate and keeps the row, so "which phone was it" survives. */
export async function revokeDevice(userId: string, id: string): Promise<boolean> {
  return authDb.transaction(async (tx) => {
    const [row] = await tx
      .update(deviceTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(deviceTokens.id, id), eq(deviceTokens.userId, userId)))
      .returning({ id: deviceTokens.id, institutionId: deviceTokens.institutionId })
    if (!row) return false
    await audit(tx, {
      institutionId: row.institutionId, actorId: userId, moduleId: 'core', action: 'device.revoked',
      entity: 'device_tokens', entityId: row.id, reason: 'a phone was signed out',
      detail: { deviceId: row.id },
    })
    return true
  })
}

/**
 * Replace a live token with a new one (SEC-06, decision 200). The old token
 * stops working when this commits; a lost answer means pairing again.
 */
export async function rotateDeviceToken(token: string, privileged?: PrivilegeCheck): Promise<string | null> {
  if (!token || token.length < 20) return null
  const hash = sha256(token)
  const [candidate] = await authDb.select({ userId: deviceTokens.userId }).from(deviceTokens).where(eq(deviceTokens.tokenHash, hash))
  if (!candidate) return null
  const isPrivileged = privileged ? await privileged(candidate.userId) : false
  return authDb.transaction(async (tx) => {
    // The person first, then the bearer: the order an MFA reset uses. The policy is read again under the lock.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, candidate.userId)).for('share')
    const [row] = await tx
      .select({ id: deviceTokens.id, userId: deviceTokens.userId, institutionId: deviceTokens.institutionId })
      .from(deviceTokens)
      .where(and(eq(deviceTokens.tokenHash, hash), lifetime(isPrivileged)))
      .for('update')
    if (!row || row.userId !== candidate.userId) return null
    const next = randomBytes(32).toString('base64url')
    // created_at stays: a rotated bearer keeps the lifetime it started with.
    await tx.update(deviceTokens).set({ tokenHash: sha256(next), lastUsedAt: sql`now()` }).where(eq(deviceTokens.id, row.id))
    await audit(tx, {
      institutionId: row.institutionId, actorId: row.userId, moduleId: 'core', action: 'device.rotated',
      entity: 'device_tokens', entityId: row.id, reason: 'a phone replaced its token',
      detail: { deviceId: row.id },
    })
    return next
  })
}

/** The phone signing itself out: revoke the token it holds (SEC-06). */
export async function revokeDeviceToken(token: string): Promise<boolean> {
  if (!token || token.length < 20) return false
  return authDb.transaction(async (tx) => {
    const [row] = await tx
      .update(deviceTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(deviceTokens.tokenHash, sha256(token)), isNull(deviceTokens.revokedAt)))
      .returning({ id: deviceTokens.id, userId: deviceTokens.userId, institutionId: deviceTokens.institutionId })
    if (!row) return false
    await audit(tx, {
      institutionId: row.institutionId, actorId: row.userId, moduleId: 'core', action: 'device.revoked',
      entity: 'device_tokens', entityId: row.id, reason: 'a phone signed itself out',
      detail: { deviceId: row.id },
    })
    return true
  })
}
