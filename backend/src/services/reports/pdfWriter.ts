/**
 * Dependency-free PDF 1.4 writer for tabular reports (Groundwater Monitoring and 4G controller
 * reports both render through toPdf).
 *
 * Layout (A4 landscape):
 *   - page 1: branded header (Space Automation logo, "Space Automation" / "SpaceIoT Industrial
 *     SCADA" on the left; report title and generation time on the right; navy + sky divider), then
 *     the metadata in a boxed two-column summary card;
 *   - page 2+: compact continuation header;
 *   - table: navy header row with white bold labels wrapped to at most two lines, zebra rows, light
 *     grid lines, numbers right-aligned, text left-aligned; the header repeats on every page;
 *   - notes in a tinted callout box; footer rule with "Space Automation • SpaceIoT SCADA —
 *     Generated …" and "Page X of Y".
 *
 * Zero overlap: every string is measured with the Helvetica / Helvetica-Bold advance widths (AFM,
 * WinAnsi) and wrapped or truncated with "…" to the box it is drawn in: metadata labels and values,
 * header lines and cells. Characters without a known width are measured generously, so an
 * estimate can only leave extra space, never cause a collision. The full data stays in CSV / Excel.
 *
 * Text uses the standard Type 1 fonts with WinAnsi encoding (no font files embedded); characters
 * outside WinAnsi become ASCII look-alikes or "?". Content streams are deflated.
 */
import zlib from 'zlib';
import type { Cell, ReportColumn, ReportTable } from './reportTable';
import { loadLogo, PdfImage } from './pdfLogo';

const PAGE_W = 842;
const PAGE_H = 595;
const MARGIN = 32;
const USABLE_W = PAGE_W - 2 * MARGIN;
const TOP = PAGE_H - MARGIN;
const FOOTER_Y = 20;
const BOTTOM = 44;                 // lowest baseline for content (footer rule sits below)

export const BRAND = { company: 'Space Automation', product: 'SpaceIoT Industrial SCADA', footer: 'Space Automation • SpaceIoT SCADA' } as const;

type RGB = readonly [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
export const COLORS = {
  navy: hex('#0F172A'), slate800: hex('#1E293B'), slate600: hex('#475569'), slate500: hex('#64748B'),
  sky: hex('#0EA5E9'), white: hex('#FFFFFF'), zebra: hex('#F8FAFC'), grid: hex('#E2E8F0'),
  cardBg: hex('#F8FAFC'), cardBorder: hex('#CBD5E1'), noteBg: hex('#F0F9FF'), noteBorder: hex('#BAE6FD'),
} as const;

// ─── Encoding ───────────────────────────────────────────────────────────────────

// Unicode → WinAnsi (0x80–0x9F block); 0xA0–0xFF map 1:1 (Latin-1).
const WIN_ANSI: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};
const FALLBACK: Record<string, string> = { '≥': '>=', '≤': '<=', '→': '->', '←': '<-', '−': '-', '≠': '!=', '✓': 'v', '✗': 'x', '…': '...' };

/** Text → WinAnsi byte values (the bytes the PDF will draw). */
export function encodeWinAnsi(text: string): number[] {
  const out: number[] = [];
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0) as number;
    let byte: number | null = null;
    if (cp >= 0x20 && cp < 0x7f) byte = cp;
    else if (cp >= 0xa0 && cp <= 0xff) byte = cp;
    else if (WIN_ANSI[cp] !== undefined) byte = WIN_ANSI[cp];
    else if (cp < 0x20 || cp === 0x7f) byte = 0x20;
    if (byte === null) out.push(...encodeWinAnsi(FALLBACK[ch] ?? '?'));
    else out.push(byte);
  }
  return out;
}

/** Encode text as a PDF literal string body (WinAnsi bytes as latin1 chars, escaped). */
export function pdfString(text: string): string {
  let out = '';
  for (const byte of encodeWinAnsi(text)) {
    const c = String.fromCharCode(byte);
    out += c === '\\' || c === '(' || c === ')' ? `\\${c}` : c;
  }
  return out;
}

// ─── Metrics (Adobe AFM advance widths, 1/1000 em, codes 0x20–0x7E) ─────────────

