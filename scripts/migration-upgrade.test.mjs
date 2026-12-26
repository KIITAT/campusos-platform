import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { URL } from 'node:url'

/**
 * The P0-01, P0-02, P0-03, P0-04, P0-06, P0-08, P1-08b and P2-14 migrations applied as an upgrade, not only on a
 * fresh database.
 *
 * CI's fresh path runs core first and every module after it. An institution
 * upgrading runs the new core migrations on a database that already holds
 * every module's tables, and then the new module migrations. That order is
 * where a revoke, a trigger or a foreign-key rewrite that finds its target by
 * name would fail -- so it is run here: core to 0004 and every module file
 * that existed before, then the rest.
 *
 * The previous level also holds an audit trail in two institutions, because
 * P0-02's 0008 seals the rows it finds into their chains (AUD-01).
 */

const ROOT = resolve(import.meta.dirname, '..')
const MODULES = join(ROOT, 'packages', 'modules')
const require = createRequire(join(ROOT, 'packages', 'db', 'package.json'))
const pg = require('pg')
const { drizzle } = require('drizzle-orm/node-postgres')
const { migrate } = require('drizzle-orm/node-postgres/migrator')

/** The module files P0-01, P0-06, P0-07 and P0-08 added. Everything else is the previous level. */
const NEW_FILES = new Set([
  'finance/0023_ai_bank_match.sql',
  'learning/0000_learning.sql',
  'learning/0001_submissions.sql',
  'documents/0002_learning_files.sql',
  'learning/0002_training.sql',
  'learning/0003_files.sql',
  'learning/0004_material.sql',
  'fees/0006_money_outlives_the_person.sql',
  'fees/0007_idempotency_and_references.sql',
  'hr/0010_money_outlives_the_person.sql',
  'hr/0011_payroll_runs_whole.sql',
  'library/0002_loans_outlive_the_borrower.sql',
  'academic/0007_student_relations.sql',
  'academic/0008_gpa_policy.sql',
  'enrollment/0001_student_relations.sql',
  'mentoring/0001_student_relations.sql',
  'timetable/0001_solves_off_the_request.sql',
  'hr/0012_dpdp_subject.sql',
  'hr/0013_hr_about_anonymous_feedback.sql',
  'finance/0011_segregation_of_duties.sql',
  'enrollment/0002_dpdp_subject.sql',
  'notices/0002_dpdp_subject.sql',
  'parents/0002_dpdp_subject.sql',
  'academic/0009_dpdp_subject.sql',
  'admissions/0001_dpdp_subject.sql',
  'helpdesk/0001_dpdp_subject.sql',
  'placement/0001_dpdp_subject.sql',
  'alumni/0001_dpdp_subject.sql',
  'skills/0001_dpdp_subject.sql',
  'skills/0002_institution_delete.sql',
  'hostel/0002_dpdp_subject.sql',
  'attendance/0003_dpdp_subject.sql',
  'mentoring/0002_dpdp_subject.sql',
  'care/0001_dpdp_subject.sql',
  'academic/0010_apaar_and_consent.sql',
  'parents/0003_adult_confirmation.sql',
  'care/0002_minor_basis.sql',
  'care/0003_counsellor_confirmation.sql',
  'feedback/0001_response_floor.sql',
  'finance/0012_payroll_payables.sql',
  'hr/0014_statutory_pay.sql',
  'hr/0015_tds_estimator.sql',
  'notices/0003_retention.sql',
  'admissions/0002_retention.sql',
  'hr/0016_retention.sql',
  'hr/0017_documents_remittance.sql',
  'attendance/0004_retention.sql',
  'notices/0004_preferences.sql',
  'notices/0005_notification_email_opt_outs.sql',
  'parents/0004_guardians_of.sql',
  'finance/0014_gratuity_provision.sql',
  'hr/0018_gratuity_provision.sql',
  'finance/0015_gst_returns.sql',
  'finance/0016_tds_returns.sql',
  'crm/0000_crm.sql',
  'crm/0001_crm_odoo_features.sql',
  'projects/0000_projects.sql',
  'reports/0000_reports.sql',
  'finance/0018_reporting.sql',
  'finance/0021_pos_credit_settlement.sql',
  'finance/0022_reversal_index.sql',
  'fees/0008_reporting.sql',
  'fees/0009_void_bounce_receipts.sql',
  'fees/0010_upi_cheques_statement.sql',
  'fees/0011_structures_and_late_fees.sql',
  'hr/0019_reporting.sql',
  'academic/0011_school_classes_and_houses.sql',
  'attendance/0005_daily_register.sql',
  'academic/0012_student_category.sql',
  'academic/0013_school_promotion.sql',
  'admissions/0003_applicant_and_roll_numbers.sql',
  'academic/0014_record_search.sql',
  'fees/0013_record_search.sql',
  'library/0004_record_search.sql',
  'ceremonies/0001_transfer_certificates.sql',
  'documents/0000_document_store.sql',
  'charts/0000_chart_definitions.sql',
  'examinations/0008_issued_report_cards.sql',
  'fees/0014_charge_credit_notes_and_receipt_repairs.sql',
  'library/0005_library_sessions.sql',
  'hostel/0004_presence_and_curfew.sql',
  'hostel/0006_mess_room_requests.sql',
  'hostel/0008_mess_fixes.sql',
  'fees/0015_charge_credit_source_ref.sql',
  'hostel/0005_warden_portal.sql',
  'hostel/0007_maintenance_tickets.sql',
  'approvals/0000_approvals.sql',
  'fees/0016_workflow.sql',
  'finance/0020_workflow.sql',
  'hr/0020_workflow.sql',
  'chat/0000_chat.sql',
  'pos/0000_restaurant_pos.sql',
  'pos/0001_outlets_and_grants.sql',
  'pos/0002_pricing_customers.sql',
  'pos/0003_kitchen_display.sql',
  'pos/0004_table_ordering.sql',
  'pos/0005_inventory.sql',
  'pos/0006_offline_billing.sql',
  'pos/0007_series_skips.sql',
  'documents/0001_chat_attachments.sql',
  'chat/0001_attachments.sql',
  'enrollment/0004_credit_limits.sql',
  'academic/0015_exit_awards.sql',
  'regulator/0000_regulator.sql',
  'regulator/0001_nad_batches.sql',
  'examinations/0009_outcomes.sql',
  'meetings/0000_meeting_links.sql',
  'attendance/0006_daily_status.sql',
  'attendance/0007_register_submissions.sql',
  'fees/0017_offline_slip.sql',
  'fees/0018_gateway_clearing.sql',
  'payments/0000_payments.sql',
])
const NEW_CORE_FROM = 5

