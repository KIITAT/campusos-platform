import { writeFileSync } from 'node:fs'
import type { ZodType } from 'zod'
import { createDocument } from 'zod-openapi'
import {
  assignRoleSchema,
  consentStateSchema,
  documentChallengeSchema,
  posReceiptEmailSchema,
  createInstitutionSchema,
  eraseUserSchema,
  errorSchema,
  institutionSchema,
  meSchema,
  moduleDeniedSchema,
  toggleModuleSchema,
} from './schemas'

const json = (schema: ZodType) => ({ 'application/json': { schema } })

/**
 * The core contract: what the host answers before any plugin is installed.
 *
 * Modules used to be spread in here at build time, which was right when they
 * were workspace packages and wrong now that they arrive at runtime. The host
 * merges each installed plugin's fragment into this document when it is asked
 * for it, so what an institution sees describes what that institution actually
 * has -- not the union of everything that was ever written.
 */
export const coreDocument = createDocument({
  openapi: '3.1.0',
  info: {
    title: 'CampusOS API',
    version: '0.0.0',
    description:
      'Multi-tenant college ERP. Tenant is resolved from the request host; ' +
      'every tenant-scoped read is additionally enforced by Postgres RLS.',
  },
  paths: {
    '/api/v1/mobile/pages': {
      get: {
        summary: 'Authorized module-page catalog, mobile schema version and safe offline operations',
        responses: { '200': { description: 'Role- and entitlement-filtered page catalog' }, '401': { description: 'Sign in required' }, '403': { description: 'No institution' } },
      },
    },
    '/api/v1/mobile/page': {
      get: {
        summary: 'Render an authorized plugin page as serializable data, sections and record actions',
        parameters: [{ name: 'href', in: 'query', required: true, schema: { type: 'string', pattern: '^/m/' } }],
        responses: { '200': { description: 'Schema version 1 rendered page' }, '400': { description: 'Invalid page address' }, '401': { description: 'Sign in required' }, '403': { description: 'Role or entitlement denied' }, '404': { description: 'Unknown page or module' } },
      },
    },
    '/api/v1/me': {
      get: {
        summary: 'The signed-in user, their role, and the modules their institution has enabled',
        responses: {
          '200': { description: 'OK', content: json(meSchema) },
          '401': { description: 'Not signed in', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/me/jobs': {
      get: {
        summary: "The caller's own 50 newest background jobs: id, kind, status, attempts, dates and error code; never the payload or result",
        responses: { '200': { description: 'OK' }, '401': { description: 'Sign in required', content: json(errorSchema) } },
      },
    },
    '/api/v1/me/jobs/{id}/cancel': {
      post: {
        summary: "Cancel one of the caller's own queued jobs; any other job answers 404",
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Cancelled' }, '401': { description: 'Sign in required', content: json(errorSchema) }, '404': { description: 'Not a queued job of the caller', content: json(errorSchema) } },
      },
    },
    '/api/v1/approvals': {
      get: {
        summary: 'Documents waiting for the caller, merged from every module that declares an approvals route',
        responses: { '200': { description: '{ items, partial }' }, '401': { description: 'Sign in required', content: json(errorSchema) } },
      },
    },
    '/api/v1/search': {
      get: {
        summary: 'Global record search over the modules that offer a lookup: at most 12 hits per module, one shared rate bucket',
        parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', maxLength: 100 } }],
        responses: { '200': { description: '{ groups, partial, notice }' }, '400': { description: 'Unusable query', content: json(errorSchema) }, '401': { description: 'Sign in required', content: json(errorSchema) } },
      },
    },
    '/api/v1/audit': {
      get: {
        summary: "One record's change history (when, who, what), only for records a module declares and roles it names",
        parameters: [{ name: 'entity', in: 'query', required: true, schema: { type: 'string' } }, { name: 'id', in: 'query', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: '{ entries }' }, '401': { description: 'Sign in required', content: json(errorSchema) }, '404': { description: 'Not a record the caller may read', content: json(errorSchema) } },
      },
    },
    '/api/v1/institutions': {
      post: {
        summary: 'Create an institution (super_admin only)',
        requestBody: { content: json(createInstitutionSchema) },
        responses: {
          '201': { description: 'Created', content: json(institutionSchema) },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '409': { description: 'Slug or email domain already taken', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/users/role': {
      post: {
        summary: 'Approve a pending user and assign a role (institution_admin or super_admin)',
        requestBody: { content: json(assignRoleSchema) },
        responses: {
          '204': { description: 'Assigned' },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '404': { description: 'No such user in this institution', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/devices': {
      get: {
        summary: 'Devices paired to this account',
        responses: { '200': { description: 'OK' } },
      },
      post: {
        summary: 'Generate a pairing code for a phone',
        description:
          'Eight characters, ten minutes, single use. It exists so the long-lived device token ' +
          'never travels through a screenshot or a chat message.',
        responses: { '200': { description: 'A code, shown once' } },
      },
    },
    '/api/v1/devices/claim': {
      post: {
        summary: 'Exchange a pairing code for a device token',
        description:
          'The one unauthenticated endpoint that grants a credential -- the phone has none yet. ' +
          'A wrong, expired or malformed code returns the same 401, so guessing learns nothing. ' +
          'The token is then sent as `Authorization: Bearer`; everything downstream (the module ' +
          'gate, each operation’s own checks, RLS) is identical to a browser session, so the ' +
          'mobile client can never reach anything the web client cannot.' +
          ' Ten attempts per address per fifteen minutes.',
        responses: {
          '200': { description: 'A device token, shown once' },
          '401': { description: 'Not a valid code', content: json(errorSchema) },
          '429': { description: 'Too many attempts from this address; see Retry-After', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/devices/revoke': {
      post: {
        summary: 'Revoke a device immediately',
        responses: {
          '204': { description: 'Revoked' },
          '404': { description: 'No such device', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/devices/rotate': {
      post: {
        summary: 'Replace this phone’s device token',
        description: 'Bearer only. The old token stops working at once; the new one is shown once.',
        responses: {
          '200': { description: 'A new device token' },
          '401': { description: 'Not a live device token', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/devices/sign-out': {
      post: {
        summary: 'Revoke the device token this request carries',
        description: 'Bearer only. What a phone calls when its user signs out.',
        responses: {
          '204': { description: 'Revoked' },
          '401': { description: 'Not a live device token', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/me/consent': {
      get: {
        summary: 'Whether this person has agreed to the privacy notice in force',
        responses: {
          '200': { description: 'OK', content: json(consentStateSchema) },
          '401': { description: 'Not signed in', content: json(errorSchema) },
        },
      },
      post: {
        summary: 'Record consent to the notice currently in force',
        description:
          'The version shown is stored alongside, so "what did they agree to" has an answer ' +
          'after the notice is rewritten.',
        responses: { '204': { description: 'Recorded' } },
      },
    },
    '/api/v1/me/export': {
      get: {
        summary: 'Everything held about one person, as JSON',
        description:
          'Assembled by walking the foreign keys to `users`, so a module added next year is ' +
          'covered without anybody remembering to edit an export list.',
        responses: {
          '200': { description: 'OK' },
          '403': { description: 'Not yours to export', content: json(errorSchema) },
          '429': { description: 'Five exports per person per hour; see Retry-After', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/users/erase': {
      post: {
        summary: 'Erase a person, keeping the institution’s records',
        description:
          'Anonymisation, not deletion: a fee receipt, a mark and an attendance register are ' +
          'the institution’s own records with their own retention obligations. The identifying ' +
          'fields go and the rows that referenced them become unattributable. Refused for the ' +
          'last remaining administrator.',
        requestBody: { content: json(eraseUserSchema) },
        responses: {
          '200': { description: 'Erased' },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '409': { description: 'That is the only administrator', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/document-assent/challenge': {
      post: {
        summary: 'Mail the signed-in signer a one-time code for a Documents signing request',
        description:
          'A host route: the Documents module issues the code and keeps only a digest; this mails it to ' +
          'the current address of the signer. Same-origin browser requests with a session only. Answers with a fixed notice, never the code.',
        requestBody: { content: json(documentChallengeSchema) },
        responses: {
          '200': { description: 'Confirmation code sent' },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '409': { description: 'Request closed, expired, not yet downloaded, or too soon', content: json(errorSchema) },
          '429': { description: 'Too many attempts; see Retry-After', content: json(errorSchema) },
          '503': { description: 'Confirmation email is unavailable', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/pos/receipt-email': {
      post: {
        summary: 'E-mail a Restaurant POS receipt to the address given',
        description:
          'A host route: the POS module records the request and builds a plain-text receipt; this sends it over the ' +
          'existing mail configuration. Same-origin browser requests with a session only. Answers with a fixed notice, never the address.',
        requestBody: { content: json(posReceiptEmailSchema) },
        responses: {
          '200': { description: 'Receipt sent' },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '429': { description: 'Too many attempts; see Retry-After', content: json(errorSchema) },
          '503': { description: 'Receipt e-mail is unavailable', content: json(errorSchema) },
        },
      },
    },
    '/api/v1/modules/toggle': {
      post: {
        summary: 'Enable or disable a module for an institution (super_admin only)',
        requestBody: { content: json(toggleModuleSchema) },
        responses: {
          '204': { description: 'Toggled' },
          '403': { description: 'Forbidden', content: json(errorSchema) },
          '409': {
            description: 'Dependencies not enabled',
            content: json(errorSchema),
          },
        },
      },
    },

  },
  components: {
    schemas: {
      // Referenced so the shared 403 shape lands in the spec even though no
      // module route exists yet to return it.
      ModuleDenied: moduleDeniedSchema,
    },
  },
})

/**
 * Merge installed plugins' fragments into the core document.
 *
 * Called by the host per request rather than at build time, so what an
 * institution is served describes what that institution actually has -- not the
 * union of everything ever written. A plugin's paths are already validated to
 * sit under its own `apiBasePath`, so a collision here would mean two plugins
 * claiming one id, which the installer refuses earlier.
 */
export function documentWith(
  fragments: Record<string, unknown>[],
): ReturnType<typeof createDocument> {
  const paths = { ...coreDocument.paths }
  for (const fragment of fragments) Object.assign(paths, fragment)
  return { ...coreDocument, paths } as ReturnType<typeof createDocument>
}

// `tsx src/openapi.ts` regenerates the committed spec; CI fails on drift.
if (process.argv[1]?.endsWith('openapi.ts')) {
  const out = new URL('../openapi.json', import.meta.url)
  writeFileSync(out, JSON.stringify(coreDocument, null, 2) + '\n')
  console.log(`wrote ${out.pathname}`)
}
