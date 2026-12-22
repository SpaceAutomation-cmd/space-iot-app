/**
 * Part A: branded PDF reports with zero text overlap.
 *  - header: Space Automation logo (Image XObject + SMask), company name, "SpaceIoT Industrial
 *    SCADA", report title, generation time; continuation header on page 2+; branded footer with
 *    "Page X of Y";
 *  - metadata card: two columns with measured label widths, so a value never starts inside its
 *    label ("Water level min / max / avg:", "Temperature min / max / avg:");
 *  - 13-column ground table: fits the page, every header line and cell fits its column (long site
 *    ids are truncated with "…"), numbers right-aligned, row height >= 13 pt, 6–8 pt body font.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'zlib';
import { toPdf, layoutMeta, layoutTable, cellDisplay, measure, fitText, wrapText, pdfString, CELL_PAD, BRAND } from '../services/reports/pdfWriter';
import { loadLogo, decodePng, LOGO_PATH } from '../services/reports/pdfLogo';
import { GROUND_COLUMNS } from '../services/reports/groundReports';
import type { ReportTable } from '../services/reports/reportTable';
import { readFileSync } from 'fs';

const PAGE_W = 842;
const MARGIN = 32;
const USABLE_W = PAGE_W - 2 * MARGIN;
const EPS = 1e-6;

/** All content streams of a PDF, inflated (images included; they are binary noise to the regexes). */
const pdfText = (pdf: Buffer) => [...pdf.toString('latin1').matchAll(/stream\n([\s\S]*?)\nendstream/g)]
  .map((m) => zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1')).join('\n');

const LONG_SITE = 'replace-with-unique-site-id';
const groundRow = (i: number) => [`${String(1 + (i % 28)).padStart(2, '0')}/12/2026 ${String(i % 24).padStart(2, '0')}.56.00`, i % 2 ? LONG_SITE : 'bw3', 12.345 + i, 33.25, 27.5, 1.234, 0.987, 45, -0.125, 21, i % 3 ? 'ok' : 'under_range', 'ok', 'glt500t-2.4.1'];
const groundTable = (rows: ReturnType<typeof groundRow>[], site = LONG_SITE): ReportTable => ({
  title: 'Groundwater Monitoring Report',
  filename: 'ground.pdf',
  columns: GROUND_COLUMNS,
  rows,
  meta: [
    ['Site', site], ['Site topic', `capuf/glt500t/${site}`], ['Period', '01/12/2026 00.00.00 to 22/12/2026 23.59.59'], ['Time zone', 'Asia/Kolkata (UTC+05:30)'],
    ['Generated', '22/12/2026 08.56.00'], ['Readings', `${rows.length}`],
    ['Water level min / max / avg', '12.000 / 13.000 / 12.500 m BGL'], ['Temperature min / max / avg', '26.1 / 28.0 / 27.2 °C'],
    ['Average signal (CSQ)', '21.0'], ['Fault readings', '0'], ['First / last reading', '01/12/2026 00.00.00 / 22/12/2026 08.56.00'],
  ],
  notes: ['Water level is metres below ground level (BGL).'],
});

describe('PDF branding', () => {
  test('the logo asset decodes and is embedded as an Image XObject with a soft mask', () => {
    const raw = decodePng(readFileSync(LOGO_PATH));
    assert.ok(raw && raw.width > 0 && raw.height > 0);
    const logo = loadLogo();
    assert.ok(logo, 'logo loads from backend/assets');
    assert.ok(logo!.height <= 160 && logo!.width > 0);
    const pdf = toPdf(groundTable([groundRow(0)]), '15/12/2026 09.30.00 Asia/Kolkata');
    const raw2 = pdf.toString('latin1');
    assert.match(raw2, /\/Subtype \/Image \/Width \d+ \/Height \d+ \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/SMask \d+ 0 R/);
    assert.match(raw2, /\/ColorSpace \/DeviceGray/);
    assert.match(raw2, /\/XObject << \/Logo \d+ 0 R >>/);
    const text = pdfText(pdf);
    assert.match(text, /cm \/Logo Do Q/);
    assert.ok(text.includes(`(${BRAND.company})`));
    assert.ok(text.includes('(SpaceIoT Industrial SCADA)'));
    assert.ok(text.includes('(Groundwater Monitoring Report)'));
    assert.ok(text.includes('(Generated 15/12/2026 09.30.00 Asia/Kolkata)'));
    assert.ok(text.includes(`(${pdfString('Space Automation • SpaceIoT SCADA — Generated 15/12/2026 09.30.00 Asia/Kolkata')})`));
    assert.ok(text.includes('(Page 1 of 1)'));
    // Dark header row (#0F172A) and the sky accent (#0EA5E9).
    assert.ok(text.includes('0.06 0.09 0.16 rg'));
    assert.ok(text.includes('0.05 0.65 0.91 RG'));
  });

  test('later pages carry a continuation header and "Page X of Y"', () => {
    const pdf = toPdf(groundTable(Array.from({ length: 80 }, (_, i) => groundRow(i))), 'now');
    const pages = Number(/\/Count (\d+)/.exec(pdf.toString('latin1'))?.[1]);
    assert.ok(pages >= 3);
    const text = pdfText(pdf);
    assert.ok(text.includes('(Groundwater Monitoring Report \\(continued\\))'));
    for (let p = 1; p <= pages; p++) assert.ok(text.includes(`(Page ${p} of ${pages})`));
  });

  test('without the logo file a vector emblem is drawn instead (no XObject)', () => {
    const pdf = toPdf(groundTable([groundRow(0)]), 'now', { logo: null });
    assert.ok(!pdf.toString('latin1').includes('/XObject'));
    assert.ok(pdfText(pdf).includes('(SA)'));
    assert.equal(loadLogo('Z:/definitely/missing.png'), null);
  });
});

describe('PDF metadata card: no label / value overlap', () => {
  test('values start after the widest measured label of their column', () => {
    const M = layoutMeta(groundTable([]).meta);
    for (const label of ['Water level min / max / avg:', 'Temperature min / max / avg:']) {
      const it = M.items.find((i) => i.label === label);
      assert.ok(it, `${label} drawn in full`);
      const labelEnd = it!.labelX + measure(label, 'F2', 7.5);
      assert.ok(labelEnd + 4 <= it!.valueX, `${label} ends at ${labelEnd}, value starts at ${it!.valueX}`);
      for (const line of it!.lines) assert.ok(measure(line, 'F1', 7.5) <= it!.valueW + EPS);
      assert.ok(it!.valueX + it!.valueW <= PAGE_W - MARGIN + EPS);
    }
    // Two columns: the right column starts right of every left-column value.
    const cols = [...new Set(M.items.map((i) => i.labelX))];
    assert.equal(cols.length, 2);
    const left = M.items.filter((i) => i.labelX === cols[0]);
    assert.ok(left.every((i) => i.valueX + i.valueW < cols[1]));
  });

  test('long labels are capped and ellipsised, long values wrap to at most 3 lines', () => {
    const M = layoutMeta([['A very long metadata label that would otherwise push the value off the card entirely', 'x'], ['Filters', 'site=' + 'abc-'.repeat(80)]]);
    for (const it of M.items) {
      assert.ok(measure(it.label, 'F2', 7.5) <= it.labelW + EPS);
      assert.ok(it.labelX + it.labelW < it.valueX);
      assert.ok(it.lines.length <= 3);
      for (const line of it.lines) assert.ok(measure(line, 'F1', 7.5) <= it.valueW + EPS);
    }
    assert.ok(M.items[0].label.endsWith('…'));
    assert.ok(M.items[1].lines.at(-1)!.endsWith('…'));
  });

  test('the summary values still render as single text runs', () => {
    const text = pdfText(toPdf(groundTable([groundRow(0)]), 'now'));
    assert.ok(text.includes('(12.000 / 13.000 / 12.500 m BGL)'));
    assert.ok(text.includes('(Water level min / max / avg:)'));
    assert.ok(text.includes('(Temperature min / max / avg:)'));
  });
});

describe('PDF table: 13 columns within bounds', () => {
  const assertFits = (t: ReportTable) => {
    const L = layoutTable(t);
    const total = L.widths.reduce((a, b) => a + b, 0);
    assert.ok(total <= USABLE_W + 0.01, `table ${total} wider than ${USABLE_W}`);
    assert.ok(L.fontSize >= 6 && L.fontSize <= 8, `font ${L.fontSize}`);
    assert.ok(L.rowH >= 13, `row ${L.rowH}`);
    for (let i = 0; i < L.widths.length; i++) {
      assert.ok(L.x[i] + L.widths[i] <= (L.x[i + 1] ?? MARGIN + USABLE_W) + 0.01, 'columns do not overlap');
      for (const line of L.headerLines[i]) assert.ok(measure(line, 'F2', 7) <= L.widths[i] - 2 * CELL_PAD + EPS, `header "${line}"`);
      assert.ok(L.headerLines[i].length <= 2);
      for (const r of t.rows) {
        const s = cellDisplay(r[i], L.widths[i], L.fontSize);
        assert.ok(measure(s, 'F1', L.fontSize) <= L.widths[i] - 2 * CELL_PAD + EPS, `cell "${s}" in column ${i}`);
      }
    }
    return L;
  };

  test('ground columns: two-line headers, numbers right / text left, values fit', () => {
    const t = groundTable(Array.from({ length: 30 }, (_, i) => groundRow(i)));
    const L = assertFits(t);
    assert.deepEqual(L.headerLines.slice(2, 10), [
      ['Water Level', '(m BGL)'], ['Water Depth', '(m)'], ['Temp', '(°C)'], ['Level Volt', '(V)'],
      ['Temp Volt', '(V)'], ['Wire', '(m)'], ['Corr.', '(m)'], ['Signal', '(CSQ)'],
    ]);
    assert.deepEqual(L.align, ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'left', 'left', 'left']);
    // At normal widths the real site id and status are shown in full.
    assert.equal(cellDisplay(LONG_SITE, L.widths[1], L.fontSize), LONG_SITE);
    assert.equal(cellDisplay('under_range', L.widths[10], L.fontSize), 'under_range');
    // The PDF draws the numeric cell right-aligned: its x is the column's right edge minus its width.
    const text = pdfText(toPdf(t, 'now'));
    const op = new RegExp(`([\\d.]+) ([\\d.]+) Td \\(12.345\\) Tj`).exec(text);
    assert.ok(op);
    const right = L.x[2] + L.widths[2] - CELL_PAD;
    assert.ok(Math.abs(Number(op![1]) + measure('12.345', 'F1', L.fontSize) - right) < 0.02);
  });

  test('pathological widths are truncated with "…" and never bleed into the next column', () => {
    const huge = `${LONG_SITE}-${'x'.repeat(300)}`;
    const rows = Array.from({ length: 10 }, (_, i) => groundRow(i).map((v, c) => (c === 1 || c === 12 ? `${huge}${i}` : c === 10 ? 'under_range_and_some_more_status_text' : v)));
    const L = assertFits(groundTable(rows, huge));
    const shown = cellDisplay(rows[0][1], L.widths[1], L.fontSize);
    assert.ok(shown.endsWith('…') && shown.startsWith('replace-with'));
    // Even 13 columns of pure noise stay within the page.
    const noise = { ...groundTable([]), rows: [Array.from({ length: 13 }, () => 'W'.repeat(120))] };
    assertFits(noise);
  });

  test('fitText / wrapText never exceed the width', () => {
    for (const w of [0, 3, 8, 20, 57.3, 200]) {
      const s = fitText(LONG_SITE, w, 'F1', 7.5);
      assert.ok(measure(s, 'F1', 7.5) <= w + EPS);
      for (const line of wrapText(`${LONG_SITE} under_range ${LONG_SITE}`, Math.max(w, 10), 'F1', 7.5, 3)) assert.ok(measure(line, 'F1', 7.5) <= Math.max(w, 10) + EPS);
    }
  });

  test('controller reports (16+ columns) still fit and keep their content', () => {
    const columns = Array.from({ length: 18 }, (_, i) => ({ label: `Column number ${i} (unit)`, kind: (i % 2 ? 'number' : 'text') as 'number' | 'text' }));
    const rows = Array.from({ length: 5 }, (_, r) => columns.map((_, i) => (i % 2 ? r * 1000 + i : `value-${r}-${i}-with-text`)));
    assertFits({ title: 'Controller Health Report', filename: 'h.pdf', columns, rows, meta: [], notes: [] });
  });
});

