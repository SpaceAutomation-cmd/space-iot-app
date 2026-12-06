/**
 * Minimal, dependency-free PDF 1.4 writer for tabular reports (Phase 2C).
 *
 * A4 landscape; title and filters on page 1; the table header repeats on every page; zebra rows;
 * "Page i of N" footer; notes after the table. Text uses the standard Helvetica / Courier fonts
 * with WinAnsi encoding (no font files are embedded); characters outside WinAnsi are replaced by
 * ASCII look-alikes or "?". Table cells use Courier so column widths are exact; long cells are
 * truncated with "…" (the full data is in the CSV / Excel export). Content streams are deflated.
 */
import zlib from 'zlib';
import type { Cell, ReportTable } from './reportTable';

const PAGE_W = 842;
const PAGE_H = 595;
const MARGIN = 32;
const USABLE_W = PAGE_W - 2 * MARGIN;
const FOOTER_Y = 22;
const BOTTOM = 40;
const COURIER_EM = 0.6;          // Courier advance width per point of font size
const COL_GAP = 2;               // characters between columns
const MAX_COL_CHARS = 42;

// Unicode → WinAnsi (0x80–0x9F block); 0xA0–0xFF map 1:1 (Latin-1).
const WIN_ANSI: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const FALLBACK: Record<string, string> = { '≥': '>=', '≤': '<=', '→': '->', '←': '<-', '−': '-', '≠': '!=', '✓': 'v', '✗': 'x', '…': '...' };

/** Encode text as a PDF literal string body (WinAnsi bytes as latin1 chars, escaped). */
export function pdfString(text: string): string {
  let out = '';
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0) as number;
    let byte: number | null = null;
    if (cp >= 0x20 && cp < 0x7f) byte = cp;
    else if (cp >= 0xa0 && cp <= 0xff) byte = cp;
    else if (WIN_ANSI[cp] !== undefined) byte = WIN_ANSI[cp];
    else if (cp < 0x20 || cp === 0x7f) byte = 0x20;
    if (byte === null) { out += pdfString(FALLBACK[ch] ?? '?'); continue; }
    const c = String.fromCharCode(byte);
    out += c === '\\' || c === '(' || c === ')' ? `\\${c}` : c;
  }
  return out;
}

const cellText = (v: Cell) => (v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : String(v));
const fit = (s: string, width: number) => (s.length <= width ? s : width <= 1 ? s.slice(0, width) : `${s.slice(0, width - 1)}…`);

interface Layout { fontSize: number; widths: number[] }

/** Column widths in characters and a font size so the table fits the page width. */
export function layoutColumns(t: ReportTable): Layout {
  const sample = t.rows.slice(0, 1000);
  let widths = t.columns.map((c, i) => Math.min(MAX_COL_CHARS, Math.max(c.label.length, 3, ...sample.map((r) => cellText(r[i]).length))));
  const total = () => widths.reduce((a, b) => a + b, 0) + COL_GAP * Math.max(0, widths.length - 1);
  let fontSize = 7.5;
  while (fontSize > 5.5 && total() * COURIER_EM * fontSize > USABLE_W) fontSize = Math.round((fontSize - 0.25) * 100) / 100;
  const avail = Math.floor(USABLE_W / (COURIER_EM * fontSize));
  while (total() > avail) {
    const max = Math.max(...widths);
    if (max <= 4) break;
    widths = widths.map((w) => (w === max ? w - 1 : w));
  }
  return { fontSize, widths };
}

