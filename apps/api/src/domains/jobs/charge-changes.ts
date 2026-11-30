import type {
  ChargeApprovalState,
  ChargeCode,
  ChargeSource,
  InvoiceKind,
  JobCharge,
  JobStatus,
} from '@plastago/shared';

/**
 * What the office may do to one charge from the job card (Matt, 27 Nov:
 * "If I accidentally put in two and I meant to put in three, I can't edit it.
 * If I need to delete the charge, I can't delete it.").
 *
 * Pure, and the ONE place the rule lives: the job read uses it to say what to
 * offer, and the change itself uses it to refuse — so the screen never offers
 * a button the API would turn down, and the reason it gives is the same.
 */

/**
 * What a charge change says on the job's timeline. Office corrections, not
 * pickup progress — the portal leaves them off the customer's timeline.
 */
export const CHARGE_CHANGE_LABELS = {
  changed: 'Charge changed',
  removed: 'Charge removed',
  recalculated: 'Charge recalculated',
} as const;

/**
 * The rate-card lines a quote writes. A re-price rebuilds them from the job's
 * m², kg, count and bags — so a hand edit here would be silently undone by the
 * next Set m². They are changed through those figures instead.
 */
const QUOTED_LINE_GUIDANCE: Partial<Record<ChargeCode, string>> = {
  'service-fee': 'Comes with the job’s rate card, so it changes when the job is re-priced',
  'area-charge': 'Worked out from the job’s m² — change it with Set m²',
  'weight-charge': 'Worked out from the job’s weight — change it with Set kg',
  'hook-bin': 'Worked out from how many were booked — change it with Change quantity',
  'freight-item': 'Worked out from how many were booked — change it with Change quantity',
  'recycling-bags': 'Worked out from the bags booked on the job',
};

export interface ChargeForRule {
  code: ChargeCode;
  source: ChargeSource;
  approvalState: ChargeApprovalState;
  /** Added by hand on an invoice of this kind (16 Nov); null otherwise. */
  addedOnInvoiceKind: InvoiceKind | null;
}

export interface ChargeInvoiceForRule {
  /** As the customer sees it, e.g. "PGE-104103". */
  label: string;
  /** With the customer, or in Xero — either way its figures are fixed. */
  sent: boolean;
  /** Why it counts as sent, for the message. */
  sentOn: string | null;
  inXero: boolean;
  /** How many lines the invoice has — the last one cannot come off. */
  lineCount: number;
  /**
   * Lines typed in by hand, with no job charge behind them (an imported or
   * demo invoice). Rebuilding the invoice from the job would drop them, so a
   * charge on such an invoice is not changed from here — the invoice's own
   * line edit refuses the same rebuild (`assertBuiltFromCharges`).
   */
  typedLineCount: number;
}

export interface ChargeRuleContext {
  jobStatus: JobStatus;
  /** Whether this code is a percentage on the price list. */
  percentage: boolean;
  invoice: ChargeInvoiceForRule | null;
  /**
   * An invoice of this job typed in by hand (imported, or a demo's), whose
   * lines name no charge — so whether it billed THIS charge cannot be told.
   */
  typedJobInvoice?: ChargeInvoiceForRule | null;
}

export type ChargeChangeRule = JobCharge['changes'];

export function chargeChangeRule(
  charge: ChargeForRule,
  context: ChargeRuleContext,
): ChargeChangeRule {
  const locked = (note: string): ChargeChangeRule => ({ edit: null, remove: false, note });
  const { invoice } = context;

  if (context.jobStatus === 'cancelled') {
    return locked('The job was cancelled, so nothing on it is billed');
  }

  if (invoice?.sent) {
    const why = invoice.inXero && invoice.sentOn === null ? 'is already in Xero' : 'has been sent';
    return locked(
      `On invoice ${invoice.label}, which ${why}${invoice.sentOn ? ` (${invoice.sentOn})` : ''}, so it can’t change. ` +
        'Correct it in Xero with a credit note, or add a new charge for anything still owed.',
    );
  }

  if (invoice && invoice.typedLineCount > 0) {
    return locked(
      `Invoice ${invoice.label} has lines typed in by hand, so it can’t be rebuilt from the job — this charge can’t change while it is on it`,
    );
  }

  if (charge.approvalState === 'rejected') {
    return locked('Rejected, so it isn’t billed — nothing to change');
  }

  if (charge.approvalState === 'pending' && charge.source === 'driver') {
    return locked('Waiting for approval — approve or reject it in Approvals');
  }

  const quoted = charge.source === 'system' ? QUOTED_LINE_GUIDANCE[charge.code] : undefined;
  if (quoted !== undefined) {
    return locked(invoice ? `${quoted}, or change its line on invoice ${invoice.label}` : quoted);
  }

  /*
   * On no invoice we can see — but the job has one typed in by hand, which may
   * well be where this charge was billed. Changing it here would leave the job
   * saying one figure and that invoice another, unseen. Money-safe: say where.
   */
  const typed = invoice ? null : (context.typedJobInvoice ?? null);
  if (typed) {
    return locked(
      `This job’s invoice ${typed.label} was typed in by hand, not built from its charges, so this charge can’t be matched to it — ` +
        (typed.sent
          ? 'correct the invoice in Xero with a credit note'
          : 'change the figures on the invoice instead'),
    );
  }

  let rule: ChargeChangeRule;
  if (context.percentage) {
    rule =
      charge.addedOnInvoiceKind !== null && invoice
        ? {
            edit: null,
            remove: true,
            note: `Added on invoice ${invoice.label} as a share of that invoice — change its line there`,
          }
        : { edit: 'recalculate', remove: true, note: null };
  } else {
    rule = { edit: 'quantity', remove: true, note: null };
  }

  if (invoice && invoice.lineCount <= 1) {
    return {
      ...rule,
      remove: false,
      note: `It is the only line on invoice ${invoice.label}, so it can’t come off — change it instead, or add the right charge and bill it first`,
    };
  }
  return rule;
}
