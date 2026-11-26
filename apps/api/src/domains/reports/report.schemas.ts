import {
  BrandIdSchema,
  CertificateScopeSchema,
  IsoDateSchema,
  ObjectIdSchema,
  PICKUP_VOLUME_MAX_CUSTOMERS,
  PICKUP_VOLUME_MAX_FREIGHT_ITEMS,
} from '@plastago/shared';
import * as z from 'zod';

/**
 * Request shapes that belong to the transport rather than the domain.
 *
 * ⚠️ Notice what is NOT here: any shape that could describe an arbitrary
 * query. Every report is named and takes the same fixed filters — F31's report
 * builder is v1.1, and Risk 5 calls the designer the biggest scope trap in the
 * project. A `groupBy` or a `fields[]` parameter is how that starts.
 */

/**
 * The filters every report accepts. Not every report reads every one.
 *
 * Dates are required rather than defaulted: a report with no range is a report
 * over everything, and the office's real questions are months and quarters.
 */
export const ReportFiltersQuerySchema = z
  .object({
    from: IsoDateSchema,
    to: IsoDateSchema,
    accountId: ObjectIdSchema.nullable().default(null),
    /**
     * Was `siteId` until sites were removed (Matt, 0:29). A suburb is what the
     * office actually asks about — "how much came out of Kellyville".
     */
    suburb: z.string().trim().max(80).nullable().default(null),
    /* A plain string: see the note on ReportFilters in @plastago/shared. */
    zoneId: z.string().trim().max(40).nullable().default(null),
    driverId: ObjectIdSchema.nullable().default(null),
  })
  .meta({ id: 'ReportFiltersQuery' });

const TOO_MANY_CUSTOMERS = `Choose up to ${String(PICKUP_VOLUME_MAX_CUSTOMERS)} customers at a time`;
const TOO_MANY_ITEMS = `Choose up to ${String(PICKUP_VOLUME_MAX_FREIGHT_ITEMS)} freight items at a time`;

/** "a, b,,a" → ["a", "b"]: one comma-separated parameter, repeats counted once. */
function commaList(max: number, tooMany: string) {
  return (
    z
      .string()
      .trim()
      // Room for the cap plus spaces, so the count below is what answers first.
      .max(max * 30, tooMany)
      .default('')
      .transform((value) => [
        ...new Set(
          value
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      ])
      .pipe(z.array(ObjectIdSchema).max(max, tooMany))
  );
}

/**
 * Matt's Pickup Volumes report (2 Nov) — the same filters, with SEVERAL
 * customers.
 *
 * `accountIds` is one comma-separated parameter (`a,b,c`) rather than a
 * repeated one, so the report's address stays a link the office can send. A
 * repeat of the same customer counts once; none at all means every customer.
 *
 * `freightItemIds` is the same shape (Matt, 16 Nov: "Freight Item
 * selectable"); none means every item.
 */
export const PickupVolumeQuerySchema = z
  .object({
    from: IsoDateSchema,
    to: IsoDateSchema,
    accountIds: commaList(PICKUP_VOLUME_MAX_CUSTOMERS, TOO_MANY_CUSTOMERS),
    freightItemIds: commaList(PICKUP_VOLUME_MAX_FREIGHT_ITEMS, TOO_MANY_ITEMS),
    suburb: z.string().trim().max(80).nullable().default(null),
    zoneId: z.string().trim().max(40).nullable().default(null),
    driverId: ObjectIdSchema.nullable().default(null),
  })
  .meta({ id: 'PickupVolumeQuery' });

export const CertificateIdParamsSchema = z
  .object({ id: ObjectIdSchema })
  .meta({ id: 'CertificateIdParams' });

/** One customer's monthly pickup report email (Matt, 16 Nov). */
export const PickupReportAccountParamsSchema = z
  .object({ accountId: ObjectIdSchema })
  .meta({ id: 'PickupReportAccountParams' });

export const ListCertificatesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
    state: z.enum(['draft', 'issued']).optional(),
  })
  .meta({ id: 'ListCertificatesQuery' });

/**
 * M9.5 — preparing a certificate.
 *
 * `jobId` and `siteName` narrow the scope; both are absent on an account- or
 * period-wide one. The scope field says which reading applies, rather than
 * being inferred from which of the two happens to be set.
 */
export const PrepareCertificateSchema = z
  .object({
    scope: CertificateScopeSchema,
    accountId: ObjectIdSchema,
    from: IsoDateSchema,
    to: IsoDateSchema,
    jobId: ObjectIdSchema.nullable().default(null),
    siteName: z.string().trim().max(120).nullable().default(null),
  })
  .meta({ id: 'PrepareCertificate' });

/** A sample certificate on one brand — its letterhead, badge and outcome wording (2 Nov). */
export const CertificatePreviewSchema = z
  .object({ brandId: BrandIdSchema })
  .meta({ id: 'CertificatePreview' });
