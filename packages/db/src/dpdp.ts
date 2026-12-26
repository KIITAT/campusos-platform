import { and, eq, isNull, sql } from 'drizzle-orm'
import { audit } from './audit'
import { authDb, db, withTenant } from './client'
import { EXPORT_POLICY, PARTLY_RETAINED, exportableRow, retentionBasis, type ExportRule } from './dpdp-policy'
import { consentGiven, GuardianConsentRequiredError, ageStatus } from './minors'
import { users } from './schema'

/**
 * Digital Personal Data Protection Act obligations, in one place.
 *
 * Three of them are mechanical and belong here rather than in any module:
 * recording consent, handing somebody a copy of what is held about them, and
 * erasing them on request.
 *
 * The interesting one is erasure. A college cannot simply delete a person: a
 * fee receipt, an examination mark and an attendance register are the
 * institution's own records with their own retention obligations, and several
 * are required by a regulator long after the student has left. So erasure here
 * is anonymisation -- the identifying fields go, the rows that reference them
 * stay and become unattributable. That is the lawful outcome and the honest
 * one; offering a "delete everything" button that quietly does not would be
 * worse than offering nothing.
 */

/** Bump when the privacy notice changes materially. Stored on each consent. */
export const CONSENT_VERSION = '2026-09-01'

