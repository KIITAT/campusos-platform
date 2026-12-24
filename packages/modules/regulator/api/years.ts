/**
 * One rule for every return (decision 2180): the academic year of a date is its calendar year when the month is June
 * or later, else the year before; a financial year runs 1 April to 31 March. Dates are `YYYY-MM-DD`.
 */
export const academicYearOf = (date: string): number => {
  const y = Number(date.slice(0, 4))
  return Number(date.slice(5, 7)) >= 6 ? y : y - 1
}

/** `2026-27`: the label of the academic (or financial) year that starts in `year`. */
export const academicYearLabel = (year: number): string => `${year}-${String((year + 1) % 100).padStart(2, '0')}`

export const financialYearOf = (date: string): number => {
  const y = Number(date.slice(0, 4))
  return Number(date.slice(5, 7)) >= 4 ? y : y - 1
}
