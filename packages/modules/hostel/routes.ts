import { flag, jsonBody, param, requiredParam, type PluginRoute } from '@campusos/module-framework'
import {
  acknowledge,
  escalateTicket,
  assignTicket,
  cancelTicket,
  confirmTicket,
  reopenTicket,
  setTicketStatus,
  addPhoto,
  categories,
  listTickets,
  raiseTicket,
  setCategories,
  ticketPage,
  ticketPhoto,
  ticketView,
  addRooms,
  addScope,
  allocate,
  cancelWindow,
  casePage,
  createWindow,
  decidePass,
  chargeTerm,
  createBlock,
  getPolicy,
  grantLeave,
  listBlocks,
  listCases,
  listPasses,
  listWindows,
  listScopes,
  listRooms,
  dashboard,
  mark,
  myHostel,
  nightView,
  recordDiscipline,
  residentView,
  rollCall,
  roomView,
  removeScope,
  requestPass,
  resolveCase,
  rollCallCode,
  scanCheckIn,
  setBlockCurfew,
  setPolicy,
  setRoomFee,
  studentPresence,
  vacate,
  withdrawDiscipline,
  visitorIn,
  visitorLog,
  visitorOut,
  visitorPage,
  type Actor,
} from './api'

export const routes: PluginRoute[] = [
  { method: 'GET', path: '/blocks', handler: (actor) => listBlocks(actor as Actor) },
  {
    method: 'POST',
    path: '/blocks',
    handler: async (actor, req) => createBlock(actor as Actor, await jsonBody(req)),
  },

  {
    method: 'GET',
    path: '/rooms',
    handler: (actor, req) => listRooms(actor as Actor, param(req, 'blockId')),
  },
  {
    method: 'POST',
    path: '/rooms',
    handler: async (actor, req) => addRooms(actor as Actor, await jsonBody(req)),
  },

  {
    method: 'POST',
    path: '/rooms/fee',
    handler: async (actor, req) => setRoomFee(actor as Actor, await jsonBody(req)),
  },
  {
    method: 'POST',
    path: '/charges',
    handler: async (actor, req) => chargeTerm(actor as Actor, await jsonBody(req)),
  },

  {
    method: 'POST',
    path: '/allocations',
    handler: async (actor, req) => allocate(actor as Actor, await jsonBody(req)),
  },
  {
    method: 'POST',
    path: '/allocations/vacate',
    handler: async (actor, req) => vacate(actor as Actor, await jsonBody(req)),
  },
  {
    method: 'POST',
    path: '/leave',
    handler: async (actor, req) => grantLeave(actor as Actor, await jsonBody(req)),
  },

  {
    method: 'GET',
    path: '/rollcall',
    handler: (actor, req) =>
      rollCall(actor as Actor, requiredParam(req, 'blockId'), param(req, 'night')),
  },
  {
    // The secret is derived from AUTH_SECRET per institution, so no key is
    // passed in and none is stored.
    method: 'GET',
    path: '/rollcall/qr',
    handler: (actor, req) => rollCallCode(actor as Actor, requiredParam(req, 'blockId')),
  },
  {
    method: 'POST',
    path: '/rollcall/scan',
    handler: async (actor, req) => scanCheckIn(actor as Actor, await jsonBody(req)),
  },
  {
    method: 'POST',
    path: '/rollcall/mark',
    handler: async (actor, req) => mark(actor as Actor, await jsonBody(req)),
  },

  {
    method: 'GET',
    path: '/visitors',
    handler: (actor, req) =>
      visitorLog(actor as Actor, param(req, 'blockId'), flag(req, 'open'), visitorPage(req, '')),
  },
  {
    method: 'POST',
    path: '/visitors',
    handler: async (actor, req) => visitorIn(actor as Actor, await jsonBody(req)),
  },
  {
    method: 'POST',
    path: '/visitors/out',
    handler: async (actor, req) => visitorOut(actor as Actor, await jsonBody(req)),
  },

  // Curfew cases, presence and the policy behind them (P2-22a).
  { method: 'GET', path: '/presence/cases', handler: (actor, req) => listCases(actor as Actor, { resolved: flag(req, 'resolved') }, casePage(req, '')) },
  { method: 'POST', path: '/presence/cases/resolve', handler: async (actor, req) => resolveCase(actor as Actor, await jsonBody(req)) },
  { method: 'GET', path: '/presence/student', handler: (actor, req) => studentPresence(actor as Actor, requiredParam(req, 'studentId')) },
  { method: 'GET', path: '/late-stay/windows', handler: (actor) => listWindows(actor as Actor) },
  { method: 'POST', path: '/late-stay/windows', handler: async (actor, req) => createWindow(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/late-stay/windows/cancel', handler: async (actor, req) => cancelWindow(actor as Actor, await jsonBody(req)) },
  { method: 'GET', path: '/late-stay/passes', handler: (actor) => listPasses(actor as Actor) },
  { method: 'POST', path: '/late-stay/passes', handler: async (actor, req) => requestPass(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/late-stay/passes/decide', handler: async (actor, req) => decidePass(actor as Actor, await jsonBody(req)) },
  { method: 'GET', path: '/policy', handler: (actor) => getPolicy(actor as Actor) },
  { method: 'PUT', path: '/policy', handler: async (actor, req) => setPolicy(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/blocks/curfew', handler: async (actor, req) => setBlockCurfew(actor as Actor, await jsonBody(req)) },
  { method: 'GET', path: '/scopes', handler: (actor) => listScopes(actor as Actor) },
  { method: 'POST', path: '/scopes', handler: async (actor, req) => addScope(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/scopes/remove', handler: async (actor, req) => removeScope(actor as Actor, await jsonBody(req)) },

  // The warden portal (P2-22b).
  { method: 'GET', path: '/night', handler: (actor, req) => nightView(actor as Actor, { blockId: param(req, 'blockId'), floor: param(req, 'floor') }) },

  { method: 'GET', path: '/dashboard', handler: (actor, req) => dashboard(actor as Actor, { blockId: param(req, 'blockId'), floor: param(req, 'floor'), status: param(req, 'status') }) },

  { method: 'GET', path: '/residents/view', handler: (actor, req) => residentView(actor as Actor, { studentId: requiredParam(req, 'studentId') }) },
  { method: 'GET', path: '/rooms/view', handler: (actor, req) => roomView(actor as Actor, { roomId: requiredParam(req, 'roomId') }) },
  { method: 'POST', path: '/discipline', handler: async (actor, req) => recordDiscipline(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/discipline/withdraw', handler: async (actor, req) => withdrawDiscipline(actor as Actor, await jsonBody(req)) },

  // Maintenance tickets (P2-22c).
  {
    method: 'GET',
    path: '/tickets',
    handler: (actor, req) =>
      listTickets(
        actor as Actor,
        {
          status: param(req, 'status'),
          level: param(req, 'level'),
          category: param(req, 'category'),
          blockId: param(req, 'blockId'),
          floor: param(req, 'floor'),
          overdue: param(req, 'overdue') === undefined ? undefined : flag(req, 'overdue'),
          mine: param(req, 'mine') === undefined ? undefined : flag(req, 'mine'),
        },
        ticketPage(req, ''),
      ),
  },
  { method: 'GET', path: '/tickets/view', handler: (actor, req) => ticketView(actor as Actor, { id: requiredParam(req, 'id') }) },
  { method: 'POST', path: '/tickets', handler: async (actor, req) => raiseTicket(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/photos', handler: async (actor, req) => addPhoto(actor as Actor, await jsonBody(req)) },
  {
    // A photo of the fault, for whoever may see the ticket. Served as the checked type, never sniffed, and sandboxed.
    method: 'GET',
    path: '/tickets/photo',
    raw: true,
    handler: async (actor, req) => {
      const p = await ticketPhoto(actor as Actor, requiredParam(req, 'id'))
      return new Response(new Uint8Array(p.content) as unknown as BodyInit, {
        headers: {
          'content-type': p.type,
          'content-disposition': `inline; filename="${p.name.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
          'content-length': String(p.size),
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'content-security-policy': 'sandbox',
        },
      })
    },
  },
  { method: 'POST', path: '/tickets/acknowledge', handler: async (actor, req) => acknowledge(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/status', handler: async (actor, req) => setTicketStatus(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/assign', handler: async (actor, req) => assignTicket(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/cancel', handler: async (actor, req) => cancelTicket(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/confirm', handler: async (actor, req) => confirmTicket(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/reopen', handler: async (actor, req) => reopenTicket(actor as Actor, await jsonBody(req)) },
  { method: 'POST', path: '/tickets/escalate', handler: async (actor, req) => escalateTicket(actor as Actor, await jsonBody(req)) },
  { method: 'GET', path: '/tickets/categories', handler: (actor) => categories(actor as Actor) },
  { method: 'PUT', path: '/tickets/categories', handler: async (actor, req) => setCategories(actor as Actor, await jsonBody(req)) },

  {
    method: 'GET',
    path: '/me',
    handler: (actor, req) => myHostel(actor as Actor, param(req, 'studentId')),
  },
]
