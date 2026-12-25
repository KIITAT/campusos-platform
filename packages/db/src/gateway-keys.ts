import { loadDataKeys, open, seal, type DataKeys } from './field-crypto'

/**
 * The institution's payment-gateway keys (P2-20, D2610, D2611): sealed to one institution, connection and column of
 * `payments_connections`. Only these functions are lent to modules, so no module can seal or open anything else.
 * There is no stand-in key in any environment: without the file nothing is saved or opened.
 */
export type GatewayKeyField = 'sealed' | 'sealed_pending'
type At = { institutionId: string; connectionId: string; field: GatewayKeyField }

const rings = new Map<string, DataKeys>()
function ring(): DataKeys {
  const path = process.env.CAMPUSOS_GATEWAY_KEYS_FILE
  if (!path) throw new Error('gateway keys file is not configured')
  let keys = rings.get(path)
  if (!keys) rings.set(path, (keys = loadDataKeys(path)))
  return keys
}

const scope = (at: At) => ({ tenantUuid: at.institutionId, table: 'payments_connections', rowId: at.connectionId, field: at.field })

/** The file is named and readable. Never throws. */
export function gatewayKeysReady(): boolean {
  try {
    ring()
    return true
  } catch {
    return false
  }
}

export function sealGatewayKeys(value: Record<string, string>, at: At): string {
  return seal(JSON.stringify(value), scope(at), ring())
}

export function openGatewayKeys(sealed: string, at: At): Record<string, string> {
  return JSON.parse(open(sealed, scope(at), ring())) as Record<string, string>
}
