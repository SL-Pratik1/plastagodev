import { CloudOffIcon, CloudUploadIcon } from 'lucide-react';
import { useOnlineStatus } from '@/offline/use-offline-state';

export interface OfflineBannerProps {
  /**
   * `driver`: work keeps going with no signal and is sent later, so the banner
   * says so and counts what is waiting. `office`: nothing can be saved offline,
   * so the banner says that instead.
   */
  surface: 'driver' | 'office';
  /** Changes on this phone not yet received by the office (driver only). */
  waiting?: number;
}

/**
 * The one line that tells somebody they have no signal.
 *
 * Before this, the driver app went quiet offline: taps were saved on the phone
 * but nothing on screen said so, and nothing said how many were still to send.
 * The portal and console said nothing at all — a booking just span.
 *
 * Renders nothing when online with nothing waiting.
 */
export function OfflineBanner({ surface, waiting = 0 }: OfflineBannerProps) {
  const online = useOnlineStatus();

  if (online && waiting === 0) return null;

  const waitingText = `${String(waiting)} change${waiting === 1 ? '' : 's'} waiting to send`;

  if (online) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 border-b border-border bg-muted px-4 py-2 text-xs text-muted-foreground"
      >
        <CloudUploadIcon aria-hidden className="size-4 shrink-0" />
        Sending — {waitingText}.
      </p>
    );
  }

  return (
    <p
      role="status"
      className="flex items-center gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2 text-xs font-medium text-foreground"
    >
      <CloudOffIcon aria-hidden className="size-4 shrink-0 text-warning" />
      {surface === 'driver'
        ? `No signal. Keep working — your changes are saved on this phone${waiting > 0 ? ` (${waitingText})` : ''} and send when you are back in coverage.`
        : 'You are offline. Pages you have already opened may still show, but nothing can be saved until you reconnect.'}
    </p>
  );
}
