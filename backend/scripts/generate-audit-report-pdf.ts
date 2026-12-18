/**
 * Renders docs/audit/SPACEIOT_PROJECT_AUDIT_REPORT.md as a branded A4 PDF, with no new dependency:
 * it reuses the project's own PDF primitives (services/reports/pdfWriter.ts metrics, WinAnsi
 * encoding, brand colours; pdfLogo.ts logo). pdfkit is not installed in this repository.
 *
 *   cd backend && npx ts-node scripts/generate-audit-report-pdf.ts [input.md] [output.pdf]
 *
 * Markdown subset: an HTML-comment cover block, #/##/### headings, paragraphs, "- " bullets (two
 * levels), "> " callouts and pipe tables. Cells or bullet prefixes such as P0, P1, P2, PASS, FAIL,
 * FIXED, HIGH, MEDIUM, LOW, OK, WARN are drawn as coloured badges.
 *
 * Layout check: every string is measured and wrapped to its box, and every drawn text box is
 * recorded. Before writing, the script fails (exit 1) if any two text boxes on a page intersect or
 * any text leaves the printable area, so a PDF with overlapping or clipped text is never written.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { BRAND, COLORS, FontKey, fitText, measure, pdfString, wrapText } from '../src/services/reports/pdfWriter';
import { loadLogo } from '../src/services/reports/pdfLogo';

type RGB = readonly [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 44;
const USABLE_W = PAGE_W - 2 * MARGIN;
const TOP = PAGE_H - MARGIN;
const BOTTOM = 56;
const FOOTER_Y = 28;

const BADGE: Record<string, RGB> = {
  P0: hex('#DC2626'), CRITICAL: hex('#991B1B'), HIGH: hex('#EA580C'), P1: hex('#EA580C'), FAIL: hex('#DC2626'),
  MEDIUM: hex('#D97706'), P2: hex('#2563EB'), WARN: hex('#D97706'), OPEN: hex('#D97706'), PARTIAL: hex('#D97706'),
  LOW: hex('#0891B2'), INFO: hex('#475569'), PASS: hex('#059669'), OK: hex('#059669'), FIXED: hex('#059669'), DONE: hex('#059669'),
};
const badgeOf = (s: string) => (BADGE[s.trim().toUpperCase()] ? s.trim().toUpperCase() : null);

interface TextBox { x: number; y0: number; x1: number; y1: number; s: string }

class Page {
  ops: string[] = [];
  texts: TextBox[] = [];
  usesLogo = false;
  private color(c: RGB, stroke = false) { return `${c.map((v) => v.toFixed(3)).join(' ')} ${stroke ? 'RG' : 'rg'}`; }
  text(x: number, y: number, font: FontKey, size: number, s: string, c: RGB = COLORS.slate800) {
    if (!s) return;
    this.ops.push(`BT ${this.color(c)} /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${pdfString(s)}) Tj ET`);
    this.texts.push({ x, x1: x + measure(s, font, size), y0: y - size * 0.22, y1: y + size * 0.76, s });
  }
  textRight(xr: number, y: number, font: FontKey, size: number, s: string, c?: RGB) { this.text(xr - measure(s, font, size), y, font, size, s, c); }
  textCenter(xc: number, y: number, font: FontKey, size: number, s: string, c?: RGB) { this.text(xc - measure(s, font, size) / 2, y, font, size, s, c); }
  rect(x: number, y: number, w: number, h: number, c: RGB) { this.ops.push(`${this.color(c)} ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`); }
  box(x: number, y: number, w: number, h: number, fill: RGB, stroke: RGB, lw = 0.6) {
    this.ops.push(`${this.color(fill)} ${this.color(stroke, true)} ${lw} w ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re B`);
  }
  line(x1: number, y1: number, x2: number, y2: number, c: RGB, lw = 0.6) {
    this.ops.push(`${this.color(c, true)} ${lw} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }
  pill(x: number, y: number, w: number, h: number, c: RGB) {
    const r = h / 2, k = 0.5523 * r;
    this.ops.push(`${this.color(c)} ${(x + r).toFixed(2)} ${y.toFixed(2)} m ${(x + w - r).toFixed(2)} ${y.toFixed(2)} l `
      + `${(x + w - r + k).toFixed(2)} ${y.toFixed(2)} ${(x + w).toFixed(2)} ${(y + r - k).toFixed(2)} ${(x + w).toFixed(2)} ${(y + r).toFixed(2)} c `
      + `${(x + w).toFixed(2)} ${(y + r + k).toFixed(2)} ${(x + w - r + k).toFixed(2)} ${(y + h).toFixed(2)} ${(x + w - r).toFixed(2)} ${(y + h).toFixed(2)} c `
      + `${(x + r).toFixed(2)} ${(y + h).toFixed(2)} l ${(x + r - k).toFixed(2)} ${(y + h).toFixed(2)} ${x.toFixed(2)} ${(y + r + k).toFixed(2)} ${x.toFixed(2)} ${(y + r).toFixed(2)} c `
      + `${x.toFixed(2)} ${(y + r - k).toFixed(2)} ${(x + r - k).toFixed(2)} ${y.toFixed(2)} ${(x + r).toFixed(2)} ${y.toFixed(2)} c f`);
  }
  image(x: number, y: number, w: number, h: number) { this.usesLogo = true; this.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /Logo Do Q`); }
}

// ─── Markdown → blocks ──────────────────────────────────────────────────────────

type Block =
  | { kind: 'h1' | 'h2' | 'h3'; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'li'; text: string; level: number }
  | { kind: 'table'; head: string[]; rows: string[][] };

const inline = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();
const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => inline(c));

function parse(md: string): { cover: Record<string, string>; blocks: Block[] } {
  const cover: Record<string, string> = {};
  const coverMatch = /<!--\s*cover\s*\n([\s\S]*?)-->/.exec(md);
  if (coverMatch) for (const l of coverMatch[1].split('\n')) { const m = /^\s*([a-z_]+):\s*(.+)$/.exec(l); if (m) cover[m[1]] = m[2].trim(); }
  const lines = md.replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) { blocks.push({ kind: 'p', text: inline(para.join(' ')) }); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { flush(); continue; }
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { flush(); blocks.push({ kind: (['h1', 'h2', 'h3'] as const)[m[1].length - 1], text: inline(m[2]) }); continue; }
    if ((m = /^>\s?(.*)$/.exec(line))) { flush(); const last = blocks[blocks.length - 1]; if (last?.kind === 'quote' && lines[i - 1]?.startsWith('>')) last.text += ` ${inline(m[1])}`; else blocks.push({ kind: 'quote', text: inline(m[1]) }); continue; }
    if ((m = /^(\s*)[-*]\s+(.*)$/.exec(line))) { flush(); blocks.push({ kind: 'li', text: inline(m[2]), level: m[1].length >= 2 ? 1 : 0 }); continue; }
    if (line.trim().startsWith('|') && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
      flush();
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|')) { rows.push(cells(lines[i])); i++; }
      i--;
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    if (blocks.length && blocks[blocks.length - 1].kind === 'li' && /^\s{2,}\S/.test(line) && !para.length) { (blocks[blocks.length - 1] as { text: string }).text += ` ${inline(line)}`; continue; }
    para.push(line.trim());
  }
  flush();
  return { cover, blocks };
}

// ─── Layout ─────────────────────────────────────────────────────────────────────

function render(md: string, logo = loadLogo()): { pdf: Buffer; pages: number; texts: number } {
  const { cover, blocks } = parse(md);
  const title = (blocks.find((b) => b.kind === 'h1') as { text: string } | undefined)?.text ?? 'SpaceIoT Project Audit Report';
  const pages: Page[] = [];
  let page!: Page;
  let y = 0;

  const drawLogo = (p: Page, x: number, yTop: number, h: number) => {
    if (logo) { const w = (h * logo.width) / logo.height; p.image(x, yTop - h, w, h); return w; }
    p.rect(x, yTop - h, h, h, COLORS.navy); p.rect(x + h * 0.2, yTop - h * 0.8, h * 0.6, h * 0.6, COLORS.sky); return h;
  };
  const newPage = () => {
    page = new Page();
    pages.push(page);
    const w = drawLogo(page, MARGIN, TOP, 18);
    page.text(MARGIN + w + 7, TOP - 12.5, 'F2', 9, BRAND.company, COLORS.navy);
    page.textRight(PAGE_W - MARGIN, TOP - 12.5, 'F1', 8, fitText(title, USABLE_W / 2, 'F1', 8), COLORS.slate600);
    page.line(MARGIN, TOP - 24, PAGE_W - MARGIN, TOP - 24, COLORS.navy, 0.8);
    page.line(MARGIN, TOP - 26.2, MARGIN + 90, TOP - 26.2, COLORS.sky, 1.8);
    y = TOP - 44;
  };
  const ensure = (h: number) => { if (y - h < BOTTOM) newPage(); };

  // Cover page.
  page = new Page();
  pages.push(page);
  page.rect(0, PAGE_H - 250, PAGE_W, 250, COLORS.navy);
  page.rect(0, PAGE_H - 254, PAGE_W, 4, COLORS.sky);
  const lw = drawLogo(page, MARGIN, PAGE_H - 50, 46);
  page.text(MARGIN + lw + 12, PAGE_H - 70, 'F2', 18, BRAND.company, COLORS.white);
  page.text(MARGIN + lw + 12, PAGE_H - 86, 'F1', 10, BRAND.product, hex('#BAE6FD'));
  let ty = PAGE_H - 150;
  for (const l of wrapText(title, USABLE_W, 'F2', 24, 3)) { page.text(MARGIN, ty, 'F2', 24, l, COLORS.white); ty -= 30; }
  if (cover.subtitle) for (const l of wrapText(cover.subtitle, USABLE_W, 'F1', 11, 2)) { page.text(MARGIN, ty + 4, 'F1', 11, l, hex('#E0F2FE')); ty -= 15; }
  // Score card.
  const score = Number(cover.score);
  let cy = PAGE_H - 300;
  if (Number.isFinite(score)) {
    const color = score >= 85 ? BADGE.PASS : score >= 70 ? BADGE.MEDIUM : BADGE.P0;
    page.box(MARGIN, cy - 96, USABLE_W, 96, COLORS.cardBg, COLORS.cardBorder);
    page.rect(MARGIN, cy - 96, 4, 96, color);
    page.text(MARGIN + 20, cy - 26, 'F2', 10, 'OVERALL PRODUCTION READINESS', COLORS.slate600);
    page.text(MARGIN + 20, cy - 70, 'F2', 40, String(score), color);
    page.text(MARGIN + 20 + measure(String(score), 'F2', 40) + 6, cy - 70, 'F1', 14, '/ 100', COLORS.slate600);
    const verdict = cover.verdict ?? '';
    const leftW = Math.max(measure('OVERALL PRODUCTION READINESS', 'F2', 10), measure(String(score), 'F2', 40) + 6 + measure('/ 100', 'F1', 14));
    const vx = MARGIN + 20 + leftW + 22;
    wrapText(verdict, PAGE_W - MARGIN - 16 - vx, 'F1', 9, 6).forEach((l, i) => page.text(vx, cy - 22 - i * 11.5, 'F1', 9, l, COLORS.slate800));
    cy -= 120;
  }
  // Cover metadata.
  const meta = Object.entries(cover).filter(([k]) => !['subtitle', 'score', 'verdict'].includes(k));
  for (const [k, v] of meta) {
    const label = k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
    page.text(MARGIN, cy, 'F2', 9, fitText(label, 120, 'F2', 9), COLORS.slate600);
    const ls = wrapText(v, USABLE_W - 130, 'F1', 9, 3);
    ls.forEach((l, i) => page.text(MARGIN + 130, cy - i * 12, 'F1', 9, l, COLORS.slate800));
    cy -= ls.length * 12 + 6;
  }

  newPage();

  const PAR = 9.2, PAR_LH = 13.2;
  const paragraph = (text: string, x: number, w: number, font: FontKey = 'F1', size = PAR, lh = PAR_LH, c: RGB = COLORS.slate800) => {
    const ls = wrapText(text, w, font, size, 200);
    for (const l of ls) { ensure(lh); page.text(x, y - size, font, size, l, c); y -= lh; }
  };
  const badge = (x: number, yTop: number, label: string): number => {
    const size = 7, w = measure(label, 'F2', size) + 10, h = 11;
    page.pill(x, yTop - h, w, h, BADGE[label]);
    page.text(x + 5, yTop - h + 3.2, 'F2', size, label, COLORS.white);
    return w;
  };

  const table = (head: string[], rows: string[][]) => {
    const size = 7.8, lh = 10.4, pad = 4.5, n = head.length;
    // Column widths: natural widths (capped), scaled to the usable width; each at least 46 pt.
    const natural = head.map((h, i) => Math.min(260, Math.max(measure(h, 'F2', size), ...rows.map((r) => (badgeOf(r[i] ?? '') ? measure(r[i], 'F2', 7) + 10 : measure(r[i] ?? '', 'F1', size))))) + 2 * pad);
    const minW = 46;
    let widths = natural.map((w) => Math.max(minW, w));
    const total = widths.reduce((a, b) => a + b, 0);
    if (total > USABLE_W) {
      const flex = widths.map((w) => w - minW);
      const flexTotal = flex.reduce((a, b) => a + b, 0);
      const excess = total - USABLE_W;
      widths = widths.map((w, i) => w - (flexTotal ? (flex[i] / flexTotal) * excess : excess / n));
    } else {
      widths = widths.map((w) => w * (USABLE_W / total));
    }
    const xs = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((a, b) => a + b, 0));
    const headLines = head.map((h, i) => wrapText(h, widths[i] - 2 * pad, 'F2', size, 4));
    const headH = Math.max(...headLines.map((l) => l.length)) * lh + 2 * pad;
    const drawHead = () => {
      page.rect(MARGIN, y - headH, USABLE_W, headH, COLORS.navy);
      headLines.forEach((ls, i) => ls.forEach((l, li) => page.text(xs[i] + pad, y - pad - size - li * lh + 1, 'F2', size, l, COLORS.white)));
      y -= headH;
    };
    ensure(headH + lh + 2 * pad);
    drawHead();
    rows.forEach((r, ri) => {
      const lines = head.map((_, i) => (badgeOf(r[i] ?? '') ? [r[i]] : wrapText(r[i] ?? '', widths[i] - 2 * pad, 'F1', size, 40)));
      const h = Math.max(...lines.map((l) => l.length)) * lh + 2 * pad;
      if (y - h < BOTTOM) { newPage(); drawHead(); }
      if (ri % 2 === 1) page.rect(MARGIN, y - h, USABLE_W, h, COLORS.zebra);
      lines.forEach((ls, i) => {
        const b = badgeOf(r[i] ?? '');
        if (b) { badge(xs[i] + pad, y - pad + 0.5, b); return; }
        ls.forEach((l, li) => page.text(xs[i] + pad, y - pad - size - li * lh + 1, i === 0 ? 'F2' : 'F1', size, l, COLORS.slate800));
      });
      page.line(MARGIN, y - h, MARGIN + USABLE_W, y - h, COLORS.grid, 0.5);
      y -= h;
    });
    y -= 10;
  };

  let h2 = 0;
  for (const b of blocks) {
    if (b.kind === 'h1') continue;
    if (b.kind === 'h2') {
      h2++;
      if (h2 > 1 && y < TOP - 44) { if (y - 120 < BOTTOM) newPage(); else y -= 10; }
      ensure(40);
      const ls = wrapText(b.text, USABLE_W - 12, 'F2', 14, 3);
      page.rect(MARGIN, y - ls.length * 18 - 4, 3.2, ls.length * 18 + 4, COLORS.sky);
      ls.forEach((l, i) => page.text(MARGIN + 11, y - 14 - i * 18, 'F2', 14, l, COLORS.navy));
      y -= ls.length * 18 + 14;
      continue;
    }
    if (b.kind === 'h3') {
      ensure(30);
      y -= 4;
      paragraph(b.text, MARGIN, USABLE_W, 'F2', 10.5, 14, COLORS.slate800);
      y -= 3;
      continue;
    }
    if (b.kind === 'p') { paragraph(b.text, MARGIN, USABLE_W); y -= 5; continue; }
    if (b.kind === 'quote') {
      const size = 8.8, lh = 12.4, pad = 8;
      const ls = wrapText(b.text, USABLE_W - 2 * pad - 6, 'F1', size, 60);
      let i = 0;
      while (i < ls.length) {
        const fit = Math.max(1, Math.floor((y - BOTTOM - 2 * pad) / lh));
        if (y - 2 * pad - lh < BOTTOM) { newPage(); continue; }
        const chunk = ls.slice(i, i + fit);
        const h = chunk.length * lh + 2 * pad;
        page.box(MARGIN, y - h, USABLE_W, h, COLORS.noteBg, COLORS.noteBorder);
        page.rect(MARGIN, y - h, 2.6, h, COLORS.sky);
        chunk.forEach((l, li) => page.text(MARGIN + pad + 6, y - pad - size - li * lh + 1.5, 'F1', size, l, COLORS.slate800));
        y -= h + 8;
        i += chunk.length;
      }
      continue;
    }
    if (b.kind === 'li') {
      const indent = MARGIN + 10 + b.level * 14;
      let text = b.text;
      ensure(PAR_LH);
      let x = indent + 9;
      const m = /^\[?(P0|P1|P2|PASS|FAIL|FIXED|HIGH|MEDIUM|LOW|OK|WARN|OPEN|PARTIAL|INFO)\]?\s+(.*)$/.exec(text);
      if (m) { x += badge(x, y - 1, m[1]) + 5; text = m[2]; }
      page.text(indent, y - PAR, 'F1', PAR, b.level ? '–' : '•', COLORS.sky);
      // First line next to the bullet (and badge); the rest wraps under the text column.
      const words = text.split(/\s+/).filter(Boolean);
      let first = '';
      while (words.length && measure(first ? `${first} ${words[0]}` : words[0], 'F1', PAR) <= PAGE_W - MARGIN - x) first = first ? `${first} ${words.shift()}` : (words.shift() as string);
      if (!first && words.length) first = fitText(words.shift() as string, PAGE_W - MARGIN - x, 'F1', PAR);
      page.text(x, y - PAR, 'F1', PAR, first, COLORS.slate800);
      y -= PAR_LH;
      if (words.length) paragraph(words.join(' '), indent + 9, PAGE_W - MARGIN - indent - 9);
      y -= 1.5;
      continue;
    }
    if (b.kind === 'table') table(b.head, b.rows);
  }

  // Footers.
  const stamp = cover.date ?? new Date().toISOString().slice(0, 10);
  pages.forEach((p, i) => {
    p.line(MARGIN, FOOTER_Y + 11, PAGE_W - MARGIN, FOOTER_Y + 11, COLORS.grid, 0.6);
    const right = `Page ${i + 1} of ${pages.length}`;
    p.text(MARGIN, FOOTER_Y, 'F1', 7, fitText(`${BRAND.footer} — ${title} — ${stamp}`, USABLE_W - measure(right, 'F1', 7) - 24, 'F1', 7), COLORS.slate500);
    p.textRight(PAGE_W - MARGIN, FOOTER_Y, 'F1', 7, right, COLORS.slate500);
  });

  // Layout check: no overlapping text, nothing outside the page area.
  const problems: string[] = [];
  pages.forEach((p, pi) => {
    for (const t of p.texts) {
      if (t.x < MARGIN - 0.5 || t.x1 > PAGE_W - MARGIN + 0.5 || t.y0 < FOOTER_Y - 4 || t.y1 > PAGE_H - 30) problems.push(`page ${pi + 1}: outside the printable area: "${t.s.slice(0, 40)}"`);
    }
    for (let i = 0; i < p.texts.length; i++) {
      for (let j = i + 1; j < p.texts.length; j++) {
        const a = p.texts[i], b2 = p.texts[j];
        if (a.x < b2.x1 - 0.3 && b2.x < a.x1 - 0.3 && a.y0 < b2.y1 - 0.3 && b2.y0 < a.y1 - 0.3) problems.push(`page ${pi + 1}: "${a.s.slice(0, 30)}" overlaps "${b2.s.slice(0, 30)}"`);
      }
    }
  });
  if (problems.length) throw new Error(`Layout check failed (${problems.length}):\n${problems.slice(0, 20).join('\n')}`);

  // Assemble (same object layout as pdfWriter.toPdf).
  const objects: Buffer[] = [];
  const add = (body: Buffer | string) => { objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body); return objects.length; };
  const stream = (dict: string, data: Buffer) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);
  const catalogId = add('');
  const pagesId = add('');
  const fonts = ['Helvetica', 'Helvetica-Bold'].map((name) => add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`));
  const fontRes = `<< /F1 ${fonts[0]} 0 R /F2 ${fonts[1]} 0 R >>`;
  let xobjRes = '';
  if (logo && pages.some((p) => p.usesLogo)) {
    const smaskId = logo.alpha ? add(stream(`/Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceGray /BitsPerComponent 8`, logo.alpha)) : 0;
    const imageId = add(stream(`/Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /DeviceRGB /BitsPerComponent 8${smaskId ? ` /SMask ${smaskId} 0 R` : ''}`, logo.rgb));
    xobjRes = ` /XObject << /Logo ${imageId} 0 R >>`;
  }
  const pageIds = pages.map((p) => {
    const streamId = add(stream('', zlib.deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'))));
    return add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font ${fontRes}${p.usesLogo ? xobjRes : ''} >> /Contents ${streamId} 0 R >>`);
  });
  objects[catalogId - 1] = Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`, 'latin1');
  objects[pagesId - 1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`, 'latin1');
  const infoId = add(`<< /Title (${pdfString(title)}) /Author (${pdfString(BRAND.company)}) /Producer (SpaceIoT) >>`);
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
  return { pdf: Buffer.concat(chunks), pages: pages.length, texts: pages.reduce((n, p) => n + p.texts.length, 0) };
}

const root = path.resolve(__dirname, '..', '..');
const input = path.resolve(process.argv[2] ?? path.join(root, 'docs/audit/SPACEIOT_PROJECT_AUDIT_REPORT.md'));
const output = path.resolve(process.argv[3] ?? input.replace(/\.md$/i, '.pdf'));
const { pdf, pages, texts } = render(fs.readFileSync(input, 'utf8'));
fs.writeFileSync(output, pdf);
console.log(`Wrote ${output}: ${pages} pages, ${pdf.length} bytes, ${texts} text runs, 0 overlaps, 0 outside the printable area.`);