const url = process.env.MIGRATION_DATABASE_URL
const base = url ? decodeURIComponent(new URL(url).pathname.slice(1)) : ''
const DB = `${base}_upgrade`
const at = (name) => {
  const u = new URL(url)
  u.pathname = `/${name}`
  return u.toString()
}

async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

const dependsOn = (id) => {
  const match = readFileSync(join(MODULES, id, 'manifest.ts'), 'utf8').match(/dependsOn:\s*\[([^\]]*)\]/)
  return match ? [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
}
const ordered = (() => {
  const ids = readdirSync(MODULES).filter((d) => existsSync(join(MODULES, d, 'package.json'))).sort()
  const out = []
  const visit = (id) => {
    if (out.includes(id)) return
    for (const d of dependsOn(id)) if (ids.includes(d)) visit(d)
    out.push(id)
  }
  ids.forEach(visit)
  return out
})()

async function applyModules(client, which) {
  for (const id of ordered) {
    const dir = join(MODULES, id, 'migrations')
    if (!existsSync(dir)) continue
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      if (!which(`${id}/${file}`)) continue
      await client.query(readFileSync(join(dir, file), 'utf8').replaceAll('--> statement-breakpoint', ''))
    }
  }
}

async function migrateCore(client, upTo) {
  const folder = mkdtempSync(join(tmpdir(), 'campusos-core-'))
  try {
    cpSync(join(ROOT, 'packages', 'db', 'migrations'), folder, { recursive: true })
    const journal = JSON.parse(readFileSync(join(folder, 'meta', '_journal.json'), 'utf8'))
    for (const entry of journal.entries.filter((e) => e.idx > upTo)) rmSync(join(folder, `${entry.tag}.sql`))
    journal.entries = journal.entries.filter((e) => e.idx <= upTo)
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify(journal))
    await migrate(drizzle(client), { migrationsFolder: folder })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

before(async () => {
  if (!url) return
  await withClient(at('postgres'), async (c) => {
    await c.query(`drop database if exists "${DB}"`)
    await c.query(`create database "${DB}"`)
  })
  await withClient(at(DB), async (c) => {
    // The previous level...
    await migrateCore(c, NEW_CORE_FROM - 1)
    await applyModules(c, (f) => !NEW_FILES.has(f))
    // with the grants every earlier install ended with (docker/init.sql).
    await c.query('grant select, insert, update, delete on all tables in schema public to campusos_app')
    // An audit trail written before the chain existed: two rows share a
    // timestamp, so the (at, id) order is exercised, and the content is awkward.
    await c.query(`
      with i as (
        insert into institutions (slug, name) values ('upgrade-one', 'One'), ('upgrade-two', 'Two') returning id, slug
      )
      insert into audit_log (institution_id, actor_email, module_id, action, entity, entity_id, reason, detail, at)
      select i.id, v.email, 'core', v.action, 'x', v.n, v.reason, v.detail::jsonb, v.at::timestamptz
        from i join (values
          ('upgrade-one', 'legacy.1', '1', 'a@example.in', 'कारण', '{"ଅ": [1, 2], "big": 123456789012345678901234567890}', '2026-01-01T10:00:00.123456Z'),
          ('upgrade-one', 'legacy.2', '2', null, '', null, '2026-01-01T10:00:01Z'),
          ('upgrade-one', 'legacy.3', '3', null, 'same instant', '{"b": 1, "a": 1.50}', '2026-01-01T10:00:01Z'),
          ('upgrade-two', 'legacy.4', '4', 'b@example.in', 'other tenant', null, '2026-01-02T00:00:00Z')
        ) as v(slug, action, n, email, reason, detail, at) on v.slug = i.slug`)
    // Fees at the previous level (P1-03d): invoices issued before 0011 add what each asks for per due date.
    // u1: two instalments and an undated line, a student charge and a posted waiver; u2: an invoice issued
    // before a second line was added (the price list no longer matches it).
    const fee = await c.query(`insert into institutions (slug, name) values ('upgrade-fees', 'Fees') returning id`)
    const inst = fee.rows[0].id
    await c.query(`insert into users (id, institution_id, email, role, name) values
      ('upgrade-fees-u1', $1, 'u1@upgrade-fees.example', 'student', 'U1'), ('upgrade-fees-u2', $1, 'u2@upgrade-fees.example', 'student', 'U2'),
      ('upgrade-fees-u3', $1, 'u3@upgrade-fees.example', 'student', 'U3')`, [inst])
    const dept = (await c.query(`insert into academic_departments (institution_id, code, name) values ($1, 'cse', 'CSE') returning id`, [inst])).rows[0].id
    const prog = (await c.query(`insert into academic_programs (institution_id, department_id, code, name, level, duration_terms)
      values ($1, $2, 'btech', 'BTech', 'undergraduate', 8) returning id`, [inst, dept])).rows[0].id
    const term = (await c.query(`insert into academic_terms (institution_id, code, name, starts_on, ends_on)
      values ($1, 't1', 'Sem 1', '2026-07-01', '2027-02-28') returning id`, [inst])).rows[0].id
    await c.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on)
      values ($1, 'upgrade-fees-u1', $2, '2026-06-01'), ($1, 'upgrade-fees-u2', $2, '2026-06-01'), ($1, 'upgrade-fees-u3', $2, '2026-06-01')`, [inst, prog])
    const items = (await c.query(`insert into fee_items (institution_id, program_id, term_id, label, amount_paise, due_on) values
      ($1, $2, $3, 'Tuition I', 5000000, '2026-10-01T00:00:00Z'), ($1, $2, $3, 'Tuition II', 5000000, '2026-12-01T00:00:00Z'),
      ($1, $2, $3, 'Registration', 100000, null) returning id, label`, [inst, prog, term])).rows
    const t2 = items.find((r) => r.label === 'Tuition II').id
    await c.query(`insert into fee_student_charges (institution_id, student_id, term_id, label, amount_paise)
      values ($1, 'upgrade-fees-u1', $2, 'Fine', 20000)`, [inst, term])
    await c.query(`insert into fee_waivers (institution_id, student_id, fee_item_id, amount_paise, reason, posted_paise, postings)
      values ($1, 'upgrade-fees-u1', $2, 100000, 'hardship case', 100000, 1)`, [inst, t2])
    await c.query(`insert into fee_invoices (institution_id, student_id, term_id, charged_paise, issued_at) values
      ($1, 'upgrade-fees-u1', $2, 10120000, '2026-09-01T00:00:00Z'), ($1, 'upgrade-fees-u2', $2, 5000000, '2026-09-01T00:00:00Z')`, [inst, term])
    // ...then the upgrade, in the order an installation runs it.
    await migrateCore(c, Number.MAX_SAFE_INTEGER)
    const FEES_0011 = 'fees/0011_structures_and_late_fees.sql'
    await applyModules(c, (f) => NEW_FILES.has(f) && f !== FEES_0011)
    // u3: an invoice voided before 0011 (fees 0009 is applied, 0011 is not yet): it owes nothing from the day it was voided.
    await c.query(`insert into fee_invoices (institution_id, student_id, term_id, charged_paise, issued_at, voided_at, void_reason) values
      ($1, 'upgrade-fees-u3', $2, 10100000, '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', 'issued in error')`, [inst, term])
    await applyModules(c, (f) => f === FEES_0011)
  })
})

after(async () => {
  if (!url) return
  await withClient(at('postgres'), (c) => c.query(`drop database if exists "${DB}"`))
})

test('the P0-01 migrations apply as an upgrade over every module (DATA-03, AUD-01, SEC-05, DATA-09)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select count(*)::int from pg_extension where extname = 'btree_gist') as gist,
        (select count(*)::int from pg_trigger where tgrelid = 'audit_log'::regclass and not tgisinternal) as triggers,
        (select count(*)::int from pg_proc where proname in ('campusos_job_gate', 'campusos_end_sessions')) as gates,
        has_table_privilege('campusos_app', 'sessions', 'SELECT') as app_reads_sessions,
        has_table_privilege('campusos_app', 'audit_log', 'UPDATE') as app_updates_audit,
        (select count(*)::int
           from pg_constraint con
           join pg_class t on t.oid = con.conrelid
           join pg_attribute a on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
          where con.contype = 'f' and con.confdeltype = 'a'
            and ((t.relname like 'fee\\_%' and a.attname = 'student_id')
              or (t.relname like 'hr\\_%' and a.attname = 'staff_id' and t.relname in (
                    'hr_payslips', 'hr_salary_assignments', 'hr_pay_components', 'hr_salary_withholdings',
                    'hr_leave_encashments', 'hr_tax_elections', 'hr_separations'))
              or (t.relname = 'library_loans' and a.attname = 'borrower_id'))) as no_action`)
    assert.deepEqual(rows[0], {
      // P0-01's two guards, then P0-02's salt and seal.
      gist: 1, triggers: 4, gates: 2,
      app_reads_sessions: false, app_updates_audit: false,
      // fee_charge_credit_notes.student_id joined the fee ones (P1-03f).
      no_action: 17,
    })
  })
})

