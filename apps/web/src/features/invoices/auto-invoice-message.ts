import type { JobAreaResult } from '@plastago/shared';

/**
 * What happened to the invoices a job raised once its m² or kg was set, in
 * words for a toast (27 Nov).
 *
 * It used to say "raised and emailed" whatever happened — wrong for an invoice
 * waiting on a purchase order, and wrong for every invoice once the office
 * holds them for approval. Whatever was neither sent nor left for approval is
 * waiting on its PO.
 */
export function describeRaisedInvoices(
  result: Pick<JobAreaResult, 'invoiced' | 'sent' | 'waiting'>,
  label: (invoiceNumber: number) => string,
): string {
  if (result.invoiced.length === 0) return '';
  // An API that does not say (older than 27 Nov) gets the plain fact.
  if (result.sent === undefined || result.waiting === undefined) {
    return sentence(result.invoiced, label, 'raised');
  }

  const sent = result.sent;
  const waiting = result.waiting;
  const onPo = result.invoiced.filter(
    (number) => !sent.includes(number) && !waiting.includes(number),
  );

  return [
    sent.length > 0 ? sentence(sent, label, 'raised and emailed') : null,
    waiting.length > 0
      ? sentence(waiting, label, 'raised', 'waiting for approval under Invoices')
      : null,
    onPo.length > 0 ? sentence(onPo, label, 'raised', 'waiting for a purchase order') : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' ');
}

/** "Invoice 104123 was raised and is waiting for …" / "Invoices 1, 2 were raised and are …". */
function sentence(
  numbers: readonly number[],
  label: (invoiceNumber: number) => string,
  done: string,
  still?: string,
): string {
  const one = numbers.length === 1;
  const subject = `${one ? 'Invoice' : 'Invoices'} ${numbers.map(label).join(', ')}`;
  const tail = still === undefined ? '' : ` and ${one ? 'is' : 'are'} ${still}`;
  return `${subject} ${one ? 'was' : 'were'} ${done}${tail}.`;
}