const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const HELVETICA_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];
// Known WinAnsi extras; any other non-ASCII byte is measured generously (wider than any real glyph
// we use) so the estimate can only add space.
const EXTRA: Record<number, [number, number]> = {
  0x85: [1000, 1000], 0x95: [350, 350], 0x96: [556, 556], 0x97: [1000, 1000],
  0xa0: [278, 278], 0xb0: [400, 400], 0xb2: [333, 333], 0xb3: [333, 333], 0xb7: [278, 278],
};
const GENEROUS = 1000;

export type FontKey = 'F1' | 'F2';   // F1 Helvetica, F2 Helvetica-Bold

/** Width of `text` in points, drawn in `font` at `size`. */
export function measure(text: string, font: FontKey, size: number): number {
  const table = font === 'F2' ? HELVETICA_BOLD : HELVETICA;
  let units = 0;
  for (const b of encodeWinAnsi(text)) {
    if (b >= 0x20 && b <= 0x7e) units += table[b - 0x20];
    else units += EXTRA[b]?.[font === 'F2' ? 1 : 0] ?? GENEROUS;
  }
  return (units * size) / 1000;
}

const ELLIPSIS = '…';

/** `text`, or its longest prefix + "…", that fits `maxW`; '' if not even "…" fits. */
export function fitText(text: string, maxW: number, font: FontKey, size: number): string {
  if (measure(text, font, size) <= maxW) return text;
  const chars = [...text];
  let lo = 0, hi = chars.length;
  while (lo < hi) {   // longest n with measure(prefix(n) + …) <= maxW
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(chars.slice(0, mid).join('').trimEnd() + ELLIPSIS, font, size) <= maxW) lo = mid; else hi = mid - 1;
  }
  if (lo === 0) return measure(ELLIPSIS, font, size) <= maxW ? ELLIPSIS : '';
  return chars.slice(0, lo).join('').trimEnd() + ELLIPSIS;
}

/** Word-wrap into at most `maxLines` lines of width <= maxW (long words break; the last line is ellipsised). */
export function wrapText(text: string, maxW: number, font: FontKey, size: number, maxLines: number): string[] {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  const pushWord = (w: string) => {
    // A single word wider than the line is broken by characters.
    let rest = w;
    while (measure(rest, font, size) > maxW && rest.length > 1) {
      const chars = [...rest];
      let n = chars.length - 1;
      while (n > 1 && measure(chars.slice(0, n).join(''), font, size) > maxW) n--;
      lines.push(chars.slice(0, n).join(''));
      rest = chars.slice(n).join('');
    }
    cur = rest;
  };
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (measure(next, font, size) <= maxW) { cur = next; continue; }
    if (cur) lines.push(cur);
    cur = '';
    pushWord(w);
  }
  if (cur || !lines.length) lines.push(cur);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = fitText(`${lines.slice(maxLines - 1).join(' ')}`, maxW, font, size);
  if (kept[maxLines - 1] === lines[maxLines - 1]) kept[maxLines - 1] = fitText(`${lines[maxLines - 1]}${ELLIPSIS}`, maxW, font, size);
  return kept;
}

const cellText = (v: Cell) => (v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : String(v));

// ─── Metadata card ──────────────────────────────────────────────────────────────

const META_FONT = 7.5;
const META_LH = 10.5;
const CARD_PAD = 9;
const CARD_COL_GAP = 20;
const LABEL_GAP = 8;

export interface MetaItem { label: string; labelX: number; labelW: number; valueX: number; valueW: number; lines: string[]; y: number }
export interface MetaLayout { items: MetaItem[]; height: number }

/** Two-column summary card: each column's label width is measured, values wrap (<= 3 lines). y is relative to the card top. */
export function layoutMeta(meta: Array<[string, string]>, x = MARGIN, width = USABLE_W): MetaLayout {
  const colW = (width - 2 * CARD_PAD - CARD_COL_GAP) / 2;
  const half = Math.ceil(meta.length / 2);
  const cols = [meta.slice(0, half), meta.slice(half)];
  const items: MetaItem[] = [];
  let height = 0;
  cols.forEach((col, ci) => {
    if (!col.length) return;
    const colX = x + CARD_PAD + ci * (colW + CARD_COL_GAP);
    const labelW = Math.min(Math.max(...col.map(([k]) => measure(`${k}:`, 'F2', META_FONT))), colW * 0.5);
    const valueX = colX + labelW + LABEL_GAP;
    const valueW = colX + colW - valueX;
    let y = CARD_PAD;
    for (const [k, v] of col) {
      const lines = wrapText(v, valueW, 'F1', META_FONT, 3);
      items.push({ label: fitText(`${k}:`, labelW, 'F2', META_FONT), labelX: colX, labelW, valueX, valueW, lines, y });
      y += lines.length * META_LH + 2;
    }
    height = Math.max(height, y - 2 + CARD_PAD);
  });
  return { items, height: meta.length ? height : 0 };
}

