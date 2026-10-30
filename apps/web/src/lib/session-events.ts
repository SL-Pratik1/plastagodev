import { serviceErrorCode } from '@/services/service-error';

/**
 * "The server says this session is over" — heard by `SessionExpiry`.
 *
 * The expiry dialog used to open only when its own 8-hour countdown ran out.
 * A session ended any other way (signed out on another device, cookies
 * cleared, the server restarted) left every screen saying "Your session has
 * ended — sign in again" with nothing to press. Any request answered 401 now
 * raises the same dialog, so there is always a way back in.
 */
const target = new EventTarget();

export function reportIfSessionEnded(error: unknown): void {
  if (serviceErrorCode(error) === 'UNAUTHENTICATED') target.dispatchEvent(new Event('ended'));
}

export function onSessionEnded(listener: () => void): () => void {
  target.addEventListener('ended', listener);
  return () => {
    target.removeEventListener('ended', listener);
  };
}
