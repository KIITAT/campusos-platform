# Approvals

One inbox for every approval. The engine is in core (`@campusos/db/workflow`,
core migration 0023); this module is the screens, the API and the job over it.
It has no tables of its own and is always enabled, because acts such as
reopening a closed fiscal year or paying a held-back payslip need a place where
the second person decides.

## What it does

- **Inbox.** Everything waiting for the reader's decision, with the step, the
  deadline and whether it is overdue. Deciding from the page uses the request's
  stored fingerprint.
- **Rules.** For a document type and an amount threshold: one to five steps.
  A step names a role, a person, or an approver group (a view in schema
  `workflow_approver_sets`). A step can have a deadline (hours) and a role to
  ask when it is overdue.
- **Delegation.** Hand your approvals to a colleague for up to 90 days. They
  can act in your name for steps that name your role, account or approver
  group. The decision records both people. An audited delegation on another
  person's behalf requires a super admin.
- **Job `approvals.tick`** (every five minutes). Tells approvers a request
  waits, escalates overdue steps, tells the requester the outcome.

## How a module asks for an approval

Declare the document type in the module's own migration:

```sql
INSERT INTO workflow_doc_types (doc_type, module_id, label, mandatory, self_check)
VALUES ('fee_waiver', 'fees', 'Fee waiver', false, 'finance_single_officer')
ON CONFLICT (doc_type) DO UPDATE SET module_id = EXCLUDED.module_id, label = EXCLUDED.label,
  mandatory = EXCLUDED.mandatory, self_check = EXCLUDED.self_check;
```

Then, in the operation, inside its own transaction:

- **A one-shot act** (`gate`): `const g = await gate(tx, inst, actor, { docType, docId, amountPaise, payload, title, link })`.
  Not `g.go`: return `{ requested: true, requestId: g.requestId, notice }` and do nothing.
  `g.go`: do the act, then `markDone(tx, g.requestId)` when it is not null. The person
  calls the operation again with the same input after the approval.
- **A draft that is edited and submitted** (`openRequest`): call it on each save with the
  draft's fingerprint; at submit, `stateOf` says whether it is approved, and `markDone`
  spends it. Call `withdrawRequest` when the draft is deleted.
- `mandatory: true` means that with no rule configured one `institution_admin` step applies.
- `self_check` names a SQL function `(uuid) → boolean` (finance's single-officer mode). When
  it is true the creator may decide, and every use is audited as `sod.single_officer_used`.
  Each step still requires a distinct decision maker, including anyone represented by a delegate.
