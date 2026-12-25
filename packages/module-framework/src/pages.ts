import type { Role } from './types'
import type { PluginActor } from './plugin'

/**
 * How a plugin describes its screens.
 *
 * The obvious approach -- a plugin ships React components and the host renders
 * them -- does not survive contact with the problem. React would have to be
 * shared across a runtime `import()` of a file the bundler never saw, and
 * Tailwind generates CSS by scanning source at build time, so any class name
 * that existed only inside a plugin would have no styles. Both are solvable
 * with enough machinery, and the machinery would be the largest thing in this
 * codebase.
 *
 * So a plugin declares *what* its screens contain and the host decides how they
 * look. Tables, forms and notes, over data the plugin loaded. The host renders
 * them with its own components, which means a plugin nobody has seen yet gets a
 * usable interface for free, every screen in the product looks the same, and a
 * design change lands everywhere at once.
 *
 * The cost is honest and worth naming: a plugin cannot draw something the host
 * has no vocabulary for. When one genuinely needs to, the answer is to add a
 * section kind here -- a deliberate, reviewed widening of the contract -- rather
 * than to hand plugins a blank canvas.
 */

export type CellKind =
  | 'text'
  | 'code'   // monospace: an accession number, a receipt number, a short id
  | 'money'  // integer paise, formatted by the host in the reader's locale
  | 'date'   // an ISO string, shown as a date
  | 'when'   // an ISO string, shown as a date and time
  | 'days'   // a whole number of days
  | 'bool'
  | 'status' // a lifecycle word -- draft, open, paid, cancelled -- shown as a coloured badge

export interface PluginColumn {
  key: string
  label: string
  kind?: CellKind
  /** The row key a CSV export writes instead of `key`, when `key` holds display text: the plain amount behind a formatted one. */
  exportKey?: string
  /**
   * A row template for a link, `{key}` substituted from the row:
   * `/m/fees/student?studentId={studentId}`. Absent means plain text.
   */
  href?: string
  /** Rendered in a warning colour when this row's named field is truthy. */
  alertWhen?: string
  /**
   * A row key holding a depth -- 0, 1, 2 -- by which this cell is indented:
   * the account under its group in a chart, a line under its heading in a
   * balance sheet. A tree read as a table, without becoming a new section kind.
   */
  indent?: string
}

export interface PluginTable {
  kind: 'table'
  title?: string
  /**
   * `register` asks a client with room for it to draw the table densely, as
   * an accountant's register (P2-23, F1). The web portal ignores it.
   */
  variant?: 'register'
  /** Headings spanning several columns, for a register: each names the column keys it covers, in order. */
  groups?: { label: string; keys: string[] }[]
  note?: string
  /** Key into the page's loaded data; must be an array. */
  rows: string
  columns: PluginColumn[]
  empty?: string
  /**
   * Rows shown before "more". Without `paging`, the host pages, searches and
   * sorts a table itself over the rows the page loaded, so this is only the
   * first screenful; with `paging`, it is the default page size the loader
   * used. Default 20.
   */
  pageSize?: number
  /**
   * Row checkboxes, and what to do with the ticked ones. Posts `{ [field]:
   * [ids...] }` plus any extra fields to a route of the module, like a form.
   * Absent means no checkboxes: a box that does nothing is clutter.
   */
  bulk?: PluginBulkAction[]
  /** A row key that, when truthy, sets that row in bold: a group, a subtotal. */
  emphasis?: string
  /**
   * A data key holding one row shown beneath the table, outside the filter and
   * the paging: the totals of a trial balance, the sum of an invoice.
   */
  footer?: string
  /**
   * The rows' order is the meaning -- a statement, a tree, a ledger with its
   * running balance -- so the table offers no sort and no filter.
   */
  fixedOrder?: boolean
  /**
   * The host offers no "Export CSV" for this table and refuses the export route: the module has its own audited,
   * rate-limited export (chat's review page, NEW-1011).
   */
  noExport?: boolean
  /**
   * The rows were paged by the server (DATA-01): the host shows them as
   * loaded -- no filter, sort or cut of its own -- and offers "next page"
   * from `data[paging.data]`, a `PageInfo`. `sorts` are the column keys
   * whose headers become sort links. Search and sort parameters are the
   * table's rows key plus `.q`, `.sort`, `.dir`, `.n`, `.after`.
   */
  paging?: { data: string; sorts: string[] }
}

