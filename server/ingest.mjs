// server/ingest.mjs
// 把一次调研产物（runDir 里的 HTML）入库：复制到 pages/、截缩略图、写回 catalog.json、重建 index.html。
// 契约：export async function ingestRun({ rootDir, runDir, jobId, baseUrl, deps }) -> items

import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** 扫描产物时要排除的子目录 */
const EXCLUDED_DIRS = new Set(['build', 'output', 'verify', 'smoke-out', 'node_modules', '.playwright-cli']);

/** 假标题兜底：这些标题视为无效，改用 h1 / 主题 */
const FAKE_TITLE =
  /(渲染自检|自检页面|自检页|渲染检查|渲染测试|页面渲染|smoke[-\s]?test|smoke[-\s]?out|render[-\s]?check|self[-\s]?check|untitled|无标题|空白页|测试页面)/i;

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  laquo: '«',
  raquo: '»',
};

/* ------------------------------------------------------------------ */
/* 目录串行锁 + 原子写                                                  */
/* ------------------------------------------------------------------ */

let catalogLock = Promise.resolve();

/** 串行化 catalog 的「读-改-写」，避免并发覆盖 */
export function withCatalogLock(fn) {
  const run = catalogLock.then(() => fn());
  catalogLock = run.then(
    () => {},
    () => {},
  );
  return run;
}

export function catalogPath(rootDir) {
  return path.join(rootDir, 'catalog.json');
}

export async function readCatalog(rootDir) {
  let txt;
  try {
    txt = await fsp.readFile(catalogPath(rootDir), 'utf8');
  } catch (e) {
    // 只有「文件不存在」才初始化空目录；占用/权限/其它错误一律抛，绝不拿空目录覆盖真实数据
    if (e && e.code === 'ENOENT') return { generatedAt: null, port: 4320, items: [] };
    throw new Error(`读取 catalog.json 失败：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
  let obj;
  try {
    obj = JSON.parse(txt);
  } catch (e) {
    throw new Error(`catalog.json 解析失败：${e && e.message ? e.message : e}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('catalog.json 结构非法（必须是对象）');
  }
  // 缺 items 数组、或 items 里有非对象条目，都视为结构损坏：抛错且绝不落盘
  if (!Array.isArray(obj.items)) {
    throw new Error('catalog.json 结构非法（缺少 items 数组）');
  }
  if (!obj.items.every((it) => it && typeof it === 'object' && !Array.isArray(it))) {
    throw new Error('catalog.json 结构非法（items 中存在非对象条目）');
  }
  return obj;
}

/** Windows 下目标被占用时 rename 会持续 EPERM，这里做有界重试 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);
const RENAME_RETRY_DELAYS = [40, 80, 160, 320, 640];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 有界重试的原子替换；仍失败就抛错，临时文件交给调用方的 finally 清理 */
async function renameWithRetry(tmp, target) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS.length; attempt++) {
    try {
      await fsp.rename(tmp, target);
      return;
    } catch (e) {
      lastErr = e;
      if (!RENAME_RETRY_CODES.has(e && e.code)) break;
      if (attempt < RENAME_RETRY_DELAYS.length) await sleep(RENAME_RETRY_DELAYS[attempt]);
    }
  }
  const why = lastErr && (lastErr.code || lastErr.message);
  throw new Error(`写入 ${path.basename(target)} 失败（${why}），目标可能正被占用`);
}

export async function writeJsonAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let done = false;
  try {
    // 写入与替换放进同一个 try/finally：写一半失败也一定会清理临时文件
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await renameWithRetry(tmp, file);
    done = true;
  } finally {
    if (!done) {
      try {
        await fsp.unlink(tmp);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') {
          console.warn(`[ingest] 清理临时文件失败：${tmp}（${e && (e.code || e.message) ? e.code || e.message : e}）`);
        }
      }
    }
  }
}

export async function writeCatalogAtomic(rootDir, catalog) {
  await writeJsonAtomic(catalogPath(rootDir), catalog);
}

/* ------------------------------------------------------------------ */
/* 依赖装载（缺省时动态 import 别人写的模块，缺失只警告）                */
/* ------------------------------------------------------------------ */

