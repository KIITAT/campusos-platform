import { authDb, corePool, institutions, users } from '../../packages/db/src/index'
import * as academic from '../../packages/modules/academic/api/index'
import { createFeeItem, issueInvoices } from '../../packages/modules/fees/api/index'
import { setSingleOfficer } from '../../packages/modules/finance/api/index'
import { validateLoadEnvironment } from './seed'

/**
 * Thirty thousand invoiced students for the fees chart datasets (P2-27 b1.33), in a tenant of its own (`load-fees`)
 * on the load database only. Follows `packages/modules/fees/scale.test.ts`: the population is inserted by SQL,
 * the invoices go through the real posting path.
 */
async function main() {
  try {
    validateLoadEnvironment(process.env)
    const students = Number(process.env.FEES_STUDENTS ?? 30_000)
    const [inst] = await authDb.insert(institutions).values({ slug: 'load-fees', name: 'Load Fees', allowedEmailDomains: ['load-fees.invalid'] }).returning({ id: institutions.id })
    const id = inst!.id
    const people = await authDb.insert(users).values([
      { email: 'adm@load-fees.invalid', institutionId: id, role: 'institution_admin', name: 'Adm' },
    ]).returning({ id: users.id })
    const admin = { id: people[0]!.id, email: 'adm@load-fees.invalid', role: 'institution_admin' as const, institutionId: id }
    const dept = await academic.createDepartment(admin, { code: 'cse', name: 'CSE' })
    const program = await academic.createProgram(admin, { departmentId: dept.id, code: 'btech', name: 'BTech', level: 'undergraduate', durationTerms: 8 })
    const term = await academic.createTerm(admin, { code: 'T1', name: 'Sem 1', startsOn: '2025-12-01', endsOn: '2026-03-31' })
    await authDb.$client.query(`insert into users (id, email, institution_id, role, name)
      select gen_random_uuid()::text, 'd' || g || '@load-fees.invalid', $1::uuid, 'student', 'Student ' || lpad(g::text, 5, '0') from generate_series(1, $2::int) g`, [id, students])
    await authDb.$client.query(`insert into academic_student_programs (institution_id, student_id, program_id, declared_on)
      select $1::uuid, u.id, $2::uuid, '2025-07-01' from users u where u.institution_id = $1::uuid and u.role = 'student'`, [id, program.id])
    await setSingleOfficer(admin as never, { enabled: true, reason: 'load fixture: one officer' })
    await createFeeItem(admin, { programId: program.id, termId: term.id, label: 'Tuition', amount: '45000' })
    const start = Date.now()
    const run = await issueInvoices(admin, { termId: term.id })
    process.stdout.write(`${JSON.stringify({ tenant: 'load-fees', students, issued: run.issued.length, seconds: Math.round((Date.now() - start) / 1000) })}\n`)
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    process.exitCode = 1
  } finally {
    await Promise.all([corePool.end(), authDb.$client.end()])
  }
}
void main()