test('the upgrade seals the existing trail per institution, in (at, id) order, and keeps sealing after it (AUD-01)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const links = await c.query(`
      select i.slug, c.seq::int, a.action, a.salt is null as unsalted,
             c.prev_hash = coalesce(lag(c.hash) over (partition by c.institution_id order by c.seq),
                                    campusos_audit_genesis(c.institution_id::text)) as linked,
             c.hash = campusos_audit_hash(c.prev_hash, c.institution_id::text, c.seq, a.id, a.at, a.institution_id,
                        a.actor_id, a.module_id, a.action, a.entity, a.entity_id, a.actor_email, a.reason, a.detail, a.salt) as hashed
        from audit_chain c join audit_log a on a.id = c.audit_id join institutions i on i.id = c.institution_id
       where i.slug like 'upgrade-%'
       order by i.slug, c.seq`)
    const tie = await c.query(`
      select array_agg(action order by id) as by_id from audit_log where entity_id in ('2', '3') and action like 'legacy.%'`)
    assert.deepEqual(
      links.rows.map((r) => [r.slug, r.seq, r.action]),
      [['upgrade-one', 1, 'legacy.1'], ['upgrade-one', 2, tie.rows[0].by_id[0]], ['upgrade-one', 3, tie.rows[0].by_id[1]], ['upgrade-two', 1, 'legacy.4']],
    )
    assert.ok(links.rows.every((r) => r.unsalted && r.linked && r.hashed), 'every legacy row is linked and hashed, without a salt')

    // After the upgrade, a new row joins the end of its institution's chain.
    await c.query('begin')
    await c.query(`
      insert into audit_log (institution_id, module_id, action, entity, entity_id, reason)
      select id, 'core', 'after.upgrade', 'x', '5', 'new' from institutions where slug = 'upgrade-one'`)
    await c.query('commit')
    const next = await c.query(`
      select c.seq::int, a.salt is not null as salted from audit_chain c join audit_log a on a.id = c.audit_id
       where a.action = 'after.upgrade'`)
    assert.deepEqual(next.rows, [{ seq: 4, salted: true }])
  })
})

test('fees 0011 dates the invoices issued before it per instalment, or as one figure when the price list has moved (P1-03d)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`select student_id, cardinality(owed_at)::int as n, owed_at[1] = issued_at as at_issue, owed_dues[1] as dues, owed_at[2] = voided_at as at_void, owed_dues[2] as void_dues
      from fee_invoices where student_id like 'upgrade-fees-%' order by student_id`)
    assert.deepEqual(rows, [
      { student_id: 'upgrade-fees-u1', n: 1, at_issue: true, at_void: null, void_dues: null, dues: { '2026-10-01': 5000000, '2026-12-01': 4900000, undated: 120000 } },
      { student_id: 'upgrade-fees-u2', n: 1, at_issue: true, at_void: null, void_dues: null, dues: { undated: 5000000 } },
      { student_id: 'upgrade-fees-u3', n: 2, at_issue: true, at_void: true, void_dues: {}, dues: { '2026-10-01': 5000000, '2026-12-01': 5000000, undated: 100000 } },
    ])
  })
})

test('fees 0007 applies as an upgrade: the claim table under RLS, the reference index (ACC-18)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select relrowsecurity from pg_class where oid = 'fee_idempotency_keys'::regclass) as rls,
        (select count(*)::int from pg_policy where polrelid = 'fee_idempotency_keys'::regclass) as policies,
        (select count(*)::int from pg_constraint
          where conrelid = 'fee_idempotency_keys'::regclass and contype = 'f' and confdeltype = 'c') as cascades,
        (select indisunique from pg_index where indexrelid = 'fee_payments_reference'::regclass) as unique_reference`)
    assert.deepEqual(rows[0], { rls: true, policies: 1, cascades: 2, unique_reference: true })
  })
})

test('P0-03 applies as an upgrade: the relation views, readable by the app role only, through one function (SEC-07)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select array_agg(c.relname::text order by c.relname) from pg_class c
          where c.relnamespace = 'student_relations'::regnamespace and c.relkind = 'v') as views,
        (select bool_and(coalesce(c.reloptions, '{}') @> array['security_invoker=true']) from pg_class c
          where c.relnamespace = 'student_relations'::regnamespace and c.relkind = 'v') as invoker,
        (select bool_and(has_table_privilege('campusos_app', c.oid, 'SELECT')) from pg_class c
          where c.relnamespace = 'student_relations'::regnamespace and c.relkind = 'v') as app_reads,
        has_function_privilege('campusos_app', 'public.campusos_student_relation(text, text, text)', 'EXECUTE') as app_asks,
        has_function_privilege('public', 'public.campusos_student_relation(text, text, text)', 'EXECUTE') as public_asks,
        (select count(*)::int from information_schema.columns
          where table_name = 'academic_sections' and column_name = 'class_teacher_id') as class_teacher`)
    assert.deepEqual(rows[0], {
      views: ['academic_class_teacher', 'academic_hod', 'academic_teaches', 'enrollment_teaches', 'mentoring_mentor'],
      invoker: true, app_reads: true, app_asks: true, public_asks: false, class_teacher: 1,
    })
  })
})

test('P0-04 applies as an upgrade: the counter table and its definer function, callable by no role but the owner by default (SEC-02)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        to_regclass('public.rate_limit_counters') is not null as t,
        (select relrowsecurity from pg_class where oid = 'public.rate_limit_counters'::regclass) as rls,
        has_function_privilege('campusos_app', 'public.campusos_rate_limit(text,text,integer,integer)', 'EXECUTE') as app,
        has_function_privilege('public', 'public.campusos_rate_limit(text,text,integer,integer)', 'EXECUTE') as pub,
        has_table_privilege('campusos_app', 'public.rate_limit_counters', 'SELECT') as app_reads`)
    assert.deepEqual(rows[0], { t: true, rls: true, app: false, pub: false, app_reads: false })
  })
})

