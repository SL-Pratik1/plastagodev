import {
  BookingConfirmationWriteSchema,
  DEFAULT_BOOKING_CONFIRMATIONS,
  bookingConfirmationIssues,
  bookingConfirmationPlaceholderProblems,
  formatBookingFee,
  renderBookingConfirmation,
  renderBookingConfirmations,
} from '@plastago/shared';
import { describe, expect, it } from 'vitest';

/**
 * "Confirm before you book" (client, 7 Dec) — the shared render and checks
 * that both the API and the Settings preview use, so what the Super Admin
 * previews is word for word what a customer reads.
 */

const FEES = { futileFee: '120.00', contaminationFee: '90.00' };

describe('the default wording', () => {
  it('reads exactly as the booking form did before 7 Dec, at the standard prices', () => {
    const box = renderBookingConfirmations(DEFAULT_BOOKING_CONFIRMATIONS, FEES);
    expect(box).toEqual({
      title: 'Confirm before you book',
      intro:
        'These three confirmations are recorded against your name and the time you made them. If the truck arrives and one of them is not true, a $120 futile fee applies.',
      readyLabel: 'The plasterboard will be stacked and ready on this date',
      readyHint: "Not still on the walls, not behind other trades' materials.",
      accessLabel: 'A truck can get to the pile',
      accessHint: 'This is the single most common reason a pickup fails.',
      cleanLabel: 'The plasterboard is free of timber, insulation and other waste',
      cleanHint: 'Contaminated loads carry a $90 charge and are photographed on site.',
    });
  });

  it('passes its own placeholder check', () => {
    expect(bookingConfirmationIssues(DEFAULT_BOOKING_CONFIRMATIONS)).toEqual([]);
    expect(BookingConfirmationWriteSchema.safeParse(DEFAULT_BOOKING_CONFIRMATIONS).success).toBe(
      true,
    );
  });
});

describe('formatBookingFee', () => {
  it('says whole dollars without cents, and cents when there are some', () => {
    expect(formatBookingFee('120.00')).toBe('$120');
    expect(formatBookingFee('120')).toBe('$120');
    expect(formatBookingFee('97.5')).toBe('$97.50');
    expect(formatBookingFee('97.50')).toBe('$97.50');
    expect(formatBookingFee('0.05')).toBe('$0.05');
    expect(formatBookingFee('1200.00')).toBe('$1,200');
    expect(formatBookingFee('89.9999')).toBe('$90');
  });

  it('has nothing to show for no amount, zero, or something that is not money', () => {
    expect(formatBookingFee(null)).toBeNull();
    expect(formatBookingFee(undefined)).toBeNull();
    expect(formatBookingFee('0.00')).toBeNull();
    expect(formatBookingFee('-5.00')).toBeNull();
    expect(formatBookingFee('ten')).toBeNull();
  });
});

describe('renderBookingConfirmation', () => {
  it('fills both placeholders, as often as they appear', () => {
    expect(
      renderBookingConfirmation('{futileFee} or {contaminationFee}, then {futileFee} again', {
        futileFee: '135.00',
        contaminationFee: '97.50',
      }),
    ).toBe('$135 or $97.50, then $135 again');
  });

  it('leaves a missing fee out and tidies the gap — never "$0"', () => {
    const box = renderBookingConfirmations(DEFAULT_BOOKING_CONFIRMATIONS, {
      futileFee: null,
      contaminationFee: '0.00',
    });
    expect(box.intro).toBe(
      'These three confirmations are recorded against your name and the time you made them. If the truck arrives and one of them is not true, a futile fee applies.',
    );
    expect(box.cleanHint).toBe('Contaminated loads carry a charge and are photographed on site.');
  });

  it('closes the gap before punctuation and trims the ends', () => {
    expect(renderBookingConfirmation('The fee is {futileFee}.', { ...FEES, futileFee: null })).toBe(
      'The fee is.',
    );
    expect(renderBookingConfirmation('{futileFee} applies', { ...FEES, futileFee: null })).toBe(
      'applies',
    );
  });

  it('leaves the spacing alone when every fee has an amount', () => {
    expect(renderBookingConfirmation('Two  spaces, {futileFee}', FEES)).toBe('Two  spaces, $120');
  });

  it('leaves an unknown placeholder as it was (the API refuses to save one)', () => {
    expect(renderBookingConfirmation('A {fee} here', FEES)).toBe('A {fee} here');
  });
});

