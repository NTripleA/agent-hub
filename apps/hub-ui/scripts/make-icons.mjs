/**
 * Draws the app icons (Dock, home screen, manifest) from the same mark as
 * src/app/icon.svg: a ring and a dot on the dark tile. Run after changing it:
 *
 *   node scripts/make-icons.mjs
 *
 * Writes src/app/apple-icon.png (180, full-bleed: iOS and macOS round the
 * corners themselves), public/icon-192.png and public/icon-512.png (rounded
 * tile), and public/icon-maskable-512.png (full-bleed, mark inside the safe zone).
 */
import fs from 'node:fs';
import path from 'node:path';

import { chromium } from '@playwright/test';

const root = path.resolve(import.meta.dirname, '..');
const TILE = '#1D2025';
const INK = '#E6E8EB';

/** `scale` is the mark's size relative to the tile (1 = as in icon.svg). */
function svg({ rounded, scale }) {
  const ring = 9 * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="100%" height="100%">
  <rect width="32" height="32" ${rounded ? 'rx="7"' : ''} fill="${TILE}"/>
  <circle cx="16" cy="16" r="${ring}" fill="none" stroke="${INK}" stroke-width="${2.2 * scale}"/>
  <circle cx="16" cy="16" r="${3.2 * scale}" fill="${INK}"/>
</svg>`;
}

const outputs = [
  { file: 'src/app/apple-icon.png', size: 180, rounded: false, scale: 1 },
  { file: 'public/icon-192.png', size: 192, rounded: true, scale: 1 },
  { file: 'public/icon-512.png', size: 512, rounded: true, scale: 1 },
  { file: 'public/icon-maskable-512.png', size: 512, rounded: false, scale: 0.85 },
];

// Your installed Chrome, as the e2e tests use (no Playwright browser download).
const browser = await chromium.launch({ channel: 'chrome' });
try {
  for (const output of outputs) {
    const page = await browser.newPage({ viewport: { width: output.size, height: output.size }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}</style>${svg(output)}`);
    const target = path.join(root, output.file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    await page.screenshot({ path: target, omitBackground: true });
    await page.close();
    console.log(`${output.file} (${output.size}px)`);
  }
} finally {
  await browser.close();
}