// ─── Table layout ───────────────────────────────────────────────────────────────

export const CELL_PAD = 4;
const HEADER_FONT = 7;
const HEADER_LH = 8.75;
const MIN_COL = 30;
const MAX_COL = 200;
const MAX_FONT = 7.5;
const MIN_FONT = 6;

export interface TableLayout {
  fontSize: number;
  rowH: number;
  headerH: number;
  x: number[];
  widths: number[];
  align: Array<'left' | 'right'>;
  headerLines: string[][];
}

/** Natural two-line split of a header: "Name (unit)" → ["Name", "(unit)"], else the best balanced word split. */
function headerSplit(label: string): string[] {
  const unit = /^(.*\S)\s+(\([^()]*\))$/.exec(label);
  if (unit) return [unit[1], unit[2]];
  const words = label.split(/\s+/).filter(Boolean);
  if (words.length < 2 || measure(label, 'F2', HEADER_FONT) <= 60) return [label];
  let best = [label], bestW = Infinity;
  for (let i = 1; i < words.length; i++) {
    const lines = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
    const w = Math.max(...lines.map((l) => measure(l, 'F2', HEADER_FONT)));
    if (w < bestW) { bestW = w; best = lines; }
  }
  return best;
}

const headerLabel = (c: ReportColumn) => c.short ?? c.label;

/** Header lines that fit the column: the natural split if it fits, else word wrap (<= 2 lines, ellipsised). */
function fitHeader(c: ReportColumn, inner: number): string[] {
  const split = headerSplit(headerLabel(c));
  if (split.length <= 2 && split.every((l) => measure(l, 'F2', HEADER_FONT) <= inner)) return split;
  return wrapText(headerLabel(c), inner, 'F2', HEADER_FONT, 2);
}

/** Column widths, font size and header lines so the table fills the page width without overlap. */
export function layoutTable(t: ReportTable): TableLayout {
  const n = t.columns.length;
  const sample = t.rows.slice(0, 1000);
  const headerNeed = t.columns.map((c) => Math.max(...headerSplit(headerLabel(c)).map((l) => measure(l, 'F2', HEADER_FONT))) + 2 * CELL_PAD);
  const natural = (size: number) => t.columns.map((_, i) => {
    let cell = 0;
    for (const r of sample) cell = Math.max(cell, measure(cellText(r[i]), 'F1', size));
    return Math.min(MAX_COL, Math.max(MIN_COL, headerNeed[i], cell + 2 * CELL_PAD));
  });
  let fontSize = MAX_FONT;
  let nat = natural(fontSize);
  while (fontSize > MIN_FONT && nat.reduce((a, b) => a + b, 0) > USABLE_W) {
    fontSize = Math.round((fontSize - 0.25) * 100) / 100;
    nat = natural(fontSize);
  }
  let widths: number[];
  const total = nat.reduce((a, b) => a + b, 0);
  if (n === 0) widths = [];
  else if (n * MIN_COL >= USABLE_W) widths = nat.map(() => USABLE_W / n);
  else if (total > USABLE_W) {
    // Water-fill: cap the widest columns at the level that makes the table fit.
    let lo = MIN_COL, hi = MAX_COL;
    for (let k = 0; k < 40; k++) {
      const mid = (lo + hi) / 2;
      if (nat.reduce((a, w) => a + Math.min(w, mid), 0) > USABLE_W) hi = mid; else lo = mid;
    }
    widths = nat.map((w) => Math.min(w, lo));
    const slack = USABLE_W - widths.reduce((a, b) => a + b, 0);
    const capped = widths.filter((w, i) => w < nat[i]).length || n;
    widths = widths.map((w, i) => (w < nat[i] || capped === n ? w + slack / capped : w));
  } else {
    widths = nat.map((w) => w + ((USABLE_W - total) * w) / total);   // fill the page width proportionally
  }
  const x: number[] = [];
  widths.reduce((acc, w) => { x.push(acc); return acc + w; }, MARGIN);
  const headerLines = t.columns.map((c, i) => fitHeader(c, widths[i] - 2 * CELL_PAD));
  const maxLines = Math.max(1, ...headerLines.map((l) => l.length));
  return {
    fontSize,
    rowH: Math.max(14, Math.round(fontSize * 1.9 * 100) / 100),
    headerH: maxLines * HEADER_LH + 8,
    x, widths,
    align: t.columns.map((c) => (c.kind === 'number' ? 'right' : 'left')),
    headerLines,
  };
}

/** The exact string drawn in a cell (truncated with "…" to the column's inner width). */
export function cellDisplay(v: Cell, width: number, fontSize: number): string {
  return fitText(cellText(v), width - 2 * CELL_PAD, 'F1', fontSize);
}

// ─── Drawing ────────────────────────────────────────────────────────────────────

const f = (n: number) => n.toFixed(2);
const fill = (c: RGB) => `${f(c[0])} ${f(c[1])} ${f(c[2])} rg`;
const stroke = (c: RGB) => `${f(c[0])} ${f(c[1])} ${f(c[2])} RG`;

class Page {
  ops: string[] = [];
  usesLogo = false;
  text(x: number, y: number, font: FontKey, size: number, s: string, color: RGB = COLORS.slate800) {
    if (s) this.ops.push(`${fill(color)} BT /${font} ${size} Tf ${f(x)} ${f(y)} Td (${pdfString(s)}) Tj ET`);
  }
  textRight(xRight: number, y: number, font: FontKey, size: number, s: string, color: RGB = COLORS.slate800) {
    this.text(xRight - measure(s, font, size), y, font, size, s, color);
  }
  rect(x: number, y: number, w: number, h: number, color: RGB) {
    this.ops.push(`${fill(color)} ${f(x)} ${f(y)} ${f(w)} ${f(h)} re f`);
  }
  box(x: number, y: number, w: number, h: number, bg: RGB, border: RGB) {
    this.ops.push(`${fill(bg)} ${stroke(border)} 0.6 w ${f(x)} ${f(y)} ${f(w)} ${f(h)} re B`);
  }
  line(x1: number, y1: number, x2: number, y2: number, color: RGB, width = 0.5) {
    this.ops.push(`${stroke(color)} ${width} w ${f(x1)} ${f(y1)} m ${f(x2)} ${f(y2)} l S`);
  }
  image(x: number, y: number, w: number, h: number) {
    this.usesLogo = true;
    this.ops.push(`q ${f(w)} 0 0 ${f(h)} ${f(x)} ${f(y)} cm /Logo Do Q`);
  }
  /** Vector fallback emblem: navy disc with "SA". */
  emblem(x: number, y: number, size: number) {
    const r = size / 2, cx = x + r, cy = y + r, k = 0.5523 * r;
    this.ops.push(`${fill(COLORS.navy)} ${f(cx + r)} ${f(cy)} m ${f(cx + r)} ${f(cy + k)} ${f(cx + k)} ${f(cy + r)} ${f(cx)} ${f(cy + r)} c `
      + `${f(cx - k)} ${f(cy + r)} ${f(cx - r)} ${f(cy + k)} ${f(cx - r)} ${f(cy)} c ${f(cx - r)} ${f(cy - k)} ${f(cx - k)} ${f(cy - r)} ${f(cx)} ${f(cy - r)} c `
      + `${f(cx + k)} ${f(cy - r)} ${f(cx + r)} ${f(cy - k)} ${f(cx + r)} ${f(cy)} c f`);
    const size2 = size * 0.42;
    this.text(cx - measure('SA', 'F2', size2) / 2, cy - size2 * 0.35, 'F2', size2, 'SA', COLORS.white);
  }
}