test('core 0012 applies as an upgrade: the subject schema and four functions, executable by the app role only (AUD-03, NEW-02)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const sigs = [
      'public.campusos_erasure_allows(text, jsonb, jsonb, text[])',
      'public.campusos_erase_subject(text)',
      'public.campusos_subject_about(text)',
      'public.campusos_forget_credentials(text)',
    ]
    const { rows } = await c.query(`
      select
        to_regnamespace('dpdp_subject') is not null as schema,
        has_schema_privilege('campusos_app', 'dpdp_subject', 'USAGE') as app_uses,
        has_schema_privilege('public', 'dpdp_subject', 'USAGE') as public_uses,
        (select array_agg(has_function_privilege('campusos_app', s, 'EXECUTE') order by s) from unnest($1::text[]) s) as app,
        (select array_agg(has_function_privilege('campusos_auth', s, 'EXECUTE') order by s) from unnest($1::text[]) s) as auth,
        (select array_agg(p.prosecdef order by s) from unnest($1::text[]) s join pg_proc p on p.oid = s::regprocedure) as definer`, [sigs])
    assert.deepEqual(rows[0], {
      schema: true, app_uses: true, public_uses: false,
      app: [true, true, true, true], auth: [false, false, false, false],
      // sorted by signature: erase_subject, erasure_allows, forget_credentials, subject_about
      definer: [false, false, true, false],
    })
  })
})

test('P0-11 applies as an upgrade: the readiness function, callable by the app role only (REL-02)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        has_function_privilege('campusos_app', 'public.campusos_readiness()', 'EXECUTE') as app,
        has_function_privilege('public', 'public.campusos_readiness()', 'EXECUTE') as pub,
        (select oldest_due_job_seconds >= 0 from campusos_readiness()) as answers`)
    assert.deepEqual(rows[0], { app: true, pub: false, answers: true })
  })
})

test('hr 0011 applies as an upgrade: arrears and settings under RLS, a payslip never negative (ACC-14, ACC-15)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select relrowsecurity from pg_class where oid = to_regclass('public.hr_payroll_arrears')) as arrears_rls,
        (select count(*)::int from pg_policy where polrelid = to_regclass('public.hr_payroll_arrears')) as arrears_policies,
        (select relrowsecurity from pg_class where oid = to_regclass('public.hr_payroll_settings')) as settings_rls,
        (select count(*)::int from pg_policy where polrelid = to_regclass('public.hr_payroll_settings')) as settings_policies,
        (select count(*)::int from pg_constraint where conname = 'hr_payslips_net_not_negative') as net_check,
        (select count(*)::int from information_schema.columns
          where table_name = 'hr_payroll_runs' and column_name = 'failures') as failures`)
    assert.deepEqual(rows[0], {
      arrears_rls: true, arrears_policies: 1, settings_rls: true, settings_policies: 1, net_check: 1, failures: 1,
    })
  })
})

test('academic 0008 applies as an upgrade: GPA rules under RLS (FUNC-03)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select relrowsecurity from pg_class where oid = to_regclass('public.academic_gpa_policies')) as rls,
        (select count(*)::int from pg_policy where polrelid = to_regclass('public.academic_gpa_policies')) as policies,
        (select count(*)::int from pg_indexes where indexname = 'academic_gpa_policies_from') as idx`)
    assert.deepEqual(rows[0], { rls: true, policies: 1, idx: 1 })
  })
})

test('academic 0011 and attendance 0005 apply as an upgrade: the school level, the house check, the daily register under RLS (P1-13a)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select count(*)::int from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'academic_program_level' and e.enumlabel = 'school') as school,
        (select count(*)::int from pg_constraint where conname = 'academic_student_profiles_house') as house,
        (select relrowsecurity from pg_class where oid = to_regclass('public.attendance_daily_marks')) as rls,
        (select count(*)::int from pg_policy where polrelid = to_regclass('public.attendance_daily_marks')) as policies`)
    assert.deepEqual(rows[0], { school: 1, house: 1, rls: true, policies: 1 })
  })
})

