/**
 * Arctic Blue Industrial Light 2.0: the light tokens, the default theme, and the parts of the design
 * that must not leak into dark mode. Source checks plus the compiled Tailwind config.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const css = src('../src/app/globals.css');
const block = (from, to) => css.slice(css.indexOf(from), css.indexOf(to, css.indexOf(from)));
const light = block('  :root {', '\n  }\n');
const dark = block('  .dark {', '\n  }\n');
const value = (scope, name) => scope.match(new RegExp(`--${name}: ([^;]+);`))?.[1];

/** "218.8 100% 54.5%" → "#1769ff" */
function hex(hsl) {
  const [h, s, l] = hsl.split(' ').map(parseFloat);
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  return '#' + [0, 8, 4].map((n) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0');
  }).join('');
}
/** Tokens are HSL rounded to 0.1: allow one step per channel. */
function near(actual, expected, name) {
  const ch = (x) => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
  ch(actual).forEach((v, i) => assert.ok(Math.abs(v - ch(expected)[i]) <= 1, `${name}: ${actual} is not ${expected}`));
}

describe('Arctic Blue light tokens', () => {
  test('surface, text, border and accent colours', () => {
    for (const [name, want] of Object.entries({
      background: '#F3F7FF', sidebar: '#F8FAFF', card: '#FFFFFF', primary: '#1769FF', secondary: '#E8F4FF',
      foreground: '#101B35', 'muted-foreground': '#64748B', border: '#DBE5F4', destructive: '#EF4444',
    })) near(hex(value(light, name)), want, name);
    assert.match(css, /:root:not\(\.dark\) \{\n\s+--status-success: 0 200 83;[^\n]*\n\s+--status-warning: 255 152 0;[^\n]*\n\s+--status-info: 33 150 243;/);
  });

  test('gradients and the card shadow', () => {
    assert.equal(value(light, 'gradient-nav-active'), 'linear-gradient(90deg, #1596E8, #1769FF)');
    assert.equal(value(light, 'gradient-header'), 'linear-gradient(120deg, #FFFFFF, #E8F4FF)');
    assert.equal(value(light, 'gradient-primary'), 'linear-gradient(90deg, #009DFF, #1769FF)');
    assert.equal(value(light, 'gradient-status-healthy'), 'linear-gradient(90deg, #E0F8EF, #F0FFFA)');
    assert.equal(value(light, 'shadow-card'), '0 8px 24px rgba(23, 105, 255, 0.08)');
    assert.match(css, /\.cc-card \{\n[^}]*border-radius: 18px;\n\s+box-shadow: var\(--shadow-card\);/);
  });
});

describe('themes', () => {
  test('light is the default; dark and "system" stay selectable', () => {
    assert.match(src('../src/components/Providers.tsx'), /defaultTheme="light" enableSystem/);
    assert.match(src('../src/components/ThemeToggle.tsx'), /resolvedTheme === 'dark' \? 'light' : 'dark'/);
  });

  test('every light-only token has a dark value, and dark keeps its own palette', () => {
    const names = [...light.matchAll(/--([a-z0-9-]+):/g)].map((m) => m[1]).filter((n) => !/^(hero|radius)/.test(n));
    for (const n of names) assert.ok(value(dark, n), `--${n} is missing in .dark`);
    assert.equal(value(dark, 'background'), '222.2 47% 11%');
    assert.equal(value(dark, 'brand-500'), '99 102 241');
    assert.equal(value(dark, 'gradient-nav-active'), 'none');
    assert.equal(value(dark, 'gradient-button'), 'none');
  });

  test('status accents fall back to the stock colour in dark; other shades survive the override', () => {
    const require = createRequire(import.meta.url);
    const { theme } = require('tailwindcss/resolveConfig')(require('../tailwind.config.js'));
    assert.equal(theme.backgroundColor.emerald[500], 'rgb(var(--status-success, 16 185 129) / <alpha-value>)');
    assert.equal(theme.backgroundColor.emerald[600], '#059669');
    assert.equal(theme.backgroundColor.brand[500], 'rgb(var(--brand-500) / <alpha-value>)');
    assert.equal(theme.textColor.emerald[500], '#10b981', 'text keeps the readable scale');
  });
});

describe('components use the tokens', () => {
  test('the platform banner takes its colour from the live health level (never always green)', () => {
    const panels = src('../src/components/dashboard/CommandCenterPanels.tsx');
    for (const [level, cls] of [['healthy', 'healthy'], ['degraded', 'degraded'], ['critical', 'critical'], ['unknown', 'neutral'], ['loading', 'neutral']]) {
      assert.match(panels, new RegExp(`${level}: \\{[^}]*bg: 'cc-status-${cls}'`));
    }
    assert.match(panels, /const l = LEVEL\[health\.level\];/);
  });

  test('a Button with its own background (a red Delete) does not get the blue gradient', () => {
    assert.match(src('../src/components/ui/button.tsx'), /!\/\(\^\|\\s\)bg-\/\.test\(className \?\? ""\)/);
  });
});