class Page {
  ops: string[] = [];
  text(x: number, y: number, font: string, size: number, s: string, gray = 0) {
    this.ops.push(`${gray} g BT /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfString(s)}) Tj ET`);
  }
  rect(x: number, y: number, w: number, h: number, gray: number) {
    this.ops.push(`${gray} g ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
  }
  line(x1: number, y1: number, x2: number, y2: number, gray = 0.6) {
    this.ops.push(`${gray} G 0.5 w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }
}

/** Render a report table as a PDF document. */
export function toPdf(t: ReportTable, generatedLabel = ''): Buffer {
  const { fontSize, widths } = layoutColumns(t);
  const charW = COURIER_EM * fontSize;
  const lh = Math.round(fontSize * 1.45 * 100) / 100;
  const xs: number[] = [];
  widths.reduce((x, w) => { xs.push(x); return x + (w + COL_GAP) * charW; }, MARGIN);
  const tableW = Math.min(USABLE_W, (widths.reduce((a, b) => a + b, 0) + COL_GAP * (widths.length - 1)) * charW);

  const pages: Page[] = [];
  let page = new Page();
  let y = 0;
  const startPage = (first: boolean) => {
    page = new Page();
    pages.push(page);
    y = PAGE_H - MARGIN - 6;
    page.text(MARGIN, y, 'F2', first ? 14 : 10, first ? t.title : `${t.title} (continued)`);
    y -= first ? 18 : 14;
    if (first) {
      for (const [k, v] of t.meta) {
        page.text(MARGIN, y, 'F2', 8, `${k}:`, 0.25);
        page.text(MARGIN + 92, y, 'F1', 8, v, 0.25);
        y -= 11;
      }
      y -= 4;
    }
  };
  const header = () => {
    page.rect(MARGIN - 2, y - lh * 0.3, tableW + 4, lh, 0.88);
    t.columns.forEach((c, i) => page.text(xs[i], y, 'F4', fontSize, fit(c.label, widths[i])));
    y -= lh;
    page.line(MARGIN - 2, y + lh * 0.55, MARGIN + tableW + 2, y + lh * 0.55);
  };

  startPage(true);
  header();
  if (!t.rows.length) {
    page.text(MARGIN, y - 4, 'F1', 9, 'No data for the selected filters.', 0.35);
    y -= 18;
  }
  t.rows.forEach((r, ri) => {
    if (y < BOTTOM + lh) { startPage(false); header(); }
    if (ri % 2 === 1) page.rect(MARGIN - 2, y - lh * 0.3, tableW + 4, lh, 0.96);
    r.forEach((v, i) => { if (i < widths.length) page.text(xs[i], y, 'F3', fontSize, fit(cellText(v), widths[i])); });
    y -= lh;
  });

  if (t.notes.length) {
    y -= 8;
    if (y < BOTTOM + 24) startPage(false);
    page.text(MARGIN, y, 'F2', 8, 'Notes', 0.25);
    y -= 11;
    const maxChars = Math.floor(USABLE_W / (0.5 * 7.5));   // Helvetica ~0.5 em average
    for (const note of t.notes) {
      for (let i = 0; i < note.length || i === 0; i += maxChars) {
        if (y < BOTTOM) startPage(false);
        page.text(MARGIN, y, 'F1', 7.5, note.slice(i, i + maxChars), 0.25);
        y -= 10;
        if (!note.length) break;
      }
    }
  }

  pages.forEach((p, i) => {
    p.line(MARGIN, FOOTER_Y + 9, PAGE_W - MARGIN, FOOTER_Y + 9, 0.8);
    p.text(MARGIN, FOOTER_Y, 'F1', 7, `SpaceIoT · ${t.title}${generatedLabel ? ` · ${generatedLabel}` : ''}`, 0.4);
    p.text(PAGE_W - MARGIN - 60, FOOTER_Y, 'F1', 7, `Page ${i + 1} of ${pages.length}`, 0.4);
  });

  // ── Assemble objects ──
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => { objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body); return objects.length; };
  const catalogId = add('');   // placeholder, filled below
  const pagesId = add('');
  const fonts = ['Helvetica', 'Helvetica-Bold', 'Courier', 'Courier-Bold'].map((f) =>
    add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`));
  const fontRes = `<< /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R /F3 ${fonts[2]} 0 R /F4 ${fonts[3]} 0 R >>`;
  const pageIds: number[] = [];
  for (const p of pages) {
    const content = zlib.deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'));
    const streamId = add(Buffer.concat([
      Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream', 'latin1'),
    ]));
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font ${fontRes} >> /Contents ${streamId} 0 R >>`));
  }
  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`, 'latin1');
  const d = new Date();
  const pdfDate = `D:${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`;
  const infoId = add(`<< /Title (${pdfString(t.title)}) /Producer (SpaceIoT) /CreationDate (${pdfDate}) >>`);

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0].length;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${offset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}
