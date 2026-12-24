import { expandCombo as expand, priceLine as price } from '@campusos/money/bill'
import { fail, type PosCode } from './core'

export type { ComboComponent, GroupRule, MenuItem, MenuVariant, Picked } from '@campusos/money/bill'

/** The shared arithmetic throws a code; the module answers with its own refusal. */
const refusing = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
  try { return fn(...args) } catch (e) { return fail((e as Error).message as PosCode) }
}
export const priceLine = refusing(price)
export const expandCombo = refusing(expand)