test('attendance 0006 adds the register status beside present, and refuses a state that contradicts it (KAN-22)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const col = await c.query("select is_nullable from information_schema.columns where table_name = 'attendance_daily_marks' and column_name = 'status'")
    assert.deepEqual(col.rows, [{ is_nullable: 'YES' }])
    const ok = await c.query("select count(*)::int as n from pg_constraint where conname = 'attendance_daily_marks_status'")
    assert.equal(ok.rows[0].n, 1)
  })
})

test('academic 0013 supplies the promotion date and school membership index after upgrade (NEW-167)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`select school_promoted_at from academic_sections limit 0`)
    assert.deepEqual(rows, [])
    const index = await c.query("select to_regclass('academic_school_member_one_section') is not null as installed")
    assert.equal(index.rows[0].installed, true)
  })
})

test('timetable 0001 applies as an upgrade: one solve per institution, a 120-second cap (REL-01)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select count(*)::int from pg_indexes where indexname = 'timetable_runs_one_solving') as idx,
        (select pg_get_constraintdef(oid) from pg_constraint where conname = 'timetable_settings_time') as cap`)
    assert.equal(rows[0].idx, 1)
    assert.match(rows[0].cap, /120/)
  })
})

test('finance 0011 applies as an upgrade: settings under RLS, two triggers, two functions (ACC-01)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows } = await c.query(`
      select
        (select relrowsecurity from pg_class where oid = to_regclass('public.finance_sod_settings')) as settings_rls,
        (select count(*)::int from pg_policy where polrelid = to_regclass('public.finance_sod_settings')) as settings_policies,
        (select count(*)::int from pg_trigger
          where tgname in ('finance_approvals_not_by_creator', 'finance_submit_not_by_creator_invoices',
                           'finance_submit_not_by_creator_payments', 'finance_submit_not_by_creator_journals')
            and not tgisinternal) as triggers,
        (select count(*)::int from pg_proc
          where proname in ('finance_single_officer', 'finance_doc_creator', 'finance_approval_not_by_creator',
                            'finance_submit_not_by_creator')) as functions`)
    assert.deepEqual(rows[0], { settings_rls: true, settings_policies: 1, triggers: 4, functions: 4 })
  })
})

test('notices 0005 scopes email opt-outs to the tenant and cascades on removal (UX-02)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    const { rows: [{ available }] } = await c.query("select to_regclass('notification_email_opt_outs') is not null as available")
    assert.equal(available, true, 'the Notices upgrade installs the email opt-out table')
    const { rows: [a, b] } = await c.query(`insert into institutions (slug, name)
      values ('upgrade-email-a', 'Email A'), ('upgrade-email-b', 'Email B') returning id`)
    const first = 'upgrade-email-first'
    const second = 'upgrade-email-second'
    await c.query(`insert into users (id, institution_id, email, role) values
      ($1, $2, 'first@upgrade-email.example', 'student'), ($3, $4, 'second@upgrade-email.example', 'student')`, [first, a.id, second, b.id])
    await c.query('grant select, insert, delete on notification_email_opt_outs to campusos_app')
    await c.query('insert into notification_email_opt_outs (institution_id, user_id) values ($1, $2)', [b.id, second])
    await c.query('begin')
    try {
      await c.query('set local role campusos_app')
      await c.query("select set_config('app.institution_id', $1, true)", [a.id])
      const grantPreference = (tenant, user) => c.query(`insert into notification_email_opt_outs (institution_id, user_id)
        values ($1, $2) on conflict do nothing`, [tenant, user])
      assert.equal((await c.query('select user_id from notification_email_opt_outs')).rowCount, 0)
      assert.equal((await grantPreference(a.id, first)).rowCount, 1)
      assert.equal((await grantPreference(a.id, first)).rowCount, 0)
      assert.deepEqual((await c.query('select user_id from notification_email_opt_outs')).rows, [{ user_id: first }])
      for (const [tenant, user] of [[b.id, second], [a.id, second]]) {
        await c.query('savepoint cross_tenant')
        await assert.rejects(grantPreference(tenant, user), { code: '42501' })
        await c.query('rollback to savepoint cross_tenant')
      }
      assert.equal((await c.query('delete from notification_email_opt_outs where user_id = $1', [second])).rowCount, 0)
      await c.query('commit')
    } catch (error) {
      await c.query('rollback')
      throw error
    }
    await c.query('delete from users where id = $1', [first])
    await c.query('delete from institutions where id = $1', [b.id])
    assert.equal((await c.query('select user_id from notification_email_opt_outs where user_id in ($1, $2)', [first, second])).rowCount, 0)
  })
})

test('examinations 0008 applies as an upgrade: issued versions survive grant replay, stay immutable and isolated (P1-13b.3)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    // The host replays its broad grants on every start; the row guard must still hold.
    await c.query('grant select, insert, update, delete on all tables in schema public to campusos_app')
    const [{ a, b }] = (await c.query(`
      with i as (insert into institutions (slug, name) values ('rcv-a', 'A'), ('rcv-b', 'B') returning id, slug)
      select (select id from i where slug = 'rcv-a') as a, (select id from i where slug = 'rcv-b') as b`)).rows
    const [{ id: student }] = (await c.query(
      "insert into users (id, email, institution_id, role, name) values (gen_random_uuid()::text, 'rcv@rcv-a.test', $1, 'student', 'Pupil') returning id", [a])).rows
    const term = '00000000-0000-4000-8000-000000000001'
    const section = '00000000-0000-4000-8000-000000000002'
    const payload = JSON.stringify({ format: 1, template: {}, templateRevision: 1, report: { attendance: { state: 'unavailable' } } })
    const insert = (inst, version, p = payload) => [
      'insert into exam_report_card_versions (institution_id, term_id, section_id, student_id, version, issued_at, payload) values ($1, $2, $3, $4, $5, now(), $6)',
      [inst, term, section, student, version, p],
    ]
    /** Run as the application role inside one institution; always rolled back unless asked. */
    const as = async (inst, fn, keep = false) => {
      await c.query('begin')
      try {
        await c.query('set local role campusos_app')
        await c.query("select set_config('app.institution_id', $1, true)", [inst])
        return await fn()
      } finally {
        await c.query(keep ? 'commit' : 'rollback')
      }
    }
    await as(a, () => c.query(...insert(a, 1)), true)
    assert.equal((await as(a, () => c.query('select count(*)::int as n from exam_report_card_versions'))).rows[0].n, 1)
    assert.equal((await as(b, () => c.query('select count(*)::int as n from exam_report_card_versions'))).rows[0].n, 0, 'another tenant sees nothing')
    await assert.rejects(as(b, () => c.query(...insert(a, 2))), /row-level security|immutable/)
    await assert.rejects(as(a, () => c.query(...insert(a, 1))), /duplicate key/)
    await assert.rejects(as(a, () => c.query(...insert(a, 2, null))), /immutable/, 'an issue carries its payload')
    await assert.rejects(as(a, () => c.query("update exam_report_card_versions set issued_at = now()")), /immutable/)
    await assert.rejects(as(a, () => c.query("update exam_report_card_versions set payload = null")), /immutable/, 'only the erasure of the pupil empties a payload')
    await assert.rejects(as(a, () => c.query('delete from exam_report_card_versions')), /immutable/)
    await assert.rejects(as(a, () => c.query('truncate exam_report_card_versions')), /permission denied/)
    assert.equal((await as(a, () => c.query('select count(*)::int as n from exam_report_card_versions'))).rows[0].n, 1)
    // A normal tenant teardown still works: the cascade is the one delete the guard lets through.
    await c.query('delete from institutions where id = $1', [a])
    assert.equal((await c.query('select count(*)::int as n from exam_report_card_versions')).rows[0].n, 0)
    await c.query('delete from institutions where id = $1', [b])
  })
})

test('hostel 0006 applies as an upgrade: the mess and request tables are isolated per institution, and erase and purge cover them (P2-22d, P2-22e)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  await withClient(at(DB), async (c) => {
    await c.query('grant select, insert, update, delete on all tables in schema public to campusos_app')
    const [{ a, b }] = (await c.query(`
      with i as (insert into institutions (slug, name) values ('mess-a', 'A'), ('mess-b', 'B') returning id, slug)
      select (select id from i where slug = 'mess-a') as a, (select id from i where slug = 'mess-b') as b`)).rows
    const [{ id: student }] = (await c.query(
      "insert into users (id, email, institution_id, role, name) values (gen_random_uuid()::text, 'm@mess-a.test', $1, 'student', 'Resident') returning id", [a])).rows
    const as = async (inst, fn, keep = false) => {
      await c.query('begin')
      try {
        await c.query('set local role campusos_app')
        await c.query("select set_config('app.institution_id', $1, true)", [inst])
        return await fn()
      } finally {
        await c.query(keep ? 'commit' : 'rollback')
      }
    }
    const [{ id: mess }] = (await as(a, () => c.query("insert into hostel_messes (institution_id, name) values ($1, 'Main') returning id", [a]), true)).rows
    await as(a, () => c.query("insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars, comment) values ($1, $2, $3, current_date, 'lunch', 3, 'Cold')", [a, student, mess]), true)
    assert.equal((await as(a, () => c.query('select count(*)::int as n from hostel_mess_ratings'))).rows[0].n, 1)
    for (const t of ['hostel_messes', 'hostel_mess_plans', 'hostel_mess_menu', 'hostel_mess_subscriptions', 'hostel_mess_rebates', 'hostel_mess_ratings', 'hostel_room_requests', 'hostel_condition_checks']) {
      assert.equal((await as(b, () => c.query(`select count(*)::int as n from ${t}`))).rows[0].n, 0, `${t}: another tenant sees nothing`)
    }
    await assert.rejects(as(b, () => c.query("insert into hostel_messes (institution_id, name) values ($1, 'Sneak')", [a])), /row-level security/)
    await assert.rejects(as(a, () => c.query("insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars) values ($1, $2, $3, current_date, 'lunch', 5)", [a, student, mess])), /duplicate key/)
    await assert.rejects(as(a, () => c.query("insert into hostel_mess_ratings (institution_id, student_id, mess_id, on_date, meal, stars) values ($1, $2, $3, current_date, 'dinner', 6)", [a, student, mess])), /check constraint/)
    // The erase function now blanks the comment; the purge function reports the new tables.
    const erased = (await c.query('select dpdp_subject.erase_hostel($1) as r', [student])).rows[0].r
    assert.equal(erased.hostel_mess_ratings, 1)
    assert.equal((await c.query('select comment from hostel_mess_ratings where student_id = $1', [student])).rows[0].comment, null)
    const purged = (await c.query('select dpdp_retention.purge_hostel($1) as r', [a])).rows[0].r
    assert.ok('hostel_mess_ratings' in purged && 'hostel_room_requests' in purged)
    // 0008 (NEW-360, NEW-362): plans of one student cannot overlap; a credit note's source is unique.
    const exclusion = (await c.query("select 1 from pg_constraint where conname = 'hostel_mess_subs_no_overlap' and contype = 'x'")).rowCount
    const sourceIndex = (await c.query("select 1 from pg_indexes where indexname = 'fee_charge_credit_notes_source_ref'")).rowCount
    assert.deepEqual([exclusion, sourceIndex], [1, 1])
    await c.query('delete from institutions where id in ($1, $2)', [a, b])
  })
})

// Role names belong to the whole server, so nothing else may use this server while this test runs.
test('a hub without the assistant\'s login upgrades, and can add the login later (P2-31)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  const hub = `${base}_no_ai`
  const server = (sql) => withClient(at('postgres'), (c) => c.query(sql))
  await server(`drop database if exists "${hub}"`)
  await server(`create database "${hub}"`)
  await server('alter role campusos_ai rename to campusos_ai_away')
  let away = true
  try {
    await withClient(at(hub), async (c) => {
      const one = async (sql) => (await c.query(sql)).rows[0]
      await c.query('grant usage on schema public to campusos_app')
      await c.query('alter default privileges in schema public grant select, insert, update, delete on tables to campusos_app')
      await migrateCore(c, Number.MAX_SAFE_INTEGER)
      await applyModules(c, () => true)
      const policies = async () => (await one("select count(*)::int as n from pg_policy where polname like 'campusos\\_ai\\_%'")).n
      assert.equal((await one('select public.campusos_ai_apply() as n')).n, -1)
      assert.equal(await policies(), 0)
      await c.query('begin')
      await c.query('set local role campusos_app')
      await c.query("select set_config('app.institution_id', gen_random_uuid()::text, true)")
      assert.equal((await one('select count(*)::int as n from users')).n, 0)
      await c.query('rollback')

      await server('alter role campusos_ai_away rename to campusos_ai')
      away = false
      const listed = (await one("select count(*)::int as n from ai_read_allowlist where to_regclass(format('public.%I', table_name)) is not null")).n
      assert.equal((await one('select public.campusos_ai_apply() as n')).n, listed)
      const after = await policies()
      assert.equal((await one('select public.campusos_ai_apply() as n')).n, listed)
      assert.equal(await policies(), after)
    })
  } finally {
    if (away) await server('alter role campusos_ai_away rename to campusos_ai')
    await server(`drop database if exists "${hub}" with (force)`)
  }
})

/** The statements in the head of a migration file: the comment lines indented by three spaces. */
const rollbackOf = (file) => readFileSync(join(ROOT, 'packages', 'db', 'migrations', file), 'utf8')
  .split(/\r?\n/).filter((l) => l.startsWith('--   ')).map((l) => l.slice(5)).join('\n')

test('the rollback text of the assistant\'s two core migrations runs, and migrate applies them again (P2-31)', { skip: !url && 'MIGRATION_DATABASE_URL is not set' }, async () => {
  const hub = `${base}_ai_back`
  const server = (sql) => withClient(at('postgres'), (c) => c.query(sql))
  await server(`drop database if exists "${hub}"`)
  await server(`create database "${hub}"`)
  try {
    await withClient(at(hub), async (c) => {
      const there = async () => (await c.query("select to_regclass('public.ai_read_allowlist') is not null as list, to_regclass('public.ai_proposals') is not null as proposals, (select count(*)::int from pg_policy where polname like 'campusos\\_ai\\_%') as policies")).rows[0]
      await c.query('grant usage on schema public to campusos_app')
      await migrateCore(c, Number.MAX_SAFE_INTEGER)
      const before = await there()
      // Newest first: a core row left behind would keep migrate from applying the two again.
      await c.query(rollbackOf('0030_institution_profile.sql'))
      await c.query(rollbackOf('0029_ai_proposals.sql'))
      await c.query(rollbackOf('0028_ai_actor.sql'))
      assert.deepEqual(await there(), { list: false, proposals: false, policies: 0 })
      await migrateCore(c, Number.MAX_SAFE_INTEGER)
      assert.deepEqual(await there(), before)
    })
  } finally {
    await server(`drop database if exists "${hub}" with (force)`)
  }
})
