// The spec requires WCAG AA (4.5:1) for text: check the colour tokens of web/style.css.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../web/style.css', import.meta.url), 'utf8');
const themes = { light: css, dark: css.slice(css.indexOf('@media (prefers-color-scheme: dark)')) };
const tok = (src, name) => src.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const PAIRS = [
  ...['muted', 'text', 'accent'].flatMap((fg) => ['bg', 'surface', 'surface-2'].map((bg) => [fg, bg])),
  ['accent', 'accent-soft'], ['warn', 'warn-soft'], ['danger', 'danger-soft'],
];

for (const [name, src] of Object.entries(themes)) {
  test(`${name} theme text pairs reach 4.5:1`, () => {
    for (const [fg, bg] of PAIRS) {
      const r = ratio(tok(src, fg), tok(src, bg));
      assert.ok(r >= 4.5, `--${fg} on --${bg} = ${r.toFixed(2)}`);
    }
  });
}
