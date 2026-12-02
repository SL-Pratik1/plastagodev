import type { JobDocument } from '@plastago/shared';
import { callUpRepository } from '../queues/call-up.repository.js';
import { purchaseOrderRepository } from '../queues/purchase-order.repository.js';
import { presignStoredOriginal } from '../queues/stored-original.js';
import { jobRepository } from './job.repository.js';

/**
 * The files a job's emails carried, on its Documents tab.
 *
 * Matthew, 1 Dec: *"In the job card under Documents it says purchase orders
 * and SWMS. I haven't seen any of them make it there. I want to confirm that
 * purchase orders and call-up documents will make it into the Documents tab of
 * the job card."* They never did: the tab read only filed job documents, and
 * nothing files one. The purchase order's PDF sat in storage behind the review
 * screen, and the call-up's was not kept at all.
 *
 * ── Why read, not copied onto the job ─────────────────────────────────────
 * Read off the order and the call-ups each time the job is, so every job
 * booked against an order confirmed BEFORE this change shows its file too,
 * with no migration — and a job moved to another order shows the new one.
 *
 * ── Who gets which ────────────────────────────────────────────────────────
 * The purchase order states what the order is worth, so it goes only to a
 * caller who may see money — the allocator is not one (M1.5: *"never what it
 * is worth"*). A call-up is a date and a site, which is the allocator's work.
 * Neither reaches a driver or a customer: only the office's job read calls
 * this.
 */
export async function emailedDocuments(
  jobId: string,
  options: { purchaseOrder: boolean },
): Promise<JobDocument[]> {
  const [purchaseOrder, callUps] = await Promise.all([
    options.purchaseOrder ? purchaseOrderOriginal(jobId) : Promise.resolve(null),
    callUpRepository.storedOriginalsForJob(jobId),
  ]);

  const files: Array<Omit<JobDocument, 'url'> & { storageKey: string }> = [
    ...(purchaseOrder
      ? [
          {
            id: purchaseOrder.id,
            name:
              purchaseOrder.attachmentName ??
              fallbackName(`PO ${purchaseOrder.poNumber}`, purchaseOrder.storageKey),
            kind: 'purchase-order' as const,
            uploadedAt: purchaseOrder.receivedAt.toISOString(),
            uploadedBy: 'Purchase order email',
            sizeKb: null,
            storageKey: purchaseOrder.storageKey,
          },
        ]
      : []),
    ...callUps.map((callUp) => ({
      id: callUp.id,
      name: callUp.attachmentName ?? fallbackName(`Call-up ${callUp.poNumber}`, callUp.storageKey),
      kind: 'call-up' as const,
      uploadedAt: callUp.receivedAt.toISOString(),
      uploadedBy: 'Call-up email',
      sizeKb: null,
      storageKey: callUp.storageKey,
    })),
  ];

  /*
   * Signed per read, as photos are — the bucket is private and a link expires.
   * A file that is gone still lists, without a link: the order did arrive, and
   * saying so beats a link that opens onto an error.
   */
  return Promise.all(
    files.map(async ({ storageKey, ...file }) => ({
      ...file,
      url: await presignStoredOriginal(storageKey),
    })),
  );
}

/** Filed documents and emailed ones as one list, oldest first. */
export function mergeDocuments(
  filed: readonly JobDocument[],
  emailed: readonly JobDocument[],
): JobDocument[] {
  // ISO instants in one format sort as plain text (not by locale); `sort` is
  // stable, so a tie keeps the filed document first.
  return [...filed, ...emailed].sort((a, b) =>
    a.uploadedAt < b.uploadedAt ? -1 : a.uploadedAt > b.uploadedAt ? 1 : 0,
  );
}

async function purchaseOrderOriginal(jobId: string) {
  const purchaseOrderId = await jobRepository.purchaseOrderIdOf(jobId);
  return purchaseOrderId ? purchaseOrderRepository.storedOriginal(purchaseOrderId) : null;
}

/**
 * A name for a file whose own was not kept — "PO 4500123456.pdf". The
 * extension comes off the stored key, because an order can arrive as a photo.
 */
function fallbackName(base: string, storageKey: string): string {
  const extension = /\.([a-z0-9]+)$/i.exec(storageKey)?.[1] ?? 'pdf';
  return `${base}.${extension.toLowerCase()}`;
}
