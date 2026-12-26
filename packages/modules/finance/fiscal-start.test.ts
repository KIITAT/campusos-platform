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
  postWithin,
  saveJournal,
  savePayment,
  setBudget,
  submitJournal,
  submitPayment,
  setSeries,
  updateSettings,
  closeFiscalYear,
  nextNumber,
  createItem,
  createParty,
  listInvoices,
  listRecurring,
  makeRecurring,
  runRecurring,
  saveInvoice,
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

// NEW-2640: today can have no year (a hand-made or wrong year overlaps where it would go without covering it). Only a
// posting may be refused for that.

const before = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)

/** Books whose year of today cannot be made: a year put in by hand overlaps it and ends yesterday, or begins tomorrow. */
async function noYearToday() {
  const c = await college()
  await loadIndiaPreset(c.admin)
  const past = c.today > c.april.startsOn
  const hand = past
    ? { startsOn: new Date(Date.parse(`${c.today}T00:00:00Z`) - 400 * 86_400_000).toISOString().slice(0, 10), endsOn: before(c.today) }
    : { startsOn: dayAfter(c.today), endsOn: c.april.endsOn }
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${c.id}, 'first', ${hand.startsOn}, ${hand.endsOn})`)
  return { ...c, hand: span(hand) }
}

test('the list of years and the Settings page open when today has no year (NEW-2640)', async () => {
  const c = await noYearToday()
  assert.deepEqual((await listFiscalYears(c.admin)).map(span), [c.hand])
  await settingsScreen(c.admin)
  // The control: a number dated today, which a posting takes, is still refused, and no year was made.
  await assert.rejects(withTenant(c.id, (tx) => nextNumber(tx, c.id, 'journal', c.today)), /no fiscal year covers/)
  assert.deepEqual(await rows(c.id), [c.hand])
})

test('the numbering of a series is saved when today has no year (NEW-2640)', async () => {
  const c = await noYearToday()
  await setSeries(c.admin, { docType: 'sales_invoice', prefix: 'S/{FYS}/' })
  await assert.rejects(setSeries(c.admin, { docType: 'sales_invoice', prefix: 'SALES/{FY}/' }), /16 characters/)
  assert.deepEqual(await rows(c.id), [c.hand])
})

test('one repeating invoice with no year does not hold back those that have one (NEW-2640)', async () => {
  const c = await college()
  await loadIndiaPreset(c.admin)
  await authDb.execute(sql`insert into finance_fiscal_years (institution_id, label, starts_on, ends_on) values (${c.id}, 'first', '2025-04-01', '2026-06-30')`)
  const party = await createParty(c.admin, { code: 'BUYER', name: 'Buyer', isCustomer: true })
  const item = await createItem(c.admin, { code: 'SERVICE', name: 'Service', nature: 'service' })
  const pattern = (await saveInvoice(c.admin, { kind: 'sales', partyId: party.id, postingDate: '2026-04-01', lines: [{ itemId: item.id, qty: '1', rate: '100' }], submit: true })) as { id: string }
  await makeRecurring(c.admin, { invoiceId: pattern.id, every: 'month', nextOn: '2026-05-01', autoSubmit: true })
  const out = await runRecurring(c.admin, { on: '2026-08-15' })
  assert.equal(out.raised, 2)
  assert.match(out.notice, /no fiscal year/)
  assert.deepEqual((await listRecurring(c.admin)).map((r) => r.nextOn), ['2026-07-01'])
  assert.equal((await listInvoices(c.admin, {})).rows.length, 3)
})

// NEW-2642: a first posting at the same moment as a save of the start month or the base currency.

/** Books with a chart and nothing posted, and one way to post into them. */
async function unposted() {
  const c = await college()
  await loadIndiaPreset(c.admin)
  const [bank, charges] = await withTenant(c.id, async (tx) => [await accountFor(tx, c.id, 'bank'), await accountFor(tx, c.id, 'bank_charges')])
  const entry = (ref: string) => ({
    postingDate: c.today, memo: 'Bank charges', sourceModule: 'finance', sourceRef: ref,
    lines: [{ accountId: charges, debitPaise: 100, creditPaise: 0 }, { accountId: bank, debitPaise: 0, creditPaise: 100 }],
  })
  // A voucher is submitted by someone other than its maker.
  const [u] = await authDb.insert(users).values({ email: `two@${c.id}.test`, institutionId: c.id, role: 'institution_admin', name: 'Two' }).returning({ id: users.id })
  const other: Actor = { ...c.admin, id: u!.id, email: `two@${c.id}.test` }
  return { ...c, other, bank, charges, entry }
}

/** Holds a save of the settings just before it commits, and gives back the way to let it go. */
async function heldSave(admin: Actor, change: object) {
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let taken!: () => void
  const locked = new Promise<void>((r) => (taken = r))
  // The save writes the audit log after everything else.
  const blocker = authDb.transaction(async (tx) => {
    await tx.execute(sql`lock table audit_log in exclusive mode`)
    taken()
    await held
  })
  await locked
  const saver = updateSettings(admin, change)
  await pause()
  return async () => {
    release()
    await Promise.all([blocker, saver])
  }
}

test('a save does not pass "nothing is posted" beside a first posting (NEW-2642)', async () => {
  const c = await unposted()
  let release!: () => void
  const held = new Promise<void>((r) => (release = r))
  let done!: () => void
  const written = new Promise<void>((r) => (done = r))
  const poster = withTenant(c.id, async (tx) => {
    await postWithin(tx, c.id, c.admin.id, c.entry('test:first'))
    done()
    await held
  })
  await written
  const saver = assert.rejects(updateSettings(c.admin, { fiscalYearStartMonth: 1 }), /fixed once anything is posted/)
  await pause()
  release()
  await poster
  await saver
})

for (const change of [{ baseCurrency: 'USD' }, { fiscalYearStartMonth: 1 }]) {
  test(`a first document waits for a save of ${Object.keys(change)[0]} and is made under what it left (NEW-2642)`, async () => {
    const c = await unposted()
    const voucher = (await saveJournal(c.admin, { postingDate: c.today, memo: 'Cash', lines: [{ accountId: c.bank, debit: '1' }, { accountId: c.charges, credit: '1' }] })) as { id: string }
    const finish = await heldSave(c.admin, change)
    let posted = 0
    const waiting = [postEntry(c.admin, c.entry('test:during')), submitJournal(c.other, { journalId: voucher.id })].map((p) => p.then((r) => (posted++, r)))
    try {
      await pause()
      assert.equal(posted, 0, 'posted beside the save, under what it was about to replace')
    } finally {
      await finish()
    }
    const [, journal] = (await Promise.all(waiting)) as { number?: string }[]
    const month = 'fiscalYearStartMonth' in change ? 1 : 4
    assert.ok(journal!.number!.startsWith(`JV/${fiscalBounds(month, c.today).short}/`), journal!.number)
  })
}

test('first postings and a save at the same moment: no deadlock, and the two agree (NEW-2642)', async () => {
  for (let round = 0; round < 5; round++) {
    const c = await unposted()
    const cash = await withTenant(c.id, (tx) => accountFor(tx, c.id, 'cash'))
    const posts = Array.from({ length: 4 }, async (_, i) => {
      const voucher = (await saveJournal(c.admin, { postingDate: c.today, memo: 'Cash', lines: [{ accountId: c.bank, debit: '1' }, { accountId: c.charges, credit: '1' }] })) as { id: string }
      await submitJournal(c.other, { journalId: voucher.id })
      await savePayment(c.admin, { kind: 'transfer', postingDate: c.today, accountId: c.bank, toAccountId: cash, amount: '1', submit: true })
      await postEntry(c.admin, c.entry(`test:${round}:${i}`))
    })
    const save = updateSettings(c.admin, { fiscalYearStartMonth: 1 }).then(() => 1, (e: { code?: string }) => {
      assert.equal(e.code, 'fiscal_year_fixed')
      return 4
    })
    const [month] = await Promise.all([save, ...posts])
    assert.deepEqual(await rows(c.id), [span(fiscalBounds(month, c.today))])
  }
})

test('once something is posted, a save never stands in the way of a posting (NEW-2642)', async () => {
  const c = await unposted()
  await postEntry(c.admin, c.entry('test:first'))
  const finish = await heldSave(c.admin, { legalName: 'Start College Trust' })
  try {
    await postEntry(c.admin, c.entry('test:second'))
  } finally {
    await finish()
  }
})

test('a save that moves the dates of a budget says so, and keeps the budget (NEW-2641)', async () => {
  const c = await college()
  const year = c.april.startYear
  await setBudget(c.admin, { year, costCenter: 'Computing', accountCode: '5100', amountPaise: 100_000 })
  assert.equal((await updateSettings(c.admin, { fiscalYearStartMonth: 4, legalName: 'Start College' })).notice, 'Settings saved.')
  const { notice } = await updateSettings(c.admin, { fiscalYearStartMonth: 1 })
  assert.match(notice, new RegExp(`budget for ${year} .*${year}-01-01 to ${year}-12-31`))
  const [left] = (await authDb.execute<{ n: number }>(sql`select count(*)::int as n from finance_budgets where institution_id = ${c.id}`)).rows
  assert.equal(Number(left!.n), 1)
  const bare = await college()
  assert.equal((await updateSettings(bare.admin, { fiscalYearStartMonth: 1 })).notice, 'Settings saved.')
})
