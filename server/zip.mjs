// server/zip.mjs
// 最小 ZIP 打包器：只用 Node 内置模块（zlib.deflateRawSync），不引入第三方依赖。
// 结构：local file header + central directory + EOCD。
// 文件名按 UTF-8 写入并置通用位标志 bit 11（中文名不乱码），时间戳取文件 mtime。

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** 默认排除的目录（相对 rootDir 的顶层路径，忽略大小写） */
const DEFAULT_EXCLUDE = [
  '.git/',
  '.gitignore',
  'docs/reviews/',
  'tests/',
  'runs/',
  'jobs/',
  'server/',
  'verify/',
  'node_modules/',
  '.playwright-cli/',
  '_selftest/',
  '.rebuild-pending',
  '.index-build.lock',
];

/** 上限保护：单文件 512MB、累计 1GB */
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = d.getFullYear();
  if (year < 1980) return { time: 0, date: (1 << 5) | 1 }; // 1980-01-01 00:00:00
  const time =
    ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31);
  const dateBits = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date: dateBits };
}

function normalizeExcludes(list) {
  return list
    .map((s) => String(s || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .map((s) => s.toLowerCase());
}

function isExcluded(rel, excludes) {
  const lower = rel.toLowerCase();
  return excludes.some((ex) => lower === ex || lower.startsWith(ex + '/'));
}

async function walk(dir, base, out, excludes, depth = 0) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    // 枚举失败必须抛错并带上相对目录名：绝不交付一份静默缺文件的 ZIP
    const rel = base || '.';
    throw new Error(`读取目录失败（${rel}）：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const e of entries) {
    if (e.name.startsWith('.') || /\.(?:log|tmp)$/i.test(e.name)) continue;
    if (!base && /^review-.*\.md$/i.test(e.name)) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (isExcluded(rel, excludes)) continue;
    if (e.isSymbolicLink()) continue; // 不跟随软链，避免环
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walk(abs, rel, out, excludes, depth + 1);
    } else if (e.isFile()) {
      out.push({ abs, rel });
    }
  }
}

/**
 * 打包整个目录。
 * @param {string} rootDir 项目根目录
 * @param {{exclude?: string[]}} [opts] 追加排除项（与默认排除项合并；默认项始终生效）
 * @returns {Promise<Buffer>}
 */
export async function zipDir(rootDir, { exclude = [] } = {}) {
  const root = path.resolve(rootDir);
  const excludes = normalizeExcludes([...DEFAULT_EXCLUDE, ...(Array.isArray(exclude) ? exclude : [])]);

  const files = [];
  await walk(root, '', files, excludes);

  if (files.length > 0xffff) {
    throw new Error(`文件数过多（${files.length}），超出 ZIP16 位上限`);
  }

  const chunks = [];
  const central = [];
  let offset = 0;
  let total = 0;
  let actualTotal = 0;

  for (const f of files) {
    let stat;
    try {
      stat = await fsp.stat(f.abs);
    } catch (e) {
      // 读不到就明确终止，绝不让大文件从包里静默消失
      throw new Error(`读取文件失败（${f.rel}）：${e && (e.code || e.message) ? e.code || e.message : e}`);
    }
    if (stat.size > MAX_FILE_BYTES) {
      throw new Error(`单个文件过大（${f.rel}，${stat.size} 字节），超出 512MB 上限`);
    }
    total += stat.size;
    if (total > MAX_TOTAL_BYTES) {
      throw new Error(`打包累计体积超出 1GB 上限（到 ${f.rel} 为止）`);
    }

    let raw;
    try {
      raw = await fsp.readFile(f.abs);
    } catch (e) {
      throw new Error(`读取文件失败（${f.rel}）：${e && (e.code || e.message) ? e.code || e.message : e}`);
    }

    // stat 之后文件可能继续增长：按实际字节数再核一次上限，超出即报错
    if (raw.length > MAX_FILE_BYTES) {
      throw new Error(`单个文件实际大小超限（${f.rel}，${raw.length} 字节），超出 512MB 上限`);
    }
    actualTotal += raw.length;
    if (actualTotal > MAX_TOTAL_BYTES) {
      throw new Error(`打包实际累计体积超出 1GB 上限（到 ${f.rel} 为止）`);
    }

    const crc = crc32(raw);
    let method = 8;
    let data = zlib.deflateRawSync(raw, { level: 9 });
    if (data.length >= raw.length) {
      method = 0; // 压不动（如 jpg）就原样存储
      data = raw;
    }

    const nameBuf = Buffer.from(f.rel, 'utf8');
    const { time, date } = dosDateTime(stat.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // 通用位标志 bit 11：UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    chunks.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); // central directory signature
    cen.writeUInt16LE(20, 4); // version made by
    cen.writeUInt16LE(20, 6); // version needed
    cen.writeUInt16LE(0x0800, 8); // bit 11 UTF-8
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30); // extra len
    cen.writeUInt16LE(0, 32); // comment len
    cen.writeUInt16LE(0, 34); // disk number start
    cen.writeUInt16LE(0, 36); // internal attrs
    cen.writeUInt32LE(0, 38); // external attrs
    cen.writeUInt32LE(offset, 42); // local header offset

    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }

  const count = central.length / 2;
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, cdBuf, eocd]);
}

export { DEFAULT_EXCLUDE };
