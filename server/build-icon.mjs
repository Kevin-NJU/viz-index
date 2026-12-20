#!/usr/bin/env node
// 从 assets/favicon.svg 生成各尺寸 PNG 与 icon.ico（无头浏览器截图，ICO 内嵌 PNG）。
// 用法：node server/build-icon.mjs
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SVG = path.join(ROOT, 'assets', 'favicon.svg');
const SIZES = [16, 32, 48, 180, 256];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function browserList() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const la = process.env.LOCALAPPDATA || '';
  return [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    la && path.join(la, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    la && path.join(la, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter((c) => c && existsSync(c));
}

function packIco(entries) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  const dir = Buffer.alloc(16 * entries.length);
  let off = 6 + dir.length;
  entries.forEach((e, i) => {
    const b = dir.subarray(i * 16, i * 16 + 16);
    b[0] = e.size >= 256 ? 0 : e.size;
    b[1] = e.size >= 256 ? 0 : e.size;
    b.writeUInt16LE(1, 4);
    b.writeUInt16LE(32, 6);
    b.writeUInt32LE(e.buf.length, 8);
    b.writeUInt32LE(off, 12);
    off += e.buf.length;
  });
  return Buffer.concat([head, dir, ...entries.map((e) => e.buf)]);
}

const browsers = browserList();
if (!browsers.length) throw new Error('找不到 Chrome/Edge，无法截图生成图标');
const svg = readFileSync(SVG, 'utf8');
const tmp = mkdtempSync(path.join(tmpdir(), 'vizicon-'));
const pngs = new Map();
try {
  for (const s of SIZES) {
    const sized = svg.replace('width="64"', `width="${s}"`).replace('height="64"', `height="${s}"`);
    const html = path.join(tmp, `icon-${s}.html`);
    const out = path.join(tmp, `icon-${s}.png`);
    writeFileSync(
      html,
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}</style></head><body>${sized}</body></html>`,
      'utf8',
    );
    let buf = null;
    for (const b of browsers) {
      const r = spawnSync(
        b,
        [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          '--default-background-color=00000000',
          `--window-size=${s},${s}`,
          `--screenshot=${out}`,
          '--virtual-time-budget=2000',
          `file:///${html.replace(/\\/g, '/')}`,
        ],
        { timeout: 60000, windowsHide: true },
      );
      if (r.status !== 0) continue;
      let cand;
      try {
        cand = readFileSync(out);
      } catch {
        continue;
      }
      if (!cand.subarray(0, 8).equals(PNG_MAGIC)) continue;
      if (cand.readUInt32BE(16) !== s || cand.readUInt32BE(20) !== s) continue;
      buf = cand;
      break;
    }
    if (!buf) throw new Error(`size=${s} 全部浏览器截图失败`);
    pngs.set(s, buf);
  }
  writeFileSync(path.join(ROOT, 'assets', 'favicon-32.png'), pngs.get(32));
  writeFileSync(path.join(ROOT, 'assets', 'favicon-180.png'), pngs.get(180));
  const ico = packIco([16, 32, 48, 256].map((s) => ({ size: s, buf: pngs.get(s) })));
  writeFileSync(path.join(ROOT, 'assets', 'icon.ico'), ico);
  console.log(`已生成 favicon-32.png、favicon-180.png、icon.ico（${ico.length} 字节，含 16/32/48/256）`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}