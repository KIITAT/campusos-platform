import { manifest } from '../manifest'

/** This module's fragment of the OpenAPI document; each cut adds its paths. */
export const base = manifest.apiBasePath
export const paths: Record<string, unknown> = {}
