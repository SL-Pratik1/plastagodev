import type { PricePreview } from '@plastago/shared';
import { Alert } from '@plastago/ui';
import { formatMoney } from '@/lib/format';

/**
 * The out-of-area warning on a booking's estimate (25 Nov) — before the job is
 * booked, so the extra cost is no surprise afterwards. The charge itself is
 * already a line in the estimate; this says why it is there.
 *
 * Worded for who is booking: the office is told what to do when the distance
 * is unknown; a customer is told only what it means for them.
 */
export function OutOfAreaNotice({
  outOfArea,
  audience = 'customer',
}: {
  outOfArea: PricePreview['outOfArea'];
  audience?: 'office' | 'customer';
}) {
  if (!outOfArea) return null;

  if (outOfArea.kind === 'outside') {
    const money = formatMoney(outOfArea.amountExGst);
    const distance = `${String(outOfArea.km)} km by road beyond ${outOfArea.zoneLabel}`;
    return audience === 'office' ? (
      <Alert variant="warning" title="Outside all zones — Out of area charge">
        {distance}: {money} ex GST is in this estimate and is added to the job when it is booked.
      </Alert>
    ) : (
      <Alert variant="warning" title="This address is outside our standard service area">
        An out of area charge of {money} ex GST ({distance}) is included in this estimate.
      </Alert>
    );
  }

  return audience === 'office' ? (
    <Alert variant="warning" title="Outside all zones">
      The road distance from {outOfArea.zoneLabel} could not be worked out, so no Out of area charge
      is in this estimate. Add it on the job’s Charges tab after booking.
    </Alert>
  ) : (
    <Alert variant="warning" title="This address is outside our standard service area">
      An out of area charge may be added once we have worked out the distance.
    </Alert>
  );
}
