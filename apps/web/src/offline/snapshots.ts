import type { Session } from '@plastago/shared';
import { isServiceError } from '@/services/service-error';
import { db } from './db';

/**
 * Whose reads are being saved. Every key is filed under the signed-in driver,
 * so one driver's run sheet can never be handed to another on a shared phone —
 * even if the first one's session simply ran out instead of being signed out.
 * Nothing is saved or served until the driver shell has said who is signed in.
 */
let owner: string | null = null;

export function setSnapshotOwner(userId: string | null): void {
  owner = userId;
}

/**
 * Read from the server, and fall back to the last good answer with no signal.
 *
 * Every successful read is written to IndexedDB under `key`. When the next read
 * fails because the phone is offline (or the request timed out), that copy is
 * returned instead, so a driver reopening the app in a dead spot still sees
 * their run sheet and the job they were on. Any other failure — not found, not
 * allowed — is thrown as it was: a stale copy is not an answer to "that job is
 * no longer yours".
 *
 * Never fails because of the cache itself. IndexedDB can be blocked or full;
 * the server's answer still goes back to the screen.
 */
export async function readThrough<T>(key: string, fetch: () => Promise<T>): Promise<T> {
  const ownedKey = owner === null ? null : `${owner}:${key}`;
  try {
    const fresh = await fetch();
    if (ownedKey !== null) {
      await db.snapshots
        .put({ key: ownedKey, value: fresh, savedAt: new Date().toISOString() })
        .catch(() => undefined);
    }
    return fresh;
  } catch (error) {
    if (ownedKey === null || !isNoSignal(error)) throw error;
    const saved = await db.snapshots.get(ownedKey).catch(() => undefined);
    if (saved === undefined) throw error;
    return saved.value as T;
  }
}

/** True when a request failed for want of signal, not because the server said no. */
export function isNoSignal(error: unknown): boolean {
  return isServiceError(error) && (error.code === 'OFFLINE' || error.code === 'TIMEOUT');
}

/*
 * Who is signed in, kept on the phone.
 *
 * Without it, reopening the driver app in a dead spot asked the server who was
 * signed in, got no answer, and showed the sign-in screen — which needs signal
 * to send a code. The driver was locked out of a run that was saved right here.
 *
 * Only ever read when the server cannot be reached. The server still decides:
 * if the session ended meanwhile, the first request once signal returns is
 * refused and the app asks the driver to sign in again.
 */
const SESSION_KEY = 'session';

export async function saveSession(session: Session | null): Promise<void> {
  try {
    if (session === null) await db.snapshots.delete(SESSION_KEY);
    else
      await db.snapshots.put({
        key: SESSION_KEY,
        value: session,
        savedAt: new Date().toISOString(),
      });
  } catch {
    // Like every saved read: a blocked or full IndexedDB never breaks sign-in.
  }
}

export async function savedSession(): Promise<Session | null> {
  const saved = await db.snapshots.get(SESSION_KEY).catch(() => undefined);
  return (saved?.value as Session | undefined) ?? null;
}

/**
 * Forget every saved read. Called on sign-out, so the next driver to use a
 * shared phone never sees the last one's run sheet offline.
 */
export async function clearReadSnapshots(): Promise<void> {
  await db.snapshots.clear().catch(() => undefined);
}