export interface PluginBulkAction {
  label: string
  path: string
  /** The row key holding each row's id. */
  idKey: string
  /** The body field the ids are sent as. Default `ids`. */
  field?: string
  /** Asked for alongside, e.g. a reason. Rendered inline beside the button. */
  fields?: PluginField[]
  roles?: Role[]
  tone?: 'danger'
}

export type FieldKind =
  | 'text'
  | 'number'
  | 'date'
  | 'datetime' // a wall-clock date and time, sent without a zone: the module reads it in its own
  | 'money'
  | 'textarea'
  | 'select'
  | 'checkbox'
  | 'hidden'
  | 'radio'      // one of the options, all shown: a question with one answer
  | 'checkboxes' // any of the options, posted as a list: a question with several
  | 'file'       // one file, posted as `{ name, type, size, base64 }`: read it with readUpload
  | 'lines'      // a grid of rows, each the `columns` fields: an invoice's items, a voucher's lines

export interface PluginField {
  name: string
  label: string
  kind?: FieldKind
  hint?: string
  optional?: boolean
  value?: string
  /**
   * For a select: either fixed options, or a key into the loaded data holding
   * `{ value, label }` objects. The latter is the common case -- a list of
   * terms, rooms or students the plugin just fetched.
   */
  options?: { value: string; label: string }[] | string
  rows?: number
  /** For a number: the smallest step. Default a whole number; `any` for a decimal answer. */
  step?: string
  /** For a file: what the picker offers, as an input's `accept` -- `application/pdf`. */
  accept?: string
  /**
   * For lines: the fields of one row. Simple kinds only -- text, number, date,
   * money, select, checkbox. Posted as `name.0.field`, `name.1.field`; the host
   * sends `{ [name]: [{ field: ... }, ...] }`, leaving out rows left blank.
   */
  columns?: PluginField[]
  /**
   * For a text field naming a student (or another record): search this
   * module's own lookup route instead of choosing from a preloaded list
   * (P1-09c). `path` is `/record-search` or `/student-choices`; `initialLabel`
   * names the record already chosen. The field keeps its name and posted value,
   * and an older host shows the plain text box.
   */
  lookup?: { path: string; initialLabel?: string }
  /**
   * For lines: how many rows to offer. Default 6. The page can offer more by
   * linking to itself with a larger number -- the grid needs no script. For
   * lines, `value` names a data key holding rows already entered -- a draft
   * being edited -- each an object of the columns' values as strings.
   */
  lineCount?: number
  /**
   * For lines: exactly the rows `value` names -- no spare rows, no Add or Delete
   * line -- for a sheet with one row per record, such as a marks grid. A
   * `hidden` column carries each row's value unseen. An older host still draws
   * the spare rows and the buttons, and the grid still posts.
   */
  fixed?: boolean
  /** For a lines column: shown as the row's text and not posted. */
  readonly?: boolean
}

export interface PluginForm {
  kind: 'form'
  title?: string
  note?: string
  submit: string
  /**
   * Relative to the module's apiBasePath, exactly as a route declares it --
   * or, for a GET form, the module page it opens (`/reports/aging`).
   */
  path: string
  /**
   * GET is a filter, not an operation: the fields become the query string of
   * the page named by `path`, which reads them in its load -- a report's
   * period, a list's party. It changes nothing, so it is always inline.
   */
  method?: 'POST' | 'PUT' | 'GET'
  fields: PluginField[]
  /** Hidden from a reader who lacks all of these. */
  roles?: Role[]
  /**
   * Where it goes. `action` puts a button in the page head that opens the
   * form in a sheet -- the "+ New" of a list view -- and `inline` renders it
   * in the flow of the page. Default: `action` on a page that has a table,
   * `inline` on one that does not, which is usually right: a list with a
   * create form is a list first, and a page that is only a form is the form.
   */
  placement?: 'action' | 'inline'
  /**
   * For a form where much is typed: when it is refused, the host gives the text back. Text, textarea, date,
   * datetime and select fields only, kept in the browser tab for two minutes. Never set it on a form with
   * health, pay, bank or identity data. An older host does nothing with it.
   */
  keepTyped?: true
}

