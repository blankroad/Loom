#!/usr/bin/env node
// Generate the app icons from desktop/icon/loom.svg: node desktop/icon/build.mjs
//
// Uses macOS built-in tools only (sips renders the SVG, iconutil packs the .icns); the Windows
// .ico is assembled here from PNG frames. The outputs are committed, so packaging on other hosts
// does not need to run this script. Rerun it after editing loom.svg.
//
//   desktop/icon/loom.icns         macOS bundle icon (Info.plist CFBundleIconFile)
//   desktop/icon/loom.ico          Windows icon (16-256 px)
//   desktop/icon/loom-256.png      window and Dock icon at run time, Linux launcher icon
//   web/favicon.svg, favicon.png   browser tab icon

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const svg = join(here, 'loom.svg');

/** Pack PNG frames into an .ico (PNG-compressed entries, supported since Windows Vista). */
export function buildIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const entries = [];
  let offset = 6 + 16 * frames.length;
  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt16LE(1, 4);   // colour planes
    entry.writeUInt16LE(32, 6);  // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...frames.map(frame => frame.png)]);
}

function render(size, out) {
  execFileSync('sips', ['-s', 'format', 'png', '-z', String(size), String(size), svg, '--out', out], { stdio: 'ignore' });
  return out;
}

function main() {
  if (process.platform !== 'darwin') throw new Error('icon generation uses sips and iconutil (macOS)');
  const work = mkdtempSync(join(tmpdir(), 'loom-icon-'));
  try {
    const iconset = join(work, 'loom.iconset');
    execFileSync('mkdir', ['-p', iconset]);
    for (const size of [16, 32, 128, 256, 512]) {
      render(size, join(iconset, `icon_${size}x${size}.png`));
      render(size * 2, join(iconset, `icon_${size}x${size}@2x.png`));
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', join(here, 'loom.icns')]);
    const frames = [16, 24, 32, 48, 64, 128, 256].map(size => ({ size, png: readFileSync(render(size, join(work, `ico-${size}.png`))) }));
    writeFileSync(join(here, 'loom.ico'), buildIco(frames));
    render(256, join(here, 'loom-256.png'));
    copyFileSync(svg, join(root, 'web', 'favicon.svg'));
    render(64, join(root, 'web', 'favicon.png'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log('icon: wrote desktop/icon/loom.icns, loom.ico, loom-256.png, web/favicon.svg, web/favicon.png');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
