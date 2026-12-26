import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { like, sql } from 'drizzle-orm'
import { authDb, institutions, users, withTenant } from '@campusos/db'
import {
  accountFor,
  fiscalBounds,
  fiscalYearOf,
  listFiscalYears,
  loadIndiaPreset,
  localToday,
  postEntry,
  setSeries,
  updateSettings,
  closeFiscalYear,
  nextNumber,
  type Actor,
} from './api'
import { pages } from './pages'

/**
 * NEW-2565: a year made under the April default, before the institution chose its own start month, must not stay
 * once the month changes: it covers part of the right year and every date in the rest is refused.
 */

let n = 0
const SLUG = 'fin-start-'

after(async () => {
  await authDb.delete(institutions).where(like(institutions.slug, `${SLUG}%`))
})

async function college() {
  const tag = `${SLUG}${++n}`
  const [i] = await authDb.insert(institutions).values({ slug: tag, name: 'Start College', allowedEmailDomains: [`${tag}.test`] }).returning({ id: institutions.id })
  const id = i!.id
  const [u] = await authDb.insert(users).values({ email: `adm@${tag}.test`, institutionId: id, role: 'institution_admin', name: 'Adm' }).returning({ id: users.id })
  const admin: Actor = { id: u!.id, email: `adm@${tag}.test`, role: 'institution_admin', institutionId: id }
  const today = await withTenant(id, (tx) => localToday(tx, id))
  return { id, admin, today, april: fiscalBounds(4, today) }
}

const rows = async (id: string) =>
  (await authDb.execute<{ span: string }>(sql`select starts_on::text || '..' || ends_on::text as span from finance_fiscal_years where institution_id = ${id} order by starts_on`))
    .rows.map((r) => r.span)
const span = (b: { startsOn: string; endsOn: string }) => `${b.startsOn}..${b.endsOn}`
const yearOf = (id: string, day: string) => withTenant(id, (tx) => fiscalYearOf(tx, id, day))
const dayAfter = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

/** Every month of the April year today is in, and of the years around it, belongs to the year of the chosen month. */
async function everyMonthCovered(c: { id: string; april: { startYear: number } }, month: number) {
  for (let y = c.april.startYear - 1; y <= c.april.startYear + 1; y++) {
    for (let m = 1; m <= 12; m++) {
      const day = `${y}-${String(m).padStart(2, '0')}-15`
      assert.equal(span(await yearOf(c.id, day)), span(fiscalBounds(month, day)), day)
    }
  }
}

for (const month of [1, 7]) {
  for (const opened of [true, false]) {
    test(`start month ${month}, Settings ${opened ? 'opened' : 'not opened'} first: no April year stays (NEW-2565)`, async () => {
      const c = await college()
      if (opened) {
        await listFiscalYears(c.admin)
        assert.deepEqual(await rows(c.id), [span(c.april)])
      }
      await updateSettings(c.admin, { fiscalYearStartMonth: month })
      assert.deepEqual(await rows(c.id), [])
      const now = fiscalBounds(month, c.today)
      assert.ok((await listFiscalYears(c.admin)).some((y) => span(y) === span(now)))
      // Settings lists the year of today, so this is it opening on the first day of the next one.
      assert.equal((await yearOf(c.id, dayAfter(now.endsOn))).startsOn, dayAfter(now.endsOn))
      await everyMonthCovered(c, month)
    })
  }
}

test('a year made by numbering a series, before anything is posted, goes too', async () => {
  const c = await college()
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'S/{FYS}/' })
  assert.deepEqual(await rows(c.id), [span(c.april)])
  await updateSettings(c.admin, { fiscalYearStartMonth: 1 })
  assert.deepEqual(await rows(c.id), [])
})

test('a long first year put in by hand stays', async () => {
  const c = await college()
  const y = c.april.startYear
  const hand = { startsOn: `${y - 2}-01-01`, endsOn: `${y - 1}-03-31` }
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${c.id}, 'first', ${hand.startsOn}, ${hand.endsOn})`)
  await listFiscalYears(c.admin)
  await updateSettings(c.admin, { fiscalYearStartMonth: 1 })
  assert.deepEqual(await rows(c.id), [span(hand)])
  assert.equal(span(await yearOf(c.id, c.today)), span(fiscalBounds(1, c.today)))
})

test('saving the same month again, or other settings, removes nothing', async () => {
  const c = await college()
  await listFiscalYears(c.admin)
  await updateSettings(c.admin, { fiscalYearStartMonth: 4, legalName: 'Start College' })
  await updateSettings(c.admin, { legalName: 'Start College Trust' })
  assert.deepEqual(await rows(c.id), [span(c.april)])
})

test('after one posting the month is fixed and the year stays', async () => {
  const c = await college()
  await loadIndiaPreset(c.admin)
  const [bank, charges] = await withTenant(c.id, async (tx) => [await accountFor(tx, c.id, 'bank'), await accountFor(tx, c.id, 'bank_charges')])
  await listFiscalYears(c.admin)
  await postEntry(c.admin, {
    postingDate: c.today, memo: 'Bank charges', sourceModule: 'finance', sourceRef: 'test:first',
    lines: [{ accountId: charges, debitPaise: 100, creditPaise: 0 }, { accountId: bank, debitPaise: 0, creditPaise: 100 }],
  })
  await assert.rejects(updateSettings(c.admin, { fiscalYearStartMonth: 1 }), /fixed once anything is posted/)
  assert.deepEqual(await rows(c.id), [span(c.april)])
})

const pause = () => new Promise((r) => setTimeout(r, 750))

test('one person opens Settings while another changes the month: no April year stays', async () => {
  const c = await college()
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let made!: () => void
  const written = new Promise<void>((r) => (made = r))
  const opener = withTenant(c.id, async (tx) => {
    await fiscalYearOf(tx, c.id, c.today)
    made()
    await held
  })
  await written
  const saver = updateSettings(c.admin, { fiscalYearStartMonth: 1 })
  await pause()
  release()
  await Promise.all([opener, saver])
  assert.deepEqual(await rows(c.id), [])
})

test('a year asked for while the month is being changed is made under the new month', async () => {
  const c = await college()
  await listFiscalYears(c.admin)
  // Holds the save just before it commits: it writes the audit log after everything else.
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let taken!: () => void
  const locked = new Promise<void>((r) => (taken = r))
  const blocker = authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table audit_log in exclusive mode`)
    taken()
    await held
  })
  await locked
  const saver = updateSettings(c.admin, { fiscalYearStartMonth: 1 })
  await pause()
  const later = `${c.april.startYear + 2}-06-15`
  const opener = yearOf(c.id, later)
  await pause()
  release()
  await Promise.all([blocker, saver])
  assert.equal(span(await opener), span(fiscalBounds(1, later)))
  assert.deepEqual(await rows(c.id), [span(fiscalBounds(1, later))])
})

