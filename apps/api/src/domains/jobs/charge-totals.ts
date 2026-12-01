import type { JobStatus } from '@plastago/shared';
import type mongoose from 'mongoose';
import { fromDecimal128, moneyToCents } from '../../lib/money.js';
import { JobChargeModel } from './job.model.js';

/**
 * What each job comes to from its charge lines, ex GST, in cents — the sum the
 * office job card shows (24 Nov) and the invoice is built from: approved
 * charges and those needing no approval; one awaiting approval or rejected
 * never counts; a futile job bills its fee alone.
 *
 * One query for a page of rows. A job with NO charge lines at all (priced
 * before itemised charges) is missing from the map — the caller keeps its
 * booked price for it.
 *
 * Shared by the office jobs grid and the portal (1 Dec live QA): the grid
 * showed the booked quote, so #61497 read $286.40 against a $312.40 invoice
 * once a bag was added and the service fee changed.
 */
export async function chargeTotalsCents(
  rows: ReadonlyArray<{ _id: mongoose.Types.ObjectId; status: JobStatus }>,
): Promise<Map<string, number>> {
  if (rows.length === 0) return new Map();

  const groups = await JobChargeModel.aggregate<{
    _id: { jobId: mongoose.Types.ObjectId; code: string; billable: boolean };
    amount: mongoose.Types.Decimal128;
  }>([
    { $match: { jobId: { $in: rows.map((row) => row._id) } } },
    {
      $group: {
        _id: {
          jobId: '$jobId',
          code: '$code',
          billable: { $in: ['$approvalState', ['approved', 'not-required']] },
        },
        amount: { $sum: '$amount' },
      },
    },
  ]);

  const futile = new Set(
    rows.filter((row) => row.status === 'futile').map((row) => row._id.toHexString()),
  );
  const cents = new Map<string, number>();
  for (const group of groups) {
    const jobId = group._id.jobId.toHexString();
    const sum = cents.get(jobId) ?? 0;
    const counted =
      group._id.billable && (!futile.has(jobId) || group._id.code === 'futile-pickup');
    cents.set(jobId, counted ? sum + moneyToCents(fromDecimal128(group.amount)) : sum);
  }
  return cents;
}
