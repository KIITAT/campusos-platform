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
