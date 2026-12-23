/** Today in India (YYYY-MM-DD). The argument is the instant, so a test can set the clock. */
export const indiaDay = (at = new Date()) => new Date(at.getTime() + 19_800_000).toISOString().slice(0, 10) // locale-ok: P2-30 cut b
