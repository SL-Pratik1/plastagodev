import { useEffect } from 'react';

/**
 * Hides the closed support bubble while the calling screen is mounted.
 *
 * For screens whose main button sits where the bubble does: the driver's job
 * screen (full-width action buttons, `always`) and the portal's Book / Save
 * bars, which only stick to the bottom on a phone (`phone`). An open panel
 * stays (see `styles/index.css`), so hiding never strands a conversation.
 */
export function useHideSupportBubble(where: 'always' | 'phone' = 'always'): void {
  useEffect(() => {
    document.body.dataset.supportBubble = where === 'always' ? 'hidden' : 'phone';
    return () => {
      delete document.body.dataset.supportBubble;
    };
  }, [where]);
}