/** Render a report table as a branded PDF. `generatedLabel` is the generation time, e.g. "2026-12-15 09:30:00 Asia/Kolkata". */
export function toPdf(t: ReportTable, generatedLabel = '', opts: { logo?: PdfImage | null } = {}): Buffer {
  const logo = opts.logo === undefined ? loadLogo() : opts.logo;
  const L = layoutTable(t);
  const tableW = L.widths.reduce((a, b) => a + b, 0);
  const pages: Page[] = [];
  let page = new Page();
  let y = 0;

  const drawLogo = (p: Page, x: number, yTop: number, h: number): number => {
    if (logo) {
      const w = (h * logo.width) / logo.height;
      p.image(x, yTop - h, w, h);
      return w;
    }
    p.emblem(x, yTop - h, h);
    return h;
  };

  const firstHeader = () => {
    const logoW = drawLogo(page, MARGIN, TOP, 40);
    const bx = MARGIN + logoW + 10;
    page.text(bx, TOP - 17, 'F2', 14, BRAND.company, COLORS.navy);
    page.text(bx, TOP - 30, 'F1', 8.5, BRAND.product, COLORS.slate600);
    const brandRight = bx + Math.max(measure(BRAND.company, 'F2', 14), measure(BRAND.product, 'F1', 8.5)) + 24;
    const titleMax = PAGE_W - MARGIN - brandRight;
    let size = 14;
    while (size > 10 && measure(t.title, 'F2', size) > titleMax) size -= 0.5;
    page.textRight(PAGE_W - MARGIN, TOP - 17, 'F2', size, fitText(t.title, titleMax, 'F2', size), COLORS.navy);
    if (generatedLabel) page.textRight(PAGE_W - MARGIN, TOP - 30, 'F1', 8, fitText(`Generated ${generatedLabel}`, titleMax, 'F1', 8), COLORS.slate600);
    page.line(MARGIN, TOP - 48, PAGE_W - MARGIN, TOP - 48, COLORS.navy, 1.2);
    page.line(MARGIN, TOP - 50.6, MARGIN + 140, TOP - 50.6, COLORS.sky, 2.2);
    y = TOP - 62;
  };
  const continuationHeader = () => {
    const logoW = drawLogo(page, MARGIN, TOP, 18);
    page.text(MARGIN + logoW + 7, TOP - 12, 'F2', 9, BRAND.company, COLORS.navy);
    const title = `${t.title} (continued)`;
    const titleMax = USABLE_W / 2;
    page.textRight(PAGE_W - MARGIN, TOP - 12, 'F2', 9, fitText(title, titleMax, 'F2', 9), COLORS.slate800);
    page.line(MARGIN, TOP - 24, PAGE_W - MARGIN, TOP - 24, COLORS.navy, 0.8);
    y = TOP - 34;
  };
  const newPage = (first = false) => {
    page = new Page();
    pages.push(page);
    if (first) firstHeader(); else continuationHeader();
  };

  const metaCard = () => {
    const M = layoutMeta(t.meta);
    if (!M.height) return;
    const top = y;
    page.box(MARGIN, top - M.height, USABLE_W, M.height, COLORS.cardBg, COLORS.cardBorder);
    for (const it of M.items) {
      const base = top - it.y - META_FONT;
      page.text(it.labelX, base, 'F2', META_FONT, it.label, COLORS.slate600);
      it.lines.forEach((line, li) => page.text(it.valueX, base - li * META_LH, 'F1', META_FONT, line, COLORS.slate800));
    }
    y = top - M.height - 12;
  };

  const tableHeader = () => {
    const top = y;
    page.rect(MARGIN, top - L.headerH, tableW, L.headerH, COLORS.navy);
    const lines = Math.max(...L.headerLines.map((l) => l.length));
    t.columns.forEach((_, i) => {
      const hl = L.headerLines[i];
      // Bottom-align short headers so units line up.
      const firstBase = top - 4 - HEADER_FONT - (lines - hl.length) * HEADER_LH;
      hl.forEach((line, li) => {
        const by = firstBase - li * HEADER_LH;
        if (L.align[i] === 'right') page.textRight(L.x[i] + L.widths[i] - CELL_PAD, by, 'F2', HEADER_FONT, line, COLORS.white);
        else page.text(L.x[i] + CELL_PAD, by, 'F2', HEADER_FONT, line, COLORS.white);
      });
    });
    y = top - L.headerH;
  };

  newPage(true);
  metaCard();
  tableHeader();
  if (!t.rows.length) {
    page.text(MARGIN + CELL_PAD, y - L.rowH / 2 - 3, 'F1', 8.5, 'No data for the selected filters.', COLORS.slate600);
    y -= L.rowH + 4;
  }
  t.rows.forEach((r, ri) => {
    if (y - L.rowH < BOTTOM) { newPage(); tableHeader(); }
    const top = y;
    if (ri % 2 === 1) page.rect(MARGIN, top - L.rowH, tableW, L.rowH, COLORS.zebra);
    const base = top - L.rowH / 2 - L.fontSize * 0.35;
    t.columns.forEach((_, i) => {
      const s = cellDisplay(r[i] ?? null, L.widths[i], L.fontSize);
      if (L.align[i] === 'right') page.textRight(L.x[i] + L.widths[i] - CELL_PAD, base, 'F1', L.fontSize, s, COLORS.slate800);
      else page.text(L.x[i] + CELL_PAD, base, 'F1', L.fontSize, s, COLORS.slate800);
    });
    page.line(MARGIN, top - L.rowH, MARGIN + tableW, top - L.rowH, COLORS.grid, 0.5);
    y = top - L.rowH;
  });

  if (t.notes.length) {
    const NOTE_FONT = 7.5, NOTE_LH = 11, PAD = 8, TITLE_H = 13;
    const lines: Array<{ text: string; gap: boolean }> = [];
    t.notes.forEach((note, ni) => {
      wrapText(note, USABLE_W - 2 * PAD - 12, 'F1', NOTE_FONT, 50).forEach((text, li) => lines.push({ text: li === 0 ? `• ${text}` : `   ${text}`, gap: ni > 0 && li === 0 }));
    });
    y -= 12;
    let i = 0, first = true;
    while (i < lines.length) {
      const avail = y - BOTTOM - 2 * PAD - (first ? TITLE_H : 0);
      const fitCount = Math.floor(avail / NOTE_LH);
      if (fitCount < 1) { newPage(); continue; }
      const chunk = lines.slice(i, i + fitCount);
      const h = 2 * PAD + (first ? TITLE_H : 0) + chunk.length * NOTE_LH;
      page.box(MARGIN, y - h, USABLE_W, h, COLORS.noteBg, COLORS.noteBorder);
      page.rect(MARGIN, y - h, 2.4, h, COLORS.sky);
      let ly = y - PAD - 7.5;
      if (first) { page.text(MARGIN + PAD + 4, ly, 'F2', 8, 'Notes', COLORS.navy); ly -= TITLE_H; }
      for (const l of chunk) { page.text(MARGIN + PAD + 4, ly, 'F1', NOTE_FONT, l.text, COLORS.slate800); ly -= NOTE_LH; }
      y -= h + 6;
      i += chunk.length;
      first = false;
    }
  }

  pages.forEach((p, i) => {
    p.line(MARGIN, FOOTER_Y + 10, PAGE_W - MARGIN, FOOTER_Y + 10, COLORS.grid, 0.6);
    const right = `Page ${i + 1} of ${pages.length}`;
    const left = `${BRAND.footer}${generatedLabel ? ` — Generated ${generatedLabel}` : ''}`;
    p.text(MARGIN, FOOTER_Y, 'F1', 7, fitText(left, USABLE_W - measure(right, 'F1', 7) - 24, 'F1', 7), COLORS.slate500);
    p.textRight(PAGE_W - MARGIN, FOOTER_Y, 'F1', 7, right, COLORS.slate500);
  });

  // ── Assemble objects ──
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => { objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body); return objects.length; };
  const stream = (dict: string, data: Buffer) => Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1'),
  ]);
  const catalogId = add('');   // placeholder, filled below
  const pagesId = add('');
  const fonts = ['Helvetica', 'Helvetica-Bold'].map((name) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`));
  const fontRes = `<< /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R >>`;
  let xobjRes = '';
  if (logo && pages.some((p) => p.usesLogo)) {
    const smaskId = logo.alpha
      ? add(stream(`/Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceGray /BitsPerComponent 8`, logo.alpha))
      : 0;
    const imageId = add(stream(
      `/Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8${smaskId ? ` /SMask ${smaskId} 0 R` : ''}`,
      logo.rgb,
    ));
    xobjRes = ` /XObject << /Logo ${imageId} 0 R >>`;
  }
  const pageIds: number[] = [];
  for (const p of pages) {
    const streamId = add(stream('', zlib.deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'))));
    pageIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font ${fontRes}${p.usesLogo ? xobjRes : ''} >> /Contents ${streamId} 0 R >>`));
  }
  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`, 'latin1');
  const d = new Date();
  const pdfDate = `D:${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}Z`;
  const infoId = add(`<< /Title (${pdfString(t.title)}) /Author (${pdfString(BRAND.company)}) /Producer (SpaceIoT) /CreationDate (${pdfDate}) >>`);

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