describe('PDF: DD/MM/YYYY HH.MM.SS report times fit without overlap or clipping', () => {
  const TS = /^\d{2}\/\d{2}\/\d{4} \d{2}\.\d{2}\.\d{2}$/;
  // The widest digits Helvetica has are all 556 units, so any time is as wide as this one.
  const widest = '28/12/2026 23.58.58';

  test('Timestamp column: every time is drawn in full on one line, inside its column, left of the next', () => {
    const rows = Array.from({ length: 60 }, (_, i) => groundRow(i));
    const t = groundTable(rows);
    const L = layoutTable(t);
    const inner = L.widths[0] - 2 * CELL_PAD;
    assert.ok(measure(widest, 'F1', L.fontSize) <= inner + EPS, `time ${measure(widest, 'F1', L.fontSize)} > column ${inner}`);
    for (const r of rows) {
      assert.match(String(r[0]), TS);
      assert.equal(cellDisplay(r[0], L.widths[0], L.fontSize), r[0], 'never truncated with "…"');
    }
    assert.ok(L.x[0] + CELL_PAD + measure(widest, 'F1', L.fontSize) <= L.x[1] + EPS, 'ends before the Site ID column starts');
    assert.deepEqual(L.headerLines[0], ['Timestamp']);
    // Also with the pathological site ids that squeeze the other columns.
    const squeezed = groundTable(rows.map((r) => r.map((v, c) => (c === 1 || c === 12 ? `${LONG_SITE}-${'x'.repeat(200)}` : v))));
    const S = layoutTable(squeezed);
    assert.equal(cellDisplay(widest, S.widths[0], S.fontSize), widest, 'still in full when other columns are squeezed');
    // The drawn PDF holds every time as one text run.
    const text = pdfText(toPdf(t, '22/12/2026 08.56.00 Asia/Kolkata', { logo: null }));
    for (const r of rows) assert.ok(text.includes(`(${r[0]}) Tj`), String(r[0]));
  });

  test('summary card: Period, Generated and First / last reading are single, unclipped lines that stay in their column', () => {
    const t = groundTable([groundRow(0)]);
    const M = layoutMeta(t.meta);
    for (const [label, value] of [
      ['Period:', '01/12/2026 00.00.00 to 22/12/2026 23.59.59'],
      ['Generated:', '22/12/2026 08.56.00'],
      ['First / last reading:', '01/12/2026 00.00.00 / 22/12/2026 08.56.00'],
    ]) {
      const it = M.items.find((i) => i.label === label);
      assert.ok(it, `${label} drawn in full`);
      assert.deepEqual(it!.lines, [value], `${label} one line, no wrap or "…"`);
      assert.ok(it!.labelX + measure(label, 'F2', 7.5) + 4 <= it!.valueX, `${label} label ends before its value`);
      assert.ok(measure(value, 'F1', 7.5) <= it!.valueW + EPS, `${label} value fits`);
    }
    const cols = [...new Set(M.items.map((i) => i.labelX))].sort((a, b) => a - b);
    for (const it of M.items.filter((i) => i.labelX === cols[0])) assert.ok(it.valueX + it.valueW < cols[1], `${it.label} stays left of the second column`);
    for (const it of M.items) assert.ok(it.valueX + it.valueW <= PAGE_W - MARGIN + EPS);
    // Rows of one column never overlap vertically.
    for (const col of cols) {
      const items = M.items.filter((i) => i.labelX === col).sort((a, b) => a.y - b.y);
      for (let i = 1; i < items.length; i++) assert.ok(items[i].y >= items[i - 1].y + items[i - 1].lines.length * 10.5, `${items[i].label} below ${items[i - 1].label}`);
    }
    const text = pdfText(toPdf(t, '22/12/2026 08.56.00 Asia/Kolkata', { logo: null }));
    assert.ok(text.includes('(01/12/2026 00.00.00 to 22/12/2026 23.59.59) Tj'));
    assert.ok(text.includes('(01/12/2026 00.00.00 / 22/12/2026 08.56.00) Tj'));
    assert.ok(text.includes('(Generated 22/12/2026 08.56.00 Asia/Kolkata) Tj'), 'header');
  });
});
