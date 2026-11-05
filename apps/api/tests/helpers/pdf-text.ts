import { inflateSync } from 'node:zlib';

/**
 * Each piece of text a generated PDF draws, with the font resource it is drawn
 * in — read back out of the document rather than guessed at.
 *
 * pdf-lib compresses page content, so this inflates each stream and walks its
 * `Tf` (set font) and `Tj` (show text) operators in order. `font` is the face —
 * `Helvetica` or `Helvetica-Bold` — with the random suffix pdf-lib gives the
 * resource each time the font changes taken off, so two pieces can be compared.
 */
export function drawnText(pdf: Buffer): Array<{ font: string; text: string }> {
  const drawn: Array<{ font: string; text: string }> = [];

  for (const match of pdf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let body = Buffer.from(match[1] ?? '', 'latin1');
    try {
      body = inflateSync(body);
    } catch {
      // Not compressed — read as is.
    }

    let font = '';
    for (const op of body
      .toString('latin1')
      .matchAll(/\/(\S+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj/g)) {
      if (op[1] !== undefined) font = op[1].replace(/-\d+$/, '');
      else drawn.push({ font, text: Buffer.from(op[2] ?? '', 'hex').toString('latin1') });
    }
  }

  return drawn;
}

/** Every line of text a page draws, one per line — what a reader would see. */
export function textOf(pdf: Buffer): string {
  return drawnText(pdf)
    .map((piece) => piece.text)
    .join('\n');
}
