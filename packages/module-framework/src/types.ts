import type { roleEnum } from '@campusos/db'
import type { ToolDef } from './ai-tools'
import type { ChartDataset } from './chart-datasets'

export type PricingModel =
  | 'included_in_base'
  | 'flat_monthly'
  | 'per_student_monthly'
  | 'not_priced_yet'

/**
 * Derived from the Postgres enum rather than re-declared, so adding a role in
 * one place and forgetting the other is a type error instead of a runtime
 * surprise in a nav filter.
 */
export type Role = (typeof roleEnum.enumValues)[number]

export interface ModuleManifest {
  aiTools?: readonly ToolDef[]
  /** Aggregate sources the Charts module may draw (P2-27 b1). Signed with the manifest. */
  chartDatasets?: readonly ChartDataset[]
  id: string
  name: string
  description: string
  version: string
  /** Core/bundled modules: always on, never checked against entitlements. */
  alwaysEnabled: boolean
  /** Hard requirement. Enabling this module without these is refused. */
  dependsOn: string[]
  /**
   * Optional integrations. A module lists a peer here when it can use it but
   * degrades gracefully without it -- e.g. hostel attendance reuses the
   * attendance module's sessions when enabled, and falls back to manual
   * check-in when not (spec phase 6).
   */
  softDependsOn?: string[]
  pricing: { model: PricingModel; priceINR: number | null }
  /**
   * Who sees the module in menus. With `routeRoles` set it governs nothing
   * else: each route names who may call it. Without (an archive built before
   * P0-03) the host also refuses every route to a role outside it.
   */
  rolesWithAccess: Role[]
  /** Every route declares `roles` and the host enforces them (decision 192). */
  routeRoles?: true
  navEntries: { label: string; href: string; roles: Role[] }[]
  apiBasePath: string
  /**
   * A module that keeps a reader's unread items says where. `route` is one of
   * its own GET routes answering `{ unread: number }` for the caller; `href`
   * is the page that lists them. The host's bell adds up every module that
   * declares one and links to the first with something waiting -- and shows
   * nothing at all when none is installed, rather than a bell that never rings.
   */
  notifications?: { route: string; href: string }
  /**
   * Presentation hints for the desktop client (P2-23, F2). Optional: absent,
   * nothing changes anywhere. `icon` is a short name, `accent` a #rrggbb
   * colour, `codes` quick-navigation codes, `queues` work queues (a link
   * inside this module's own screens).
   */
  desktop?: { icon?: string; accent?: string; codes?: string[]; queues?: { label: string; href: string }[] }
  /**
   * A module that keeps academic years or terms says where (P2-23, W5):
   * `route` is one of its own GET routes answering
   * `[{ id, label, current }]` for the caller. The host adds the answers to
   * `GET /api/v1/me`.
   */
  academicYears?: { route: string }
  /**
   * A module with documents waiting for the caller's approval says where
   * (P2-23, W9): `route` is one of its own GET routes answering
   * `{ items: [{ document, party, amountPaise, href, since }] }`; `href` is
   * the module's own approvals screen. The host merges every module's items.
   */
  approvals?: { route: string; href: string }
  /**
   * The records whose change history the host may serve (P2-23, W11): the
   * `entity` name as written in the audit log and the roles who may read that
   * record. An entity no module declares is never served. Never declare a
   * sensitive record (P1-08c) here: its reads must be logged first.
   */
  auditEntities?: { entity: string; roles: Role[] }[]
}

/** 403 body when a module is gated off. The UI turns this into an upsell. */
export interface ModuleDeniedPayload {
  moduleId: string
  name: string
  pricing: ModuleManifest['pricing']
}

/**
 * Students this actor has been verified to read on behalf of.
 *
 * A parent is not staff and is not the student, so every per-student read would
 * otherwise refuse them. Rather than teaching five modules what a parent is --
 * and what a *verified* parent is -- the Parent Portal resolves its own links
 * and hands the resulting ids down. A module then asks one question: "was this
 * caller vouched for, for this student".
 *
 * Deliberately not a role. Roles are what somebody is; this is what they have
 * been cleared to see, which is per-request and comes from a verified link.
 */
export interface ViewerScope {
  viewerOf?: string[]
}

export const viewsOnBehalf = (actor: ViewerScope, studentId: string): boolean =>
  actor.viewerOf?.includes(studentId) === true
