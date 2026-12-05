// A small hand-built PDF writer for the approval record (R38). No library, no scripts.
// Every cell is written as plain text inside a content stream: the file has no JavaScript, no links, no
// form fields, no embedded files and no actions, so a cell can never run anything. Text is limited to
// Latin-1 (other characters become "?"), and backslash and parentheses are escaped.

const PAGE_W = 842; // A4 landscape, in points
const PAGE_H = 595;
const MARGIN = 36;
const FONT = 8;
const LEAD = 10.5;
const TITLE_SIZE = 14;

/** Escape for a PDF literal string and keep to Latin-1 printable characters. */
export function pdfText(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  let out = '';
  for (const ch of s.normalize('NFC')) {
    const code = ch.codePointAt(0)!;
    if (ch === '\\' || ch === '(' || ch === ')') out += '\\' + ch;
    else if (code === 9 || code === 10 || code === 13) out += ' ';
    else if (code >= 32 && code <= 126) out += ch;
    else if (code >= 160 && code <= 255) out += `\\${code.toString(8).padStart(3, '0')}`;
    else out += '?';
  }
  return out;
}

/** Break text into lines of at most `max` characters, splitting long words. */
export function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  for (const para of text.replace(/\r/g, '').split('\n')) {
    let line = '';
    for (let word of para.split(/\s+/).filter(Boolean)) {
      while (word.length > max) {
        if (line) { lines.push(line); line = ''; }
        lines.push(word.slice(0, max));
        word = word.slice(max);
      }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= max) line += ' ' + word;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines.length ? lines : [''];
}

export interface PdfTable {
  title: string;
  subtitle?: string;
  header: readonly string[];
  rows: readonly (readonly unknown[])[];
  /** Relative column widths. */
  widths: readonly number[];
}

/** One PDF (bytes) with the table across as many pages as needed, header repeated on each page. */
export function tableToPdf(t: PdfTable): Uint8Array {
  const usable = PAGE_W - 2 * MARGIN;
  const total = t.widths.reduce((a, b) => a + b, 0);
  const colW = t.widths.map((w) => (w / total) * usable);
  const colX = colW.map((_, i) => MARGIN + colW.slice(0, i).reduce((a, b) => a + b, 0));
  const maxChars = colW.map((w) => Math.max(4, Math.floor((w - 6) / (FONT * 0.52))));

  const pages: string[][] = [];
  let ops: string[] = [];
  let y = 0;
  const newPage = (first: boolean) => {
    ops = [];
    pages.push(ops);
    y = PAGE_H - MARGIN;
    if (first) {
      ops.push(`BT /F2 ${TITLE_SIZE} Tf ${MARGIN} ${y - TITLE_SIZE} Td (${pdfText(t.title)}) Tj ET`);
      y -= TITLE_SIZE + 6;
      if (t.subtitle) {
        ops.push(`BT /F1 ${FONT} Tf ${MARGIN} ${y - FONT} Td (${pdfText(t.subtitle)}) Tj ET`);
        y -= LEAD + 6;
      }
    }
    t.header.forEach((h, i) => ops.push(`BT /F2 ${FONT} Tf ${colX[i]} ${y - FONT} Td (${pdfText(h)}) Tj ET`));
    y -= LEAD + 2;
    ops.push(`${MARGIN} ${y + 2} m ${PAGE_W - MARGIN} ${y + 2} l S`);
  };
  newPage(true);
  for (const row of t.rows) {
    const cells = t.header.map((_, i) => wrap(String(row[i] ?? ''), maxChars[i]!));
    const h = Math.max(...cells.map((c) => c.length)) * LEAD + 3;
    if (y - h < MARGIN + 14) newPage(false);
    cells.forEach((lines, i) =>
      lines.forEach((ln, k) => {
        if (ln) ops.push(`BT /F1 ${FONT} Tf ${colX[i]} ${y - FONT - k * LEAD} Td (${pdfText(ln)}) Tj ET`);
      }),
    );
    y -= h;
  }
  pages.forEach((p, i) => p.push(`BT /F1 7 Tf ${PAGE_W / 2 - 20} ${MARGIN - 18} Td (Page ${i + 1} of ${pages.length}) Tj ET`));

  // Objects: 1 catalog, 2 pages, 3 and 4 fonts, then a page and its content stream for each page.
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  pages.forEach((p, i) => {
    const stream = p.join('\n');
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // All characters are ASCII (Latin-1 is written as octal escapes), so one byte per character.
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0));
}
