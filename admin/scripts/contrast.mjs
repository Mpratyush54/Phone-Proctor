// Checks WCAG AA contrast for text tokens in both themes. Usage: node scripts/contrast.mjs
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
function block(start) {
  const i = css.indexOf(start); const open = css.indexOf("{", i);
  let depth = 1, k = open + 1; while (depth) { if (css[k] === "{") depth++; if (css[k] === "}") depth--; k++; }
  return css.slice(open + 1, k - 1);
}
const vars = (text) => Object.fromEntries([...text.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
const light = vars(block(":root {"));
const dark = { ...light, ...vars(block(':root[data-theme="dark"]')) };

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const pairs = [
  ["text", "surface"], ["text-muted", "surface"], ["text-muted", "surface-subtle"], ["text-muted", "sidebar"], ["text-muted", "surface-hover"], ["text-muted", "surface-active"],
  ["text-subtle", "surface"], ["text-subtle", "sidebar"], ["text-subtle", "surface-subtle"],
  ["accent-text", "surface"], ["accent-text", "accent-soft"], ["text-on-accent", "accent"], ["text-on-accent", "accent-hover"],
  ["success", "success-soft"], ["warning", "warning-soft"], ["danger", "danger-soft"], ["info", "info-soft"],
  ["success", "surface"], ["warning", "surface"], ["danger", "surface"],
  ["feed-text", "feed-bg"], ["feed-muted", "feed-bg"], ["feed-good", "feed-bg"], ["feed-attention", "feed-bg"],
];
let failed = 0;
for (const [name, theme] of [["light", light], ["dark", dark]]) {
  console.log(`\n${name} theme`);
  for (const [fg, bg] of pairs) {
    const value = ratio(theme[fg], theme[bg]); const ok = value >= 4.5; if (!ok) failed++;
    console.log(`${ok ? "pass" : "FAIL"}  ${value.toFixed(2).padStart(5)}  --${fg} on --${bg}`);
  }
}
for (const tag of ["blue", "green", "orange", "purple", "teal", "pink"]) {
  const value = ratio(light["text-on-accent"], light[`tag-${tag}`]); if (value < 4.5) failed++;
  console.log(`${value >= 4.5 ? "pass" : "FAIL"}  ${value.toFixed(2).padStart(5)}  white on --tag-${tag}`);
}
if (failed) { console.error(`\n${failed} pair(s) below 4.5:1`); process.exitCode = 1; } else console.log("\nAll pairs meet WCAG AA (4.5:1).");