describe('bookingConfirmationPlaceholderProblems', () => {
  it('passes plain text and the two known placeholders', () => {
    expect(bookingConfirmationPlaceholderProblems('No braces at all')).toEqual([]);
    expect(bookingConfirmationPlaceholderProblems('{futileFee} and {contaminationFee}')).toEqual(
      [],
    );
  });

  it('names an unknown placeholder and the ones that work', () => {
    expect(bookingConfirmationPlaceholderProblems('A {fee} applies')).toEqual([
      '{fee} is not something this box can fill in — use {futileFee} or {contaminationFee}',
    ]);
  });

  it('catches the wrong case, spaces inside and empty braces', () => {
    expect(bookingConfirmationPlaceholderProblems('{FutileFee}')).toHaveLength(1);
    expect(bookingConfirmationPlaceholderProblems('{ futileFee }')).toHaveLength(1);
    expect(bookingConfirmationPlaceholderProblems('{}')).toHaveLength(1);
  });

  it('points somebody used to the SMS templates at single braces', () => {
    expect(bookingConfirmationPlaceholderProblems('a {{futileFee}} fee')).toEqual([
      'Use single braces: {futileFee}, not {{futileFee}}',
    ]);
  });

  it('reports a repeated mistake once', () => {
    expect(bookingConfirmationPlaceholderProblems('{fee} and {fee}')).toHaveLength(1);
  });

  it('catches a brace left open or shut on its own (final QA, 7 Dec)', () => {
    const unclosed = 'A brace is not closed — write {futileFee} or {contaminationFee} in full';
    expect(bookingConfirmationPlaceholderProblems('Fee is {futileFee.')).toEqual([unclosed]);
    expect(bookingConfirmationPlaceholderProblems('Fee is futileFee}')).toEqual([unclosed]);
    expect(bookingConfirmationPlaceholderProblems('{futileFee} then {')).toEqual([unclosed]);
    expect(bookingConfirmationPlaceholderProblems('{futileFee} and {contaminationFee}')).toEqual(
      [],
    );
  });
});

describe('BookingConfirmationWriteSchema', () => {
  it('trims every piece', () => {
    const parsed = BookingConfirmationWriteSchema.parse({
      ...DEFAULT_BOOKING_CONFIRMATIONS,
      title: '  Before you book  ',
    });
    expect(parsed.title).toBe('Before you book');
  });

  it('needs a title and all three labels, but not the intro or the hints', () => {
    const result = BookingConfirmationWriteSchema.safeParse({
      title: ' ',
      intro: '',
      readyLabel: '',
      readyHint: '',
      accessLabel: '',
      accessHint: '',
      cleanLabel: '',
      cleanHint: '',
    });
    expect(result.success).toBe(false);
    const paths = result.error?.issues.map((issue) => issue.path.join('.'));
    expect(paths).toEqual(['title', 'readyLabel', 'accessLabel', 'cleanLabel']);
    expect(result.error?.issues[0]?.message).toBe('Give the box a title');
  });

  it('refuses an unknown placeholder against the field it is in', () => {
    const result = BookingConfirmationWriteSchema.safeParse({
      ...DEFAULT_BOOKING_CONFIRMATIONS,
      cleanHint: 'A {contamination} charge applies',
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        path: ['cleanHint'],
        message:
          '{contamination} is not something this box can fill in — use {futileFee} or {contaminationFee}',
      }),
    ]);
  });

  it('holds each piece to its length', () => {
    const result = BookingConfirmationWriteSchema.safeParse({
      ...DEFAULT_BOOKING_CONFIRMATIONS,
      title: 'x'.repeat(81),
    });
    expect(result.error?.issues[0]?.message).toBe('Keep this to 80 characters or fewer');
  });
});
