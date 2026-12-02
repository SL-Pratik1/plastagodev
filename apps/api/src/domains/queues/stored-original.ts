import { buildKey, getStorage } from '../../integrations/storage.js';
import { extractorClient, type ExtractorExtraction } from '../../integrations/extractor.js';
import { logger } from '../../lib/logger.js';

const log = logger.child({ module: 'stored-original' });

/**
 * The file an emailed purchase order or call-up arrived as — copied into our
 * own storage, and opened again from there.
 *
 * Shared because both kinds of email now keep theirs: the purchase order
 * always did, for the review screen; the call-up does from 1 Dec, so both
 * reach the job's Documents tab (Matthew, 1 Dec: *"I want to confirm that
 * purchase orders and call-up documents will make it into the Documents tab
 * of the job card"*).
 */

/** Where each kind of email's file lives — `<scope>/<extraction id>/originals/…`. */
export type OriginalScope = 'purchase-orders' | 'call-ups';

export interface StoredOriginal {
  /** Where the copy lives, or null when there was no file or it could not be kept. */
  key: string | null;
  /**
   * The bytes, whenever they were downloaded — even if keeping them failed.
   * The purchase-order adapter counts pages off them.
   */
  file: { body: Buffer; contentType: string } | null;
}

/**
 * Copies the vendor's file into our own storage.
 *
 * ── Why it is copied rather than linked ───────────────────────────────────
 * The review screen shows the document beside the extracted fields, because
 * that comparison IS the review, and the job card opens it again months later
 * when a builder queries a pickup. A vendor URL would make both depend on a
 * third party's retention policy.
 *
 * ⚠️ A failure here is logged and swallowed. The email is still worth
 * ingesting — every field is there, and the office can open the original email.
 * Dropping it instead would lose a real order, or a real booking, because a
 * download timed out.
 */
export async function storeOriginal(
  extraction: ExtractorExtraction,
  scope: OriginalScope,
): Promise<StoredOriginal> {
  if (!extraction.fileUrl) return { key: null, file: null };

  let file: StoredOriginal['file'] = null;

  try {
    file = await extractorClient.downloadFile(extraction.fileUrl);

    /*
     * `buildKey` demands a 24-character hex owner id, and the vendor's
     * extraction id is exactly that shape — it is a Mongo ObjectId. Using it
     * keeps the object traceable back to the extraction it came from.
     */
    const key = buildKey({
      scope,
      ownerId: extraction.id,
      kind: 'originals',
      contentType: file.contentType.startsWith('image/') ? file.contentType : 'application/pdf',
    });

    await getStorage().put(key, file.body, file.contentType);
    return { key, file };
  } catch (error) {
    log.warn(
      { scope, extractionId: extraction.id, error: (error as Error).message },
      'could not copy the emailed document into storage — the email is still ingested',
    );
    return { key: null, file };
  }
}

/**
 * A download URL for a stored original — but only if the bytes are still there.
 *
 * ── Why the existence check is worth the round trip ───────────────────────
 * Presigning is arithmetic: it signs a key whether or not anything lives at it,
 * and a URL over a missing object is indistinguishable from a working one until
 * the browser asks for it. The review screen then renders an embed that fails
 * silently, and the job card an Open link onto an error page — both of which
 * read as a broken app rather than a missing file.
 *
 * A storage outage returns null too. That is the right way round — saying the
 * document is unavailable is better than handing over a link that will not open.
 */
export async function presignStoredOriginal(key: string | null): Promise<string | null> {
  if (!key) return null;

  try {
    const storage = getStorage();
    if (!(await storage.exists(key))) {
      log.warn({ key }, 'the stored document is gone — nothing to open');
      return null;
    }

    return await storage.presignDownload(key);
  } catch (error) {
    log.warn({ key, error: (error as Error).message }, 'could not presign the stored document');
    return null;
  }
}
