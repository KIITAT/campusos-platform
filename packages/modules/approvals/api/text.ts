import type { StepDef } from '@campusos/db/workflow'
import { describe } from '@campusos/db/workflow'

/** `accounts staff (24 h)`: a step in words, for the rules screen. */
export function describeStep(step: StepDef): string {
  return `${describe(step)}${step.slaHours ? ` (${step.slaHours} h)` : ''}`
}
