import { withTenant } from '@campusos/db'
import { settings } from '../schema'
import { auditReg, requireAdmin, type Actor, type Tx } from './common'
import { RegulatorError } from './errors'
import { settingsSchema } from './schemas'

export interface Settings {
  aisheCode: string | null
  udiseCode: string | null
  nirfId: string | null
  nadOrgCode: string | null
  orgName: string | null
  stateCode: string | null
}

const EMPTY: Settings = { aisheCode: null, udiseCode: null, nirfId: null, nadOrgCode: null, orgName: null, stateCode: null }

export async function getSettings(actor: Actor): Promise<Settings> {
  const tenant = requireAdmin(actor)
  return withTenant(tenant, async (tx) => {
    const [row] = await tx.select().from(settings)
    return row
      ? { aisheCode: row.aisheCode, udiseCode: row.udiseCode, nirfId: row.nirfId, nadOrgCode: row.nadOrgCode, orgName: row.orgName, stateCode: row.stateCode }
      : { ...EMPTY }
  })
}

/** Absent keys stay as they were; a blank clears one. */
export async function saveSettings(actor: Actor, input: unknown): Promise<Settings> {
  const tenant = requireAdmin(actor)
  const data = settingsSchema.parse(input)
  const set = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)) as Partial<Settings>
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .insert(settings)
      .values({ institutionId: tenant, ...set, updatedBy: actor.id })
      .onConflictDoUpdate({ target: settings.institutionId, set: { ...set, updatedBy: actor.id, updatedAt: new Date() } })
      .returning()
    await auditReg(tx, actor, tenant, 'settings.saved', 'regulator_settings', tenant, 'Saved the regulator codes', set)
    return { aisheCode: row!.aisheCode, udiseCode: row!.udiseCode, nirfId: row!.nirfId, nadOrgCode: row!.nadOrgCode, orgName: row!.orgName, stateCode: row!.stateCode }
  })
}

/** A return that needs a code the office has not entered answers 409 naming it (decision 2190). Row security scopes the read. */
export async function requireSetting(tx: Tx, key: keyof Settings, label: string): Promise<string> {
  const [row] = await tx.select().from(settings)
  const v = row?.[key] ?? null
  if (!v) throw new RegulatorError(409, 'regulator_settings_missing', `Enter the ${label} under Returns before building this.`)
  return v
}