test('two people change the month at once: what is left agrees with the month that won', async () => {
  const c = await college()
  await listFiscalYears(c.admin)
  await Promise.all([updateSettings(c.admin, { fiscalYearStartMonth: 1 }), updateSettings(c.admin, { fiscalYearStartMonth: 7 })])
  assert.deepEqual(await rows(c.id), [])
  const [s] = (await authDb.execute<{ m: number }>(sql`select fiscal_year_start_month as m from finance_settings where institution_id = ${c.id}`)).rows
  await listFiscalYears(c.admin)
  assert.deepEqual(await rows(c.id), [span(fiscalBounds(Number(s!.m), c.today))])
})

// NEW-2566, NEW-2567: what the years list and the close do beside a year put in by hand.

/** Books with a year put in by hand and one bank charge on `entry`. */
async function handMade(label: string, startsOn: string, endsOn: string, entry: string) {
  const c = await college()
  await loadIndiaPreset(c.admin)
  const [bank, charges] = await withTenant(c.id, async (tx) => [await accountFor(tx, c.id, 'bank'), await accountFor(tx, c.id, 'bank_charges')])
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${c.id}, ${label}, ${startsOn}, ${endsOn})`)
  await postEntry(c.admin, {
    postingDate: entry, memo: 'Bank charges', sourceModule: 'finance', sourceRef: 'test:hand',
    lines: [{ accountId: charges, debitPaise: 100, creditPaise: 0 }, { accountId: bank, debitPaise: 0, creditPaise: 100 }],
  })
  return c
}

const settingsScreen = async (actor: Actor) => {
  const page = pages.find((p) => p.path === '/settings')!
  const data = await page.load(actor, new Request('https://college.test/m/finance/settings'))
  return { data, sections: page.sections(data) }
}
const statuses = async (id: string) =>
  (await authDb.execute<{ year: string }>(sql`select starts_on::text || ' ' || status as year from finance_fiscal_years where institution_id = ${id} and starts_on < '2026-04-01' order by starts_on`))
    .rows.map((r) => r.year)

test('a year that would overlap a hand-made one is not offered (NEW-2566)', async () => {
  const c = await handMade('first', '2024-02-01', '2025-03-31', '2023-06-15')
  const years = await listFiscalYears(c.admin)
  assert.deepEqual(years.filter((y) => y.startsOn < '2026-04-01').map(span), ['2024-02-01..2025-03-31'])
})

test('a hand-made year with the name of another does not take its place (NEW-2567)', async () => {
  const c = await handMade('2024-25', '2025-04-01', '2026-03-31', '2024-06-15')
  const listed = await listFiscalYears(c.admin)
  const offered = listed.find((y) => y.startsOn === '2024-04-01')!
  assert.notEqual(offered.label, '2024-25')
  assert.equal(new Set(listed.map((y) => y.label)).size, listed.length)
  const { data } = await settingsScreen(c.admin)
  assert.ok((data.openYears as { value: string; label: string }[]).some((o) => o.value === '2024-04-01' && o.label === offered.label))
  await closeFiscalYear(c.admin, { startsOn: '2024-04-01' })
  assert.deepEqual(await statuses(c.id), ['2024-04-01 closed', '2025-04-01 open'])
  // The name alone still closes, for a caller that sends only that.
  await closeFiscalYear(c.admin, { label: '2024-25' })
  assert.deepEqual(await statuses(c.id), ['2024-04-01 closed', '2025-04-01 closed'])
  await assert.rejects(closeFiscalYear(c.admin, {}), /label|startsOn/)
})

test('entries that no fiscal year can cover are named on the Settings page (NEW-2567)', async () => {
  const note = (sections: { kind: string; text?: string }[]) => sections.filter((s) => s.kind === 'note' && s.text!.includes('outside every fiscal year')).map((s) => s.text!)
  const c = await handMade('first', '2024-02-01', '2025-03-31', '2023-06-15')
  const { sections } = await settingsScreen(c.admin)
  assert.equal(note(sections).length, 1)
  assert.match(note(sections)[0]!, /2023-06-15/)
  const clean = await handMade('first', '2024-04-01', '2025-03-31', '2024-06-15')
  assert.deepEqual(note((await settingsScreen(clean.admin)).sections), [])
})

test('the name a made year takes can go into an invoice number (GST Rule 46)', async () => {
  const c = await handMade('2024-25', '2025-04-01', '2026-03-31', '2024-06-15')
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: '{FY}/' })
  const number = await withTenant(c.id, (tx) => nextNumber(tx, c.id, 'sales_invoice', '2024-06-15'))
  assert.match(number, /^[A-Za-z0-9/-]{1,16}$/)
})
