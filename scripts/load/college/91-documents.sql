-- The signatures of 71-documents.sql: each carries the id of the audit row that sealed it, so they come after 90-finish.sql.
insert into documents_signatures (id, institution_id, document_id, request_id, signer_id, signed_at, method, intent_version, sha256)
  select a.id, a.institution_id, a.entity_id::uuid, (a.detail ->> 'requestId')::uuid, a.actor_id, (a.detail ->> 'signedAt')::timestamptz, a.detail ->> 'method', a.detail ->> 'intentVersion', a.detail ->> 'sha256' from audit_log a where a.institution_id = :inst and a.module_id = 'documents' and a.action = 'document.assented' order by a.at;
analyze documents_signatures;
