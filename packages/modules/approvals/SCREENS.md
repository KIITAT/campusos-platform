# Approvals screens

| Page | Implemented workflow |
| --- | --- |
| `/m/approvals` | Inbox: what waits for the reader's decision, with step, waiting-since and due time (overdue flagged). The title opens the request; "Document" opens the document itself. |
| `/m/approvals/request?id=…` | One request: its step and what it is; Approve (optional note) and Refuse (reason required). Shows a note instead when it is not waiting for the reader. |
| `/m/approvals/rules` | Administrators: the rules (document, from amount, steps in order), remove a rule, set a rule with up to five steps (role, person or group; hours allowed; who to ask when overdue). |
| `/m/approvals/delegations` | Delegations given and received; revoke one; delegate to a colleague for up to 90 days (administrators may choose the person delegating). |

The framework has no per-row forms, so the inbox links to a request page that carries the decision forms.