async function loadDeps(deps = {}) {
  const out = { ...deps };

  if (typeof out.makeThumb !== 'function') {
    try {
      const m = await import('./shot.mjs');
      out.makeThumb = m.makeThumb;
    } catch (e) {
      console.warn(`[ingest] 未找到 server/shot.mjs，跳过缩略图（${e.code || e.message}）`);
    }
  }
  if (typeof out.extractKeywords !== 'function') {
    try {
      const m = await import('./keywords.mjs');
      out.extractKeywords = m.extractKeywords;
    } catch (e) {
      console.warn(`[ingest] 未找到 server/keywords.mjs，keywords 留空（${e.code || e.message}）`);
    }
  }
  if (typeof out.writeIndex !== 'function') {
    try {
      const m = await import('./build-index.mjs');
      out.writeIndex = m.writeIndex;
    } catch (e) {
      console.warn(`[ingest] 未找到 server/build-index.mjs，跳过重建入口页（${e.code || e.message}）`);
    }
  }
  return out;
}

/** 写统一待重建标记（模块缺失或写失败只打警告） */
async function markRebuildPendingSafe(rootDir) {
  try {
    const m = await import('./build-index.mjs');
    if (typeof m.markRebuildPending !== 'function') {
      console.warn('[ingest] server/build-index.mjs 未导出 markRebuildPending，跳过待重建标记');
      return;
    }
    await m.markRebuildPending(path.resolve(rootDir));
  } catch (e) {
    console.warn(`[ingest] 写待重建标记失败：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
}

/* ------------------------------------------------------------------ */
/* HTML 解析                                                           */
/* ------------------------------------------------------------------ */

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === '#') {
      const isHex = ent[1] === 'x' || ent[1] === 'X';
      const code = parseInt(isHex ? ent.slice(2) : ent.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    const v = ENTITIES[ent.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function cleanText(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function visibleHtml(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
}

export function extractTitle(html, fallback = '') {
  const vis = visibleHtml(html);
  // 跳过空标题与自检标题，取第一个有效标题；都没有再用 h1，再不行用兜底
  const titles = [...vis.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)]
    .map((m) => cleanText(m[1]))
    .filter(Boolean);
  let title = titles.find((t) => !FAKE_TITLE.test(t)) || '';
  if (!title) {
    const h1s = [...vis.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
      .map((m) => cleanText(m[1]))
      .filter(Boolean);
    title = h1s.find((t) => !FAKE_TITLE.test(t)) || '';
  }
  return title || fallback;
}

/** 按引号边界切出完整的 <meta ...> 标签（属性值里合法的 > 不会把标签截断） */
function metaTags(src) {
  const out = [];
  const re = /<meta\b/gi;
  let m;
  while ((m = re.exec(src))) {
    let i = m.index + m[0].length;
    let quote = null;
    for (; i < src.length; i++) {
      const c = src[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
    }
    out.push(src.slice(m.index, i + 1));
    re.lastIndex = i + 1;
  }
  return out;
}

/**
 * 逐项解析标签属性：只比较完整键名。
 * 这样 data-name 不会被当成 name，属性值里内嵌的 name= / content= 也不会被误判成属性。
 * @returns {Array<[string, string|null]>} [键名, 值] 列表；无值属性值为 null
 */
function parseAttributes(tag) {
  const out = [];
  const src = String(tag || '');
  let i = src.indexOf('<');
  if (i < 0) return out;
  i += 1;
  // 跳过标签名
  while (i < src.length && !/[\s/>]/.test(src[i])) i++;
  while (i < src.length) {
    while (i < src.length && /[\s/]/.test(src[i])) i++;
    if (i >= src.length || src[i] === '>') break;
    const keyStart = i;
    while (i < src.length && !/[\s=/>]/.test(src[i])) i++;
    const key = src.slice(keyStart, i);
    if (!key) {
      i++;
      continue;
    }
    let j = i;
    while (j < src.length && /\s/.test(src[j])) j++;
    if (src[j] !== '=') {
      out.push([key, null]); // 无值属性
      i = j;
      continue;
    }
    j++;
    while (j < src.length && /\s/.test(src[j])) j++;
    const q = src[j];
    if (q === '"' || q === "'") {
      const end = src.indexOf(q, j + 1);
      if (end === -1) {
        out.push([key, src.slice(j + 1)]);
        i = src.length;
      } else {
        out.push([key, src.slice(j + 1, end)]);
        i = end + 1;
      }
    } else {
      const valStart = j;
      while (j < src.length && !/[\s>]/.test(src[j])) j++;
      out.push([key, src.slice(valStart, j)]);
      i = j;
    }
  }
  return out;
}

/** 取完整键名对应的属性值；键不存在返回 null，值为空串时返回 '' */
function attrValue(tag, name) {
  const want = String(name).toLowerCase();
  for (const [k, v] of parseAttributes(tag)) {
    if (k.toLowerCase() === want) return v;
  }
  return null;
}

export function extractDesc(html, fallback = '') {
  const vis = visibleHtml(html);
  let desc = '';
  for (const tag of metaTags(vis)) {
    const name = (attrValue(tag, 'name') || '').toLowerCase();
    if (name !== 'description') continue;
    const content = attrValue(tag, 'content');
    const t = content === null ? '' : cleanText(content);
    if (!t) continue; // 空描述跳过，继续找下一条 meta
    desc = t;
    break;
  }
  if (!desc) {
    const ps = vis.match(/<p\b[^>]*>([\s\S]*?)<\/p>/gi) || [];
    for (const raw of ps) {
      const inner = raw.replace(/^<p\b[^>]*>/i, '').replace(/<\/p>$/i, '');
      const t = cleanText(inner);
      if (!t) continue;
      if (FAKE_TITLE.test(t)) continue; // 自检标题跳过，再用兜底
      desc = t;
      break;
    }
  }
  // 既没有 meta description 也没有有效 <p>：用标题兜底，再不行给「新调研」
  if (!desc) desc = String(fallback || '').trim() || '新调研';
  if (desc.length > 60) desc = desc.slice(0, 59) + '…';
  return desc;
}

/** 去掉注释、script、style、svg 之后的可见文本 */
function visibleText(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectNeedsJs(html) {
  const src = String(html);
  const scripts = (src.match(/<script\b/gi) || []).length;
  const svgs = (src.match(/<svg\b/gi) || []).length;
  if (scripts === 0 || svgs > 0) return false;
  // 有脚本但没 SVG：只有「去掉脚本后几乎没正文」才判为需要 JS，
  // 否则「纯静态正文 + 一段 JSON 数据脚本」的页面会被误判
  return visibleText(src).length < 200;
}

/* ------------------------------------------------------------------ */
/* id / slug                                                           */
/* ------------------------------------------------------------------ */

/** slug 只保留 [a-z0-9-]；中文等非 ASCII 一律丢掉，交给调用方兜底 */
export function slugify(text, maxLen = 40) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7e]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
}

function maxSeq(items) {
  let max = 0;
  for (const it of items) {
    const m = String(it && it.id ? it.id : '').match(/^(\d+)/);
    if (m) max = Math.max(max, parseInt(m[1], 10) || 0);
  }
  return max;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function normalizeRel(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/* ------------------------------------------------------------------ */
/* 产物发现                                                            */
/* ------------------------------------------------------------------ */

export function parseResultLines(text) {
  const out = [];
  if (!text) return out;
  const re = /^[ \t]*RESULT_HTML[ \t]*=[ \t]*(.+?)[ \t]*$/gim;
  let m;
  while ((m = re.exec(String(text)))) out.push(m[1]);
  return out;
}

function resolveInRun(runDir, rel) {
  const cleaned = String(rel || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0')) return null;
  const abs = path.resolve(runDir, cleaned);
  if (abs !== runDir && !abs.startsWith(runDir + path.sep)) return null; // 禁止越界
  return abs;
}

function isExcludedRel(rel) {
  const norm = normalizeRel(rel);
  if (/\.nojs\.html$/i.test(norm)) return true;
  const segs = norm.split('/');
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i].toLowerCase();
    if (EXCLUDED_DIRS.has(s) || s.startsWith('.')) return true;
  }
  return false;
}

/** 同一产物按规范化路径去重（Windows 下大小写不敏感，否则会分配两个 id） */
function dedupeKey(abs) {
  const p = path.resolve(abs);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

async function realpathOrNull(p) {
  try {
    return await fsp.realpath(p);
  } catch {
    return null;
  }
}

/** 平台一致的包含判断：target 必须真的落在 parent 内（Windows 下统一小写） */
function isInside(parent, target) {
  const a = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const b = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = path.relative(a, b);
  if (!rel || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]+/).some((seg) => seg === '..');
}

/**
 * 产物准入规则（日志指定的路径与扫描到的路径共用）：
 * 扩展名必须是 .html（大小写不敏感）、必须是普通文件、排除 *.nojs.html 与排除目录下的文件，
 * 并且真实路径必须仍然落在 runDir 内（符号链接/联接点越界一律忽略）。
 * @returns {Promise<string|null>} 通过校验的真实绝对路径，否则 null
 */
async function verifyProduct(abs, run) {
  const base = path.basename(abs);
  if (!/\.html$/i.test(base)) return null;
  if (/\.nojs\.html$/i.test(base)) return null;
  const rel = normalizeRel(path.relative(run, abs));
  if (isExcludedRel(rel)) return null;

  const realRun = await realpathOrNull(run);
  const realAbs = await realpathOrNull(abs);
  if (!realRun || !realAbs) return null;
  if (!isInside(realRun, realAbs)) return null; // 链接/联接点越界：忽略

  let st;
  try {
    st = await fsp.stat(realAbs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  return realAbs;
}

async function scanProducts(runDir, maxDepth = 2) {
  const candidates = [];
  async function walk(dir, base, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const e of entries) {
      const rel = base ? `${base}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (depth + 1 > maxDepth) continue;
        const lower = e.name.toLowerCase();
        if (EXCLUDED_DIRS.has(lower) || lower.startsWith('.')) continue;
        await walk(path.join(dir, e.name), rel, depth + 1);
      } else if (e.isFile()) {
        candidates.push(path.join(dir, e.name));
      }
    }
  }
  await walk(runDir, '', 0);

  const out = [];
  const seen = new Set();
  for (const abs of candidates) {
    const real = await verifyProduct(abs, runDir);
    if (!real) continue;
    const key = dedupeKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(real);
  }
  return out;
}

