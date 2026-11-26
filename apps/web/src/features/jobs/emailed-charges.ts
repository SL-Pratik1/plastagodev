/**
 * The charges that email the customer when the office approves them (Matt,
 * 16 Nov: "Contamination Charge Email, Additional Bag email"). The server
 * holds the same list — `EMAILED_CHARGE_CODES` in the job notices.
 */
export const EMAILED_CHARGES: ReadonlySet<string> = new Set(['contamination', 'extra-bags']);
