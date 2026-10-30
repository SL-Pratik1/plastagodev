import { cn } from '@plastago/ui';

export interface BrandMarkProps {
  /**
   * `light` is the white cut, for the dark sidebar and dark backgrounds — always
   * white. `dark` (the default) is the green logo on light backgrounds, which
   * switches to the white cut in dark mode, where green on near-black vanished.
   */
  tone?: 'dark' | 'light';
  /** `mark` is the recycling glyph alone — for collapsed rails and avatars. */
  variant?: 'wordmark' | 'mark';
  /** Set when adjacent text already says "PlastaGo", to avoid a double read. */
  decorative?: boolean;
  className?: string;
}

/**
 * The PlastaGo logo.
 *
 * The artwork is the client's own primary RGB logo — a `#193920` wordmark whose
 * final "o" is a two-arrow recycling loop. Two things follow from that shape:
 *
 *  • It is very wide (about 5.8:1), so a collapsed sidebar or an avatar slot
 *    needs the glyph on its own. That is the `mark` variant, cut from the same
 *    artwork so the curves match exactly rather than being redrawn.
 *  • The wordmark is a single solid colour, so a white cut is a recolour rather
 *    than a different asset. Both are committed, because tinting a PNG with CSS
 *    filters produces a grey-white, not white.
 *
 * Sized by height in CSS; width follows the intrinsic ratio.
 *
 * ⚠️ One trap worth knowing: inside a **column** flex container, the default
 * `align-items: stretch` pulls the image's width to fill the parent and the
 * wordmark comes out visibly stretched. `w-auto` does not save you — stretch
 * only stands down when the cross-size is something other than `auto`. Add
 * `self-start` (or `items-start` on the parent) in that case, as
 * `auth-layout.tsx` does.
 */
export function BrandMark({
  tone = 'dark',
  variant = 'wordmark',
  decorative = false,
  className,
}: BrandMarkProps) {
  const dark = variant === 'mark' ? 'plastago-mark.png' : 'plastago-wordmark.png';
  const light = variant === 'mark' ? 'plastago-mark-light.png' : 'plastago-wordmark-light.png';
  const size = variant === 'mark' ? 'h-8' : 'h-7';

  const image = (file: string, imageClass: string, cut?: 'dark' | 'light') => (
    <img
      src={`/brand/${file}`}
      alt={decorative ? '' : 'PlastaGo'}
      aria-hidden={decorative || undefined}
      // Above the fold on the sign-in screen and in every page header, so it
      // must not be lazy — a logo that pops in reads as a slow app.
      loading="eager"
      decoding="async"
      className={imageClass}
      data-brand-cut={cut}
    />
  );

  if (tone === 'light') return image(light, cn('w-auto select-none', size, className));

  /*
   * Both cuts, one shown per theme. The caller's classes — height, and any
   * `md:hidden` — go on the wrapper so they act on whichever is showing; only
   * one image is ever displayed, so a screen reader hears "PlastaGo" once.
   *
   * ⚠️ Not `dark:` utilities: those key off the `.dark` class, which is absent
   * when the theme follows the phone, so a phone set to dark kept the dark-green
   * logo on a dark header. The `[data-brand-cut]` rules in `styles/index.css`
   * follow all three theme states, as the colour tokens do.
   */
  return (
    <span className={cn('inline-flex shrink-0 select-none', size, className)}>
      {image(dark, 'h-full w-auto', 'dark')}
      {image(light, 'h-full w-auto', 'light')}
    </span>
  );
}