/**
 * What an operation behind a form may say back.
 *
 * Any JSON answer carrying `notice` has it shown to the person who submitted
 * the form, once, on the page they return to; `link` (a path on the
 * institution's own host) is shown beside it as a full address to copy. The
 * API is unchanged for every other caller -- these are ordinary fields.
 */
export interface FormOutcome {
  notice?: string
  link?: string | null
  /**
   * A page to go to rather than back to the form: what was just made, when
   * it has a page of its own -- a self-check's result, a new record. A path
   * on the institution's own host under `/m/`; anything else is ignored and
   * the reader returns to the form as usual.
   */
  next?: string
}

export interface PluginNote {
  kind: 'note'
  tone?: 'info' | 'warn' | 'danger'
  text: string
}

/**
 * A passage of text the reader came to read -- a notice's body, what a result
 * means -- shown as written: blank lines part paragraphs and line breaks are
 * kept. Plain text, never markup.
 */
export interface PluginProse {
  kind: 'prose'
  title?: string
  text: string
}

export interface PluginFigures {
  kind: 'figures'
  title?: string
  figures: { id?: string; label: string; value: string; tone?: 'due' | 'clear'; hint?: string; href?: string }[]
}

export interface PluginLinks {
  kind: 'links'
  title?: string
  links: { label: string; href: string; active?: boolean }[]
}

/**
 * Records as cards in columns by status: an applicant pipeline, an admissions
 * funnel, a queue of requests. The columns are declared, in order, so an empty
 * stage still shows as a place things can be.
 */
export interface PluginKanban {
  kind: 'kanban'
  title?: string
  note?: string
  rows: string
  /** The row key whose value picks the column. */
  groupBy: string
  lanes: { value: string; label: string; tone?: Tone }[]
  card: {
    title: string
    subtitle?: string
    /** Small facts along the bottom of the card. */
    meta?: PluginColumn[]
    href?: string
  }
  empty?: string
}

/** A workspace's way in: a card per place worth going, optionally with a count. */
export interface PluginShortcuts {
  kind: 'shortcuts'
  title?: string
  items: { id?: string; label: string; href: string; description?: string; count?: string; tone?: Tone }[]
}

/**
 * A chart over rows the page loaded, drawn by the host as SVG -- no script, so
 * it renders wherever the rest of the page does.
 */
export interface PluginChart {
  kind: 'chart'
  /** A stable block id for the dashboard (P2-26): `^[a-z][a-z0-9-]{0,39}$`, never changed once shipped. */
  id?: string
  title?: string
  note?: string
  type: 'bar' | 'line' | 'area'
  rows: string
  /** The row key along the bottom. */
  x: string
  series: { key: string; label: string }[]
  /** How values read: integer paise, or plain numbers. */
  unit?: 'money' | 'number'
  /**
   * The top of the scale: a number, or the data key holding one. Absent, the
   * axis stops at the largest value -- wrong for a rating out of four, where a
   * 3 would fill the chart.
   */
  max?: number | string
  empty?: string
}

/**
 * A QR code the host draws from a string -- a UPI payment link -- with a caption.
 */
export interface PluginQr {
  kind: 'qr'
  title?: string
  /** What the code encodes; at most 512 characters. */
  value: string
  caption?: string
  /** Text of a link to `value`, drawn only for a `upi://pay?` value. */
  link?: string
}

export type Tone = 'gray' | 'blue' | 'green' | 'orange' | 'red' | 'violet'

/**
 * A drawn chart (P2-27): the host builds `data[view]` as a `ChartViewData` from the viewer's own authorized
 * read. Only the typed values, a passive image and plain text cross; no recipe, owner or source row.
 */
export type PluginChartView = { kind: 'chart-view'; title: string; view: string }
export type ChartViewData = Readonly<{
  v: 1; title: string; institution: string
  filters: readonly { label: string; value: string }[]; generatedAt: string
  columns: readonly { key: string; label: string; unit: 'text' | 'date' | 'month' | 'boolean' | 'count' | 'paise' | 'percent' }[]
  rows: readonly (readonly (string | number | boolean | null)[])[]; svgDataUrl: string | null
  summary: string | null; notice: string | null; animate: boolean
}>

export type PluginSection =
  | PluginChartView
  | PluginTable
  | PluginForm
  | PluginNote
  | PluginProse
  | PluginFigures
  | PluginLinks
  | PluginKanban
  | PluginShortcuts
  | PluginChart
  | PluginQr

