/**
 * Charges the server leaves out of the settings on purpose, because nothing
 * bills them yet (`UNBILLED_SERVICE_CODE` in settings.repository.ts). Each is
 * on file, so it is never "missing" from the Additional charges list and never
 * offered to add — adding one would only be refused as a duplicate (24 Nov).
 */
export const UNBILLED_CHARGE_CODES: readonly string[] = ['extra-load-time'];
