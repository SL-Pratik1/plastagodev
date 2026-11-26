import { cn } from '@plastago/ui';
import { MapPinIcon, MapPinOffIcon } from 'lucide-react';
import { useLocationSharing } from '@/features/driver/use-location-sharing';

/**
 * Shares the driver's position while a run is started (25 Nov), and says so.
 *
 * A driver should never wonder whether the office can see them: the pin shows
 * while their position is going out, and a warning when the phone has refused
 * location. Nothing at all when no run is started — nothing is being sent.
 */
export function LocationStatus() {
  const state = useLocationSharing();

  if (state === 'off') return null;

  if (state === 'blocked') {
    return (
      <span
        role="status"
        title="Location is blocked on this phone, so the office cannot see you on the map. Allow location for this app in your phone's settings."
        className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground"
      >
        <MapPinOffIcon aria-hidden className="size-4 text-warning" />
        <span className="hidden sm:inline">Location blocked</span>
        <span className="sr-only sm:hidden">Location blocked</span>
      </span>
    );
  }

  return (
    <span
      role="status"
      title={
        state === 'sharing'
          ? 'Your location is going to the office every 30 seconds while your run is started.'
          : 'Getting your location for the office…'
      }
      className="flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground"
    >
      <MapPinIcon
        aria-hidden
        className={cn('size-4', state === 'sharing' ? 'text-success' : 'text-muted-foreground')}
      />
      <span className="hidden sm:inline">Location on</span>
      <span className="sr-only sm:hidden">Location on</span>
    </span>
  );
}