async function findProducts({ root, run, jobId, resultPaths, logText }) {
  const fromLog = [];
  if (Array.isArray(resultPaths)) fromLog.push(...resultPaths);
  fromLog.push(...parseResultLines(logText || ''));

  // 调用方已经给了权威的 stdout 文本时，不再回读混合了 stdout/stderr 的日志文件：
  // stderr 里的 RESULT_HTML= 绝不能被当成产物路径
  const callerGaveLog = typeof logText === 'string';
  if (!fromLog.length && jobId && !callerGaveLog) {
    try {
      const txt = await fsp.readFile(path.join(root, 'jobs', `${jobId}.log`), 'utf8');
      fromLog.push(...parseResultLines(txt));
    } catch {
      /* 没有日志文件就算了，下面走扫描 */
    }
  }

  const abs = [];
  const seen = new Set();
  for (const rel of fromLog) {
    const a = resolveInRun(run, rel);
    if (!a) continue;
    const real = await verifyProduct(a, run);
    if (!real) continue;
    const key = dedupeKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    abs.push(real);
  }
  if (abs.length) return abs;

  return await scanProducts(run);
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

const reservedIds = new Set();
const reservedSeqs = new Set();

async function fileExists(p) {
  try {
    const st = await fsp.stat(p);
    return st.isFile();
  } catch {
    return false;
  }
}

async function checkThumbFile(root, value) {
  if (typeof value !== 'string' || !value) return null;
  const rel = normalizeRel(value);
  const abs = path.resolve(root, rel);
  if (path.isAbsolute(rel) || !isInside(root, abs)) return null;
  const realRoot = await realpathOrNull(root);
  const realAbs = await realpathOrNull(abs);
  if (!realRoot || !realAbs || !isInside(realRoot, realAbs)) return null;
  const st = await fsp.stat(realAbs).catch(() => null);
  return st?.isFile() ? { rel, abs, size: st.size } : null;
}

/**
 * 分配条目 id：目录里已有、本批已占用、或目标发布文件已存在时换下一个序号，
 * 绝不覆盖已有发布文件。
 */
async function allocateId(root, title) {
  return withCatalogLock(async () => {
    const cat = await readCatalog(root);
    let seq = maxSeq(cat.items) + 1;
    const base0 = slugify(title);
    for (let guard = 0; guard < 1000; guard++) {
      while (reservedSeqs.has(seq)) seq++;
      const base = base0 || `topic-${seq}`;
      const id = `${String(seq).padStart(2, '0')}-${base}`;
      const taken =
        cat.items.some((it) => it && it.id === id) ||
        reservedIds.has(id) ||
        (await fileExists(path.join(root, 'pages', `${id}.html`))) ||
        (await fileExists(path.join(root, 'thumbs', `${id}.jpg`))) ||
        (await fileExists(path.join(root, 'thumbs', `${id}.dark.jpg`)));
      if (!taken) {
        reservedSeqs.add(seq);
        reservedIds.add(id);
        return { id, seq };
      }
      seq++; // 目标文件已存在：换下一个序号
    }
    throw new Error('无法分配可用的条目 id（连续 1000 个序号都被占用）');
  });
}

/**
 * 一次性读入产物字节：元数据解析与发布文件都基于这同一份 Buffer，
 * 消除「校验后被替换」的窗口（不再按路径二次读取/复制）。
 */
async function readProductBytes(abs) {
  const fh = await fsp.open(abs, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`产物不是普通文件：${abs}`);
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 入库一次调研产物。
 * @param {object} o
 * @param {string} o.rootDir 项目根目录
 * @param {string} o.runDir  本次调研的工作目录（runs/<jobId>）
 * @param {string} [o.jobId]
 * @param {string} [o.baseUrl] 服务地址（仅用于日志）
 * @param {{makeThumb?:Function, extractKeywords?:Function, writeIndex?:Function}} [o.deps]
 * @param {string[]} [o.resultPaths] worker 从子进程输出里抓到的 RESULT_HTML 路径
 * @param {string} [o.logText] 子进程日志全文（可选）
 * @param {string} [o.topic] 主题（标题兜底用）
 * @returns {Promise<object[]>} 新增的 catalog 条目
 */
export async function ingestRun({ rootDir, runDir, jobId, baseUrl, deps = {}, resultPaths, logText, topic } = {}) {
  const root = path.resolve(rootDir);
  const run = path.resolve(runDir);
  const d = await loadDeps(deps);

  const products = await findProducts({ root, run, jobId, resultPaths, logText });
  if (!products.length) {
    throw new Error('未找到可入库的调研产物（RESULT_HTML 缺失，工作目录内也没有可用的 .html）');
  }

  const realRoot = await fsp.realpath(root);
  for (const name of ['pages', 'thumbs']) {
    const dir = path.join(root, name);
    await fsp.mkdir(dir, { recursive: true });
    if (dedupeKey(await fsp.realpath(dir)) !== dedupeKey(path.join(realRoot, name))) {
      throw new Error(`${name}目录指向其他位置`);
    }
  }

  const items = [];
  const allocated = [];
  const allocatedSeqs = [];
  /** 本批已写出的公开产物：任一步失败都要回滚，绝不留下已公开但无目录记录的产物 */
  const written = [];
  try {
    for (const abs of products) {
      // 读一次就用这份字节：解析与发布都基于同一个 Buffer
      const buf = await readProductBytes(abs);
      const html = buf.toString('utf8');
      const title = extractTitle(html, String(topic || '').trim() || (jobId ? `调研 ${jobId}` : '新调研'));
      const desc = extractDesc(html, title);
      const needsJs = detectNeedsJs(html);

      let keywords = [];
      if (typeof d.extractKeywords === 'function') {
        try {
          const kw = await d.extractKeywords(html, { max: 40 });
          if (Array.isArray(kw)) {
            const seen = new Set();
            for (const k of kw) {
              const s = String(k || '').trim();
              if (!s || seen.has(s)) continue;
              seen.add(s);
              keywords.push(s);
              if (keywords.length >= 40) break;
            }
          }
        } catch (e) {
          console.warn(`[ingest] 关键词抽取失败：${e.message}`);
        }
      }

      const { id, seq } = await allocateId(root, title);
      allocated.push(id);
      allocatedSeqs.push(seq);
      const pageRel = `pages/${id}.html`;
      const pageAbs = path.join(root, 'pages', `${id}.html`);
      // 分配编号后若有其他写入者抢先创建文件，绝不覆盖或回滚对方的成果。
      const page = await fsp.open(pageAbs, 'wx');
      written.push(pageAbs);
      try {
        await page.writeFile(buf);
      } finally {
        await page.close();
      }

      const wantThumb = `thumbs/${id}.jpg`;
      // 只有缩略图真的生成成功（文件存在且大小 > 0）才写进 catalog，失败一律留空串，避免入口页裂图
      let thumbRel = '';
      let thumbDark;
      let thumbTone;
      if (typeof d.makeThumb === 'function') {
        const thumbAbs = path.resolve(root, wantThumb);
        const thumbExisted = await fileExists(thumbAbs);
        const wantDark = `thumbs/${id}.dark.jpg`;
        const darkExisted = await fileExists(path.resolve(root, wantDark));
        try {
          const r = await d.makeThumb({ rootDir: root, pageRel, outRel: wantThumb });
          if (r && (r.cleanupFailed || r.cleanupError)) {
            console.warn(
              `[ingest] 缩略图会话清理有问题（${id}）：cleanupFailed=${!!r.cleanupFailed} ${r.cleanupError || ''}`,
            );
          }
          const light = await checkThumbFile(root, r?.outRel);
          if (light?.rel === wantThumb && light.size > 0) {
            thumbRel = light.rel;
          } else {
            console.warn(`[ingest] 缩略图路径无效或文件缺失、为空（${id}），catalog中thumb留空`);
          }
          if (r?.darkOutRel != null) {
            const dark = await checkThumbFile(root, r.darkOutRel);
            if (dark?.rel === wantDark && dark.size > 0) {
              thumbDark = dark.rel;
            } else {
              console.warn(`[ingest] 深色缩略图路径无效或文件缺失、为空（${id}），跳过thumbDark`);
            }
          }
          if (thumbRel && !thumbDark) {
            if (r.tone === 'dark' || r.tone === 'light') thumbTone = r.tone;
            else console.warn(`[ingest] 缩略图明暗值无效（${id}），跳过thumbTone`);
          }
        } catch (e) {
          console.warn(`[ingest] 缩略图生成失败（${id}）：${e.message}`);
          if (e && (e.cleanupFailed || e.cleanupError)) {
            console.warn(
              `[ingest] 该次截图清理异常（${id}）：cleanupFailed=${!!e.cleanupFailed} ${e.cleanupError || ''}`,
            );
          }
        } finally {
          if (!thumbExisted) {
            const created = await checkThumbFile(root, wantThumb);
            if (created) written.push(created.abs);
          }
          if (!darkExisted) {
            const created = await checkThumbFile(root, wantDark);
            if (created) written.push(created.abs);
          }
        }
      } else {
        console.warn(`[ingest] 缩略图模块不可用（${id}），catalog 中 thumb 留空`);
      }

      items.push({
        id,
        title,
        desc,
        date: today(),
        addedAt: new Date().toISOString(),
        group: 'web',
        tags: ['新调研'],
        keywords,
        page: pageRel,
        thumb: thumbRel,
        ...(thumbDark ? { thumbDark } : {}),
        ...(thumbTone ? { thumbTone } : {}),
        source: abs,
        extras: [],
        needsJs,
      });
      console.log(`[ingest] 已入库 ${id} ← ${path.relative(run, abs)}${baseUrl ? ` （服务 ${baseUrl}）` : ''}`);
    }

    await withCatalogLock(async () => {
      const cat = await readCatalog(root);
      for (const it of items) {
        if (cat.items.some((x) => x && x.id === it.id)) {
          console.warn(`[ingest] 目录中已存在同 id 条目 ${it.id}，仍按追加处理`);
        }
        cat.items.push(it);
      }
      cat.generatedAt = new Date().toISOString();
      await writeCatalogAtomic(root, cat);
    });
  } catch (e) {
    // 入库失败：回滚本批已写出的 pages/ 与 thumbs/ 产物
    for (const f of written) {
      try {
        await fsp.unlink(f);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          console.warn(`[ingest] 回滚产物失败：${f}（${err && (err.code || err.message) ? err.code || err.message : err}）`);
        }
      }
    }
    throw e;
  } finally {
    for (const id of allocated) reservedIds.delete(id);
    for (const seq of allocatedSeqs) reservedSeqs.delete(seq);
  }

  if (typeof d.writeIndex === 'function') {
    try {
      await d.writeIndex(root);
    } catch (e) {
      console.warn(`[ingest] 重建入口页失败（不算入库失败）：${e.message}`);
      await markRebuildPendingSafe(root);
    }
  } else {
    console.warn('[ingest] 未找到 server/build-index.mjs，跳过重建入口页');
    await markRebuildPendingSafe(root);
  }

  return items;
}