export async function recordConsent(
  institutionId: string,
  userId: string,
  version = CONSENT_VERSION,
): Promise<void> {
  await withTenant(institutionId, async (tx) => {
    const [before] = await tx
      .select({ version: users.consentVersion, role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .for('no key update')
    if (!before) return
    // A student under 18 cannot give this consent; a guardian records it (DPDP Act s.9).
    if (before.role === 'student' && (await ageStatus(tx, userId)) !== 'adult') throw new GuardianConsentRequiredError()
    await tx
      .update(users)
      .set({ consentedAt: new Date(), consentVersion: version })
      .where(eq(users.id, userId))
    // Consent is evidence the institution may have to produce (NEW-10).
    await audit(tx, {
      institutionId, actorId: userId, moduleId: 'core', action: 'dpdp.consented',
      entity: 'users', entityId: userId, reason: 'the person agreed to the privacy notice',
      detail: { before: { version: before.version }, after: { version } },
    })
  })
}

/** Whether this person has agreed to the notice currently in force. */
export async function consentCurrent(
  institutionId: string,
  userId: string,
): Promise<boolean> {
  return withTenant(institutionId, async (tx) => {
    const [row] = await tx
      .select({ at: users.consentedAt, version: users.consentVersion, role: users.role })
      .from(users)
      .where(eq(users.id, userId))
    if (row?.role === 'student' && (await ageStatus(tx, userId)) !== 'adult') return consentGiven(tx, userId, 'privacy_notice')
    return row?.at !== null && row?.version === CONSENT_VERSION
  })
}

export interface ExportBundle {
  exportedAt: string
  subject: {
    id: string
    name: string | null
    email: string | null
    role: string
    joinedAt: string
    consentedAt: string | null
    consentVersion: string | null
    dateOfBirth: string | null
  }
  /** table -> rows, everything in this institution that names them. */
  records: Record<string, unknown[]>
}

/**
 * Everything held about one person, as JSON.
 *
 * Discovered from the catalogue rather than from a hand-written list: any
 * table with a column referencing `users.id` is found, so a module added next
 * year is not missed. Found is not the same as handed over, though: a table
 * is exported only as `EXPORT_POLICY` classifies it, and credentials never are
 * (SEC-01). An unclassified table is left out, and CI names it.
 */
/** References a module's dpdp_subject view answers for instead: whose row it is can differ from the column (NEW-2418). */
const ANSWERED_BY_VIEW: ReadonlySet<string> = new Set(['learn_enrolments.user_id'])

export async function exportSubject(
  institutionId: string,
  userId: string,
): Promise<ExportBundle> {
  // Inside the tenant transaction: `users` is RLS-scoped, so a plain read with
  // no institution set returns nothing at all rather than the wrong person.
  const [subject] = await withTenant(institutionId, (tx) =>
    tx.select().from(users).where(eq(users.id, userId)),
  )
  if (!subject) throw new Error('no such user in this institution')

  const columns = await db.execute<{ table_name: string; column_name: string }>(sql`
    select c.relname as table_name, a.attname as column_name
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
      join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any(con.conkey)
      join pg_class ref on ref.oid = con.confrelid
     where con.contype = 'f'
       and ref.relname = 'users'
       and c.relnamespace = 'public'::regnamespace
     order by 1, 2
  `)

  const records: Record<string, unknown[]> = {}
  const keep = (table: string, column: string, rows: Record<string, unknown>[]) => {
    if (rows.length > 0) records[`${table}.${column}`] = rows.map((row) => exportableRow(table, row))
  }
  const select = (rule: ExportRule) =>
    typeof rule === 'object' && 'only' in rule
      ? sql.join(rule.only.map((c) => sql.identifier(c)), sql`, `)
      : sql`*`
  const throughAuth = (rule: ExportRule) => typeof rule === 'object' && 'through' in rule

  const classified = columns.rows.filter(
    ({ table_name }) => table_name !== 'users' && (EXPORT_POLICY[table_name] ?? 'exclude') !== 'exclude',
  )
  await withTenant(institutionId, async (tx) => {
    for (const { table_name, column_name } of classified) {
      const rule = EXPORT_POLICY[table_name]!
      if (throughAuth(rule) || ANSWERED_BY_VIEW.has(`${table_name}.${column_name}`)) continue
      // Text a person deleted from someone else's message is that person's data, not the deleter's (NEW-995).
      const cols = table_name === 'chat_messages' && column_name === 'deleted_by'
        ? sql`id, conversation_id, created_at, edited_at, deleted_at`
        : select(rule)
      const rows = await tx.execute<Record<string, unknown>>(
        sql`select ${cols} from ${sql.identifier(table_name)}
             where ${sql.identifier(column_name)} = ${userId}`,
      )
      keep(table_name, column_name, rows.rows)
    }
    // Rows about the person that no foreign key to users reaches: each module
    // that has any declares a view in schema dpdp_subject (decision 220).
    const about = await tx.execute<{ view_name: string; source: string; row_data: Record<string, unknown> }>(
      sql`select view_name, source, row_data from public.campusos_subject_about(${userId})`,
    )
    for (const { view_name, source, row_data } of about.rows) {
      const rule = EXPORT_POLICY[source] ?? 'exclude'
      if (rule === 'exclude' || throughAuth(rule)) continue
      const row =
        typeof rule === 'object' && 'only' in rule
          ? Object.fromEntries(rule.only.map((c) => [c, row_data[c]]))
          : row_data
      ;(records[`about.${view_name}.${source}`] ??= []).push(exportableRow(source, row))
    }
  })
  // Tables with no row-level security, which only the auth role may read
  // (SEC-05): the institution is named explicitly instead.
  for (const { table_name, column_name } of classified) {
    const rule = EXPORT_POLICY[table_name]!
    if (!throughAuth(rule)) continue
    const rows = await authDb.execute<Record<string, unknown>>(
      sql`select ${select(rule)} from ${sql.identifier(table_name)}
           where ${sql.identifier(column_name)} = ${userId}
             and institution_id = ${institutionId}`,
    )
    keep(table_name, column_name, rows.rows)
  }

  return {
    exportedAt: new Date().toISOString(),
    subject: {
      id: subject.id,
      name: subject.name,
      email: subject.email,
      role: subject.role,
      joinedAt: subject.createdAt.toISOString(),
      consentedAt: subject.consentedAt?.toISOString() ?? null,
      consentVersion: subject.consentVersion,
      dateOfBirth: subject.dateOfBirth,
    },
    records,
  }
}

export interface ErasureResult {
  userId: string
  erasedAt: string
  /** Rows left in place, unattributable. Reported so the subject can be told. */
  retained: Record<string, number>
  /** Rows whose free text or contact data were overwritten (or deleted), by table. */
  redacted: Record<string, number>
  /** Sign-in material removed: sessions, accounts, phones, invitations. */
  credentials: Record<string, number>
  /** Why each retained table was kept (decision 221). */
  retainedBecause: Record<string, string>
}

/** Thrown when erasing a person would leave the institution with no administrator. */
export class LastAdministratorError extends Error {
  readonly status = 409
  readonly code = 'last_admin'
  constructor() {
    super('that is the only administrator; appoint another first')
  }
}

/**
 * Erase a person while leaving the institution's records standing.
 *
 * The email is replaced rather than nulled, because it is unique and a second
 * erasure would otherwise collide; the replacement is derived from the id, so
 * it is stable and obviously not an address. `emailVerified` is cleared so the
 * account cannot be signed into again. Then every module overwrites the
 * person's free text and contact data (schema dpdp_subject), and their
 * sign-in material goes, in the same transaction as the audit row that
 * records the counts (decisions 220 to 223).
 */
export async function eraseSubject(
  institutionId: string,
  userId: string,
  by: { actorId: string; actorEmail?: string | null; reason: string },
): Promise<ErasureResult> {
  if (by.reason.trim().length < 5) {
    throw new Error('erasure requires a reason')
  }

  const bundle = await exportSubject(institutionId, userId)
  let retained: Record<string, number> = Object.fromEntries(
    Object.entries(bundle.records).map(([k, v]) => [k, v.length]),
  )
  let retainedBecause: Record<string, string> = {}

  const erasedAt = new Date()
  let redacted: Record<string, number> = {}
  let credentials: Record<string, number> = {}
  await withTenant(institutionId, async (tx) => {
    const [target] = await tx.select({ role: users.role }).from(users).where(eq(users.id, userId))
    if (!target) throw new Error('no such user in this institution')
    if (target.role === 'institution_admin') {
      // The check and the erasure under the same locks, administrators in id
      // order before anything else (NEW-14, as keepAnAdministrator).
      const admins = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.institutionId, institutionId), eq(users.role, 'institution_admin'), isNull(users.erasedAt)))
        .orderBy(users.id)
        .for('no key update')
      if (admins.length === 1 && admins[0]!.id === userId) throw new LastAdministratorError()
    } else {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update')
    }

    await tx
      .update(users)
      .set({
        name: null,
        email: `erased+${userId}@invalid`,
        emailVerified: null,
        image: null,
        dateOfBirth: null,
        erasedAt,
      })
      .where(eq(users.id, userId))

    const r = await tx.execute<{ redacted: Record<string, number> }>(
      sql`select public.campusos_erase_subject(${userId}) as redacted`,
    )
    const c = await tx.execute<{ credentials: Record<string, number> }>(
      sql`select public.campusos_forget_credentials(${userId}) as credentials`,
    )
    redacted = r.rows[0]!.redacted
    credentials = c.rows[0]!.credentials

    // A table the erasure overwrote or deleted is not "kept" (NEW-32).
    const tableOf = (key: string) => {
      const parts = key.split('.')
      return parts[0] === 'about' ? parts[parts.length - 1]! : parts[0]!
    }
    retained = Object.fromEntries(Object.entries(retained).filter(([k]) => !(redacted[tableOf(k)]! > 0) || PARTLY_RETAINED.includes(tableOf(k))))

    // Class files are stored as documents but are not signed evidence: counted as what is really left, under their
    // own reason (NEW-2538). The bundle holds such a row only where the documents module is installed.
    const key = 'documents_files.subject_user_id'
    const classFiles = (bundle.records[key] ?? []).filter((row) => (row as { scope?: string }).scope === 'learning').length
    if (classFiles > 0) {
      const others = (retained[key] ?? 0) - classFiles
      if (others > 0) retained[key] = others
      else delete retained[key]
      const [left] = (await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from documents_files where subject_user_id = ${userId} and scope = 'learning'`,
      )).rows
      if (left!.n > 0) retained.learn_files = left!.n
    }
    retainedBecause = Object.fromEntries(Object.keys(retained).map((k) => [tableOf(k), retentionBasis(tableOf(k))]))

    // The audit row names the subject id, never the erased identity: it has to
    // prove the erasure happened without re-storing what was erased.
    await audit(tx, {
      institutionId,
      actorId: by.actorId,
      actorEmail: by.actorEmail ?? null,
      moduleId: 'core',
      action: 'dpdp.erased',
      entity: 'users',
      entityId: userId,
      reason: by.reason,
      detail: { retained, redacted, credentials },
    })
  })

  return { userId, erasedAt: erasedAt.toISOString(), retained, redacted, credentials, retainedBecause }
}