/**
 * The lifecycle a record can opt into: draft, then submitted, then possibly
 * cancelled -- and a cancelled record amended into a new draft rather than
 * edited. The database enforces it (see docstatus in @campusos/db); this is
 * how a page shows it and offers the next step.
 */
export type DocStatus = 'draft' | 'submitted' | 'cancelled'

/**
 * One record, shown as a form view: its facts in the main column, and a
 * sidebar with who made it, when it last changed, and its history.
 *
 * `audit` names the record in the shared audit log; the host reads that
 * record's trail itself and shows it as the timeline, so no module writes a
 * history screen of its own.
 */
export interface PluginRecord {
  title: string
  subtitle?: string
  status?: { label: string; tone?: Tone }
  fields?: { label: string; value: unknown; kind?: CellKind }[]
  createdAt?: string | null
  createdBy?: string | null
  modifiedAt?: string | null
  modifiedBy?: string | null
  audit?: { entity: string; entityId: string }
  /**
   * Optional layout declarations for clients that draw records as documents
   * (P2-23, F3); the web portal ignores them. `tabs` name groups of the
   * page's sections by index; `related` are links to other records, inside
   * this module; `steps` is the ordered list of states and the current one;
   * `readOnlyReason` says why the record cannot be changed.
   */
  tabs?: { label: string; sections: number[] }[]
  related?: { label: string; href: string; status?: string }[]
  steps?: { states: string[]; current: string }
  readOnlyReason?: string
  /** Anything else worth a line in the timeline, merged with the audit trail. */
  timeline?: { at: string; who?: string | null; text: string }[]
  docStatus?: {
    value: DocStatus
    /** Posted with `{ [idField]: id }`. Each is offered only in the state it applies to. */
    id: string
    idField?: string
    submit?: string
    cancel?: string
    amend?: string
    roles?: Role[]
    /** The buttons' words, when the record has its own: a certificate is revoked, not cancelled. */
    labels?: { submit?: string; cancel?: string; amend?: string }
    /** The states' words, likewise: a quiz is published and withdrawn, a certificate valid and revoked. */
    states?: Partial<Record<DocStatus, string>>
  }
}

export interface PluginPage {
  /** Relative to `/m/<moduleId>`; `/` is the module's own landing screen. */
  path: string
  title: string
  /** Who sees it at all. The operations behind it still check for themselves. */
  roles: Role[]
  /** Shown in the module's own sub-navigation. Absent means "not in the menu". */
  menu?: string
  load: (actor: PluginActor, req: Request) => Promise<Record<string, unknown>>
  sections: (data: Record<string, unknown>) => PluginSection[]
  /**
   * Optional supplemental chart data for this page's landing charts (P2-27a). `blockIds` are the
   * chart slugs wanted: missing means all, an empty list means none. Returns data keyed `p227_<slug>`;
   * a chart whose key is absent is left out of `sections`.
   */
  loadChartBlocks?: (actor: PluginActor, request: Request, blockIds?: readonly string[]) => Promise<Record<string, unknown>>
  /** Stable slugs supplied by loadChartBlocks, including charts whose data cannot be read right now. */
  landingChartIds?: readonly string[]
  /**
   * Present, and returning a record, makes this a form view: the sections
   * render in the main column beside the record's sidebar. Returning null
   * (nothing chosen yet) renders the page as usual.
   */
  record?: (data: Record<string, unknown>) => PluginRecord | null
}

/** Substitute `{key}` placeholders in a template from a row. */
export function fillTemplate(template: string, row: Record<string, unknown>): string {
  // The whole address comes from the row: only a path on this host is one.
  const whole = /^\{(\w+)\}$/.exec(template)
  if (whole) {
    const value = String(row[whole[1]!] ?? '')
    return /^\/(?!\/)/.test(value) && !/[\\\s]/.test(value) ? value : ''
  }
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    encodeURIComponent(String(row[key] ?? '')),
  )
}

export function matchPage(pages: PluginPage[], path: string): PluginPage | null {
  const wanted = path === '' ? '/' : path.startsWith('/') ? path : `/${path}`
  return pages.find((p) => p.path === wanted) ?? null
}

/** Pages this reader may open, for the module's sub-navigation. */
export const pagesFor = (pages: PluginPage[], role: Role): PluginPage[] =>
  pages.filter((p) => p.menu && p.roles.includes(role))
