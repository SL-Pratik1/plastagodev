/**
 * What a text message can carry, and what it costs.
 *
 * Moved here from `notice-messages.ts` unchanged (5 Nov) so the SMS templates
 * measure and clean a text exactly the way the built-in messages always have.
 *
 * ── Why this matters ───────────────────────────────────────────────────────
 * The GSM-7 alphabet. A single character outside it — an em dash, a curly
 * apostrophe, the ² in m² — switches the WHOLE message to UCS-2, where one SMS
 * holds 70 characters instead of 160 and every send is billed two or three
 * times over.
 */

const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡' +
  'ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
/** These cost two characters each. */
const GSM_EXTENDED = '^{}\\[~]|€';

/** One SMS on its own; a longer one is split into parts that each lose 7 to the joining header. */
const SINGLE_GSM = 160;
const PART_GSM = 153;
const SINGLE_UCS2 = 70;
const PART_UCS2 = 67;

/** Whether `body` goes out as ONE standard SMS: GSM-7 and at most 160 characters. */
export function fitsOneSms(body: string): boolean {
  let length = 0;
  for (const character of body) {
    if (GSM_EXTENDED.includes(character)) length += 2;
    else if (GSM_BASIC.includes(character)) length += 1;
    else return false;
  }
  return length <= SINGLE_GSM;
}

/**
 * How long `body` is as the network counts it, and how many SMS it is billed
 * as. A character outside GSM-7 makes the whole text UCS-2.
 */
export function smsLength(body: string): { characters: number; segments: number } {
  let gsm = 0;
  let unicode = false;
  for (const character of body) {
    if (GSM_EXTENDED.includes(character)) gsm += 2;
    else if (GSM_BASIC.includes(character)) gsm += 1;
    else unicode = true;
  }

  if (unicode) {
    // UCS-2 counts UTF-16 code units — an emoji is two.
    const characters = body.length;
    return {
      characters,
      segments: characters <= SINGLE_UCS2 ? 1 : Math.ceil(characters / PART_UCS2),
    };
  }
  return { characters: gsm, segments: gsm <= SINGLE_GSM ? 1 : Math.ceil(gsm / PART_GSM) };
}

/** The usual suspects from keyboards and address books, swapped for plain ones. */
function plainPunctuation(text: string): string {
  return text
    .replace(/[‘’‚‛`]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/…/g, '...')
    .replace(/²/g, '2');
}

/** What survives into a text — GSM-7, basic or extended. */
const UNSENDABLE = /[^\n\r -~£¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà€]/gu;

/**
 * Typed text made safe for GSM-7 — the characters people's keyboards and
 * address books slip in (curly quotes, dashes, a superscript two). Anything
 * still outside the alphabet is dropped.
 */
export function smsSafe(text: string): string {
  return plainPunctuation(text).replace(/\s/g, ' ').replace(UNSENDABLE, '');
}

/**
 * The characters in `text` that cannot go in a text at all — what `smsSafe`
 * would silently drop. An emoji, say. Each listed once, in order.
 */
export function unsendableCharacters(text: string): string[] {
  const found = plainPunctuation(text).replace(/\s/g, ' ').match(UNSENDABLE) ?? [];
  return [...new Set(found)];
}
