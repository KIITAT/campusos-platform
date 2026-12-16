import { PluginError } from '@campusos/module-framework'

/** The codes are fixed (decision 2187) so a test, a page and a client can name them. */
export class RegulatorError extends PluginError {
  constructor(
    status: 400 | 403 | 404 | 409,
    code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(status, code, message)
  }
}

/**
 * The database's own refusals of a NAD change (migration 0001, decision 2193), as the 409 the office reads. Anything
 * else is rethrown untouched.
 */
export function nadStateError(e: unknown): never {
  const constraint = (e as { cause?: { constraint?: string } }).cause?.constraint
  if (constraint === 'regulator_nad_batches_kept' || constraint === 'regulator_nad_batches_status' || constraint === 'regulator_nad_rows_kept') {
    throw new RegulatorError(409, 'nad_batch_state', 'That batch is no longer in a state that allows this.')
  }
  throw e
}
