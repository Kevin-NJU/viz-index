// server/shot.mjs
// 缩略图截图：自起临时静态服务 + playwright-cli 无头截图，产物落成 JPEG。
//
// 契约（后端按这个调用）：
//   export async function makeThumb({ rootDir, pageRel, outRel, width = 1280, height = 800 })
//     → { outRel, bytes, darkOutRel, darkBytes, tone, cleanupFailed, cleanupError }
//   rootDir : viz-index 根目录绝对路径
//   pageRel : 如 'pages/01-ai-reputation.html'
//   outRel  : 如 'thumbs/01-ai-reputation.jpg'
//   返回的 outRel 一定是真实存在的文件路径（扩展名按实际产物给）。
//
// 全程无头（不带 --headed），不弹窗、不抢前台焦点。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { inflateSync } from 'node:zlib';

const MAX_BYTES = 150 * 1024;
const JPEG_QUALITIES = [80, 65, 50, 38];
const CLI_TIMEOUT_MS = 180000;
const CLOSE_TIMEOUT_MS = 30000;

/** 与主服务一致的沙箱：活动报告脚本拿不到与内部文件同源的权限 */
const SANDBOX_CSP = 'sandbox allow-scripts allow-popups allow-top-navigation';

/** 临时服务除「本次要截的那个页面文件」外，只发布这两个公开目录 */
const PUBLIC_TOP = new Set(['assets', 'thumbs']);

/** 本次要截的目标页允许真实落在的顶层目录（正常入库页在 pages/，资源页可能在 assets/） */
const TARGET_TOP = new Set(['pages', 'assets', 'thumbs']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
};

const IS_WIN = process.platform === 'win32';
const foldCase = (p) => (IS_WIN ? String(p).toLowerCase() : String(p));

/** 把相对路径安全地拼到 root 下，越界就抛错 */
function safeJoin(root, rel) {
  const abs = path.resolve(root, rel);
  const back = path.relative(root, abs);
  if (back.startsWith('..') || path.isAbsolute(back)) {
    throw new Error(`路径越界，不在 rootDir 内：${rel}`);
  }
  return abs;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** 非法路径段：空、. ..、点开头、含反斜杠/百分号/控制字符 */
function isBadSegment(seg) {
  if (!seg) return true;
  if (seg === '.' || seg === '..') return true;
  if (seg.startsWith('.')) return true;
  if (/[\x00-\x1f\x7f\\%]/.test(seg)) return true;
  return false;
}

/** target 必须真的落在 root 内；越界返回 null */
function relInside(root, target) {
  const rel = path.relative(foldCase(root), foldCase(target));
  if (!rel || path.isAbsolute(rel)) return null;
  if (rel.split(/[\\/]+/).some((seg) => seg === '..')) return null;
  return rel;
}

/**
 * 起一个只监听 127.0.0.1 的临时静态服务。
 * 只发布：① 本次要截图的那一个页面文件；② assets/ 与 thumbs/ 下的公开资源。
 * jobs/、runs/、server/、点开头文件以及其它一切一律 404；活动页面带沙箱 CSP。
 * @param {string} rootDir 项目根目录
 * @param {string} [pageAbs] 本次要截图的页面绝对路径
 */
export function startStaticServer(rootDir, pageAbs) {
  return new Promise((resolve, reject) => {
    const root = path.resolve(String(rootDir));
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch (e) {
      reject(new Error(`临时静态服务：rootDir 不可用 → ${root}（${e && (e.code || e.message) ? e.code || e.message : e}）`));
      return;
    }
    let realPage = null;
    if (pageAbs) {
      try {
        realPage = fs.realpathSync(pageAbs);
      } catch {
        realPage = null;
      }
    }
    const realPageKey = realPage ? foldCase(realPage) : null;
    // 目标页的词法路径（未解析软链/联接点）：请求路径必须与它精确一致，不允许经别名指向别的文件
    const pageLexKey = pageAbs ? foldCase(path.resolve(String(pageAbs))) : null;
    const state = { pageStatus: 0 };

    const server = http.createServer((req, res) => {
      const deny = (code, msg) => {
        res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(msg);
      };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        deny(405, 'method not allowed');
        return;
      }

      // ① 词法校验：必须先看原始请求路径（new URL 会先把 .. / . 归一化掉，点段就漏了）
      const rawPath = String(req.url || '').split('#')[0].split('?')[0];
      if (!rawPath || rawPath.includes('\0')) {
        deny(404, 'not found');
        return;
      }
      let decoded;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        deny(400, 'bad request');
        return;
      }
      if (decoded.includes('\0')) {
        deny(404, 'not found');
        return;
      }
      let rel = decoded.replace(/^\/+/, '');
      if (!rel) rel = 'index.html';
      if (rel.endsWith('/')) rel += 'index.html';
      const reqSegs = rel.split('/');
      // 任何以 . 开头的段、空段、含反斜杠/百分号/控制字符的段一律 404
      if (reqSegs.some(isBadSegment)) {
        deny(404, 'not found');
        return;
      }

      let fileAbs;
      try {
        fileAbs = safeJoin(root, rel);
      } catch {
        deny(404, 'not found');
        return;
      }
      const lexExactPage = pageLexKey !== null && foldCase(fileAbs) === pageLexKey;
      const lexTop = foldCase(reqSegs[0]);
      // 非公开顶层（jobs/、runs/、server/、pages/ 下的其它页面……）在词法阶段就 404，
      // 哪怕它经文件系统别名指向一个公开文件
      if (!lexExactPage && !PUBLIC_TOP.has(lexTop)) {
        deny(404, 'not found');
        return;
      }

      // ② 真实目标校验：必须仍在 rootDir 内、逐段合法、且是普通文件
      let realAbs;
      try {
        realAbs = fs.realpathSync(fileAbs);
      } catch {
        deny(404, 'not found');
        return;
      }
      const inside = relInside(realRoot, realAbs);
      if (!inside) {
        deny(404, 'not found');
        return;
      }
      const realSegs = inside.split(/[\\/]+/);
      if (realSegs.some(isBadSegment)) {
        deny(404, 'not found');
        return;
      }
      let st;
      try {
        st = fs.statSync(realAbs);
      } catch {
        deny(404, 'not found');
        return;
      }
      if (!st.isFile()) {
        deny(404, 'not found');
        return;
      }

      // ③ 目标页必须「精确匹配」请求路径：词法路径与真实目标都必须是同一个文件，
      //    且真实位置仍要落在允许的公开顶层目录里（不允许经别名把内部文件当目标页返回）
      const realTopForPage = foldCase(realSegs[0] || '');
      const isPage =
        lexExactPage &&
        realPageKey !== null &&
        foldCase(realAbs) === realPageKey &&
        realSegs.length >= 2 &&
        TARGET_TOP.has(realTopForPage);
      if (!isPage) {
        const realTop = foldCase(realSegs[0]);
        // 公开资源：真实目标必须仍落在允许的公开顶层目录里，且与请求顶层一致（禁止跨目录别名）
        if (realSegs.length < 2 || !PUBLIC_TOP.has(realTop) || realTop !== lexTop) {
          deny(404, 'not found');
          return;
        }
      }

      const headers = {
        'Content-Type': MIME[path.extname(realAbs).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      };
      if (isPage) {
        // 活动页面一律沙箱：脚本可跑，但拿不到与内部文件同源的权限
        headers['Content-Security-Policy'] = SANDBOX_CSP;
        state.pageStatus = 200;
      }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(realAbs)
        .on('error', () => {
          res.destroy();
        })
        .pipe(res);
    });

    server.on('error', (e) => reject(new Error(`临时静态服务启动失败：${e.message}`)));
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        /** 本次要截的页面最近一次响应状态（0 = 还没被请求过 / 被拒绝） */
        getPageStatus: () => state.pageStatus,
        close: () =>
          new Promise((r) => {
            try {
              server.closeAllConnections?.();
            } catch {
              /* ignore */
            }
            server.close(() => r());
          }),
      });
    });
  });
}

function findBash() {
  const cands = [
    process.env.PLAYWRIGHT_CLI_BASH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    '/bin/bash',
    '/usr/bin/bash',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return 'bash';
}

function resolveWrapper() {
  const wrapper =
    process.env.PLAYWRIGHT_CLI_WRAPPER ||
    path.join(os.homedir(), '.qoder-cn', 'skills', 'playwright', 'scripts', 'playwright_cli.sh');
  if (!fs.existsSync(wrapper)) {
    throw new Error(`找不到 playwright wrapper 脚本：${wrapper}`);
  }
  return wrapper;
}

/** 调一次 playwright-cli（走 skill 的 wrapper，全程后台无头） */
function cli(args, cwd, timeoutMs = CLI_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let bash, wrapper;
    try {
      bash = findBash();
      wrapper = resolveWrapper();
    } catch (e) {
      reject(e);
      return;
    }

    const child = spawn(bash, [toPosix(wrapper), ...args], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      const e = new Error(`playwright-cli 超时（${timeoutMs}ms）：${args.join(' ')}`);
      e.timedOut = true;
      reject(e);
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      err += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`playwright-cli 启动失败：${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ out, err });
        return;
      }
      const tail = `${out}\n${err}`.trim().split('\n').slice(-12).join('\n');
      reject(new Error(`playwright-cli 失败（退出码 ${code}）：${args.join(' ')}\n${tail}`));
    });
  });
}

/** 生成一段 run-code 用的截图函数，写进临时文件（避免命令行转义中文/空格） */
function writeShotCode(dir, { outAbs, quality, colorScheme, resizeTo }) {
  const file = path.join(dir, 'shot.js');
  const format = quality === undefined ? "type: 'png'" : `type: 'jpeg', quality: ${quality}`;
  const body = [
    'async (page) => {',
    resizeTo ? `  await page.setViewportSize({ width: ${resizeTo.w}, height: ${resizeTo.h} });` : '',
    `  await page.emulateMedia({ colorScheme: '${colorScheme}' });`,
    "  try { await page.waitForLoadState('networkidle', { timeout: 8000 }); } catch (e) {}",
    '  try { await page.evaluate(() => (document.fonts && document.fonts.ready) ? document.fonts.ready.then(() => true) : true); } catch (e) {}',
    '  await page.waitForTimeout(700);',
    `  await page.screenshot({ path: ${JSON.stringify(toPosix(outAbs))}, ${format}, scale: 'css', animations: 'disabled' });`,
    "  return 'ok';",
    '}',
  ]
    .filter(Boolean)
    .join('\n');
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

function paeth(a, b, c) {
  const estimate = a + b - c;
  const da = Math.abs(estimate - a);
  const db = Math.abs(estimate - b);
  const dc = Math.abs(estimate - c);
  if (da <= db && da <= dc) return a;
  return db <= dc ? b : c;
}

/** 浏览器截图为非隔行的8位RGB/RGBA PNG，反滤波后计算整图的加权平均亮度。 */
function pngTone(file) {
  const png = fs.readFileSync(file);
  if (png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('PNG文件头无效');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const colorType = png[25];
  if (!width || !height || png[24] !== 8 || ![2, 6].includes(colorType) || png[28] !== 0) {
    throw new Error('不支持的PNG截图格式');
  }

  const chunks = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > png.length) throw new Error('PNG数据不完整');
    if (type === 'IDAT') chunks.push(png.subarray(offset + 8, end));
    if (type === 'IEND') break;
    offset = end + 4;
  }

  const channels = colorType === 2 ? 3 : 4;
  const stride = width * channels;
  const length = (stride + 1) * height;
  const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: length });
  if (pixels.length !== length) throw new Error('PNG像素数据长度错误');
  let total = 0;
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1) + 1;
    const filter = pixels[start - 1];
    if (filter > 4) throw new Error('未知的PNG行滤波方式');
    if (filter !== 0) {
      for (let x = 0; x < stride; x++) {
        const i = start + x;
        const left = x >= channels ? pixels[i - channels] : 0;
        const up = y > 0 ? pixels[i - stride - 1] : 0;
        const upLeft = y > 0 && x >= channels ? pixels[i - stride - 1 - channels] : 0;
        switch (filter) {
          case 1: pixels[i] += left; break;
          case 2: pixels[i] += up; break;
          case 3: pixels[i] += (left + up) >> 1; break;
          case 4: pixels[i] += paeth(left, up, upLeft); break;
        }
      }
    }
    for (let x = start; x < start + stride; x += channels) {
      total += 2126 * pixels[x] + 7152 * pixels[x + 1] + 722 * pixels[x + 2];
    }
  }
  return total < 0.5 * 255 * 10000 * width * height ? 'dark' : 'light';
}

/**
 * 校验截图候选：普通文件、大小 > 0、魔数正确（JPEG FF D8 FF / PNG 89 50 4E 47）、且不超过上限。
 * 任何一条不满足都抛错——不合格的候选绝不会被挪到最终路径。
 */
function validateImageFile(file, maxBytes = MAX_BYTES) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error(`截图产物不存在 → ${file}`);
  }
  if (!st.isFile()) throw new Error(`截图产物不是普通文件 → ${file}`);
  if (st.size <= 0) throw new Error(`截图产物为空 → ${file}`);
  const head = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 8, 0);
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
  const isJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  if (!isJpeg && !isPng) throw new Error(`截图产物不是合法的 JPEG/PNG → ${file}`);
  if (st.size > maxBytes) {
    throw new Error(`截图产物超过 ${maxBytes} 字节上限（实际 ${st.size}）→ ${file}`);
  }
  return st.size;
}

/** 校验通过后再把临时产物挪到最终路径（有界重试，失败抛中文 Error） */
async function moveIntoPlace(tmpOut, outAbs) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 5; attempt++) {
    try {
      await fs.promises.rename(tmpOut, outAbs);
      return;
    } catch (e) {
      lastErr = e;
      if (attempt < 5) await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`截图产物写入最终路径失败（${lastErr && (lastErr.code || lastErr.message)}）→ ${outAbs}`);
}

/** 关闭浏览器失败要打中文警告，并让调用方看得见（返回 { ok, error }） */
async function closeBrowser(session, cwd, runCli) {
  try {
    await runCli(['--session', session, 'close'], cwd, CLOSE_TIMEOUT_MS);
    return { ok: true, error: '' };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    console.warn(`[shot] 浏览器会话 ${session} 关闭失败：${msg}`);
    return { ok: false, error: msg };
  }
}

/** 同一输出路径的进程内互斥：两个请求同时刷新同一条目时排队，不各自替换 */
const outLocks = new Map();
function withOutLock(key, fn) {
  const prev = outLocks.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const chained = run.then(
    () => {},
    () => {},
  );
  outLocks.set(key, chained);
  chained.then(() => {
    if (outLocks.get(key) === chained) outLocks.delete(key);
  });
  return run;
}

/**
 * 给一个页面截首屏缩略图
 * @param {{rootDir: string, pageRel: string, outRel: string, width?: number, height?: number, cli?: Function}} opts
 *        opts.cli 仅供自测注入替身（正常调用不要传）
 * @returns {Promise<{outRel: string, bytes: number, cleanupFailed: boolean, cleanupError: string}>}
 */
export async function makeThumb({ rootDir, pageRel, outRel, width = 1280, height = 800, cli: cliOverride } = {}) {
  if (!rootDir) throw new Error('makeThumb：缺少 rootDir（viz-index 根目录绝对路径）');
  if (!pageRel) throw new Error('makeThumb：缺少 pageRel（页面相对路径）');
  if (!outRel) throw new Error('makeThumb：缺少 outRel（缩略图相对路径）');

  const root = path.resolve(String(rootDir));
  if (!fs.existsSync(root)) throw new Error(`makeThumb：rootDir 不存在 → ${root}`);

  const pageAbs = safeJoin(root, pageRel);
  let pageStat;
  try {
    pageStat = fs.statSync(pageAbs);
  } catch {
    throw new Error(`makeThumb：页面不存在 → ${pageAbs}`);
  }
  // 输入必须是普通文件：目录/设备一律拒绝
  if (!pageStat.isFile()) throw new Error(`makeThumb：页面不是普通文件 → ${pageAbs}`);

  // 产物一律是 JPEG；扩展名不是 .jpg/.jpeg 时按实际产物改写返回的 outRel
  const ext = path.extname(outRel);
  let rel = outRel;
  if (!/^\.jpe?g$/i.test(ext)) rel = (ext ? outRel.slice(0, outRel.length - ext.length) : outRel) + '.jpg';
  const outAbs = safeJoin(root, rel);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  // 拒绝经目录联接点写入其他位置，按真实路径串行写入。
  const realOutDir = fs.realpathSync(path.dirname(outAbs));
  const expectedDir = path.join(fs.realpathSync(root), path.relative(root, path.dirname(outAbs)));
  if (foldCase(realOutDir) !== foldCase(expectedDir)) throw new Error('缩略图输出目录指向其他位置');
  const lockKey = foldCase(path.join(realOutDir, path.basename(outAbs)));

  const runCli = typeof cliOverride === 'function' ? cliOverride : cli;
  return withOutLock(lockKey, () =>
    shootThumb({ root, pageAbs, pageRel, rel, outAbs, width, height, runCli }),
  );
}

async function shootThumb({ root, pageAbs, pageRel, rel, outAbs, width, height, runCli }) {
  const w = Math.max(320, Math.round(Number(width) || 1280));
  const h = Math.max(240, Math.round(Number(height) || 800));

  // 先建临时目录再 listen：mkdtemp 失败时不会漏掉已开的端口
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viz-shot-'));
  const session = `vizshot${process.pid}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let close = null;
  let srv = null;
  let bytes = 0;
  let darkOutRel = null;
  let darkBytes = 0;
  let tone = 'light';
  let mainError = null;
  let browserTouched = false;

  try {
    srv = await startStaticServer(root, pageAbs);
    close = srv.close;
    const port = srv.port;

    const url = `http://127.0.0.1:${port}/${toPosix(pageRel)
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    browserTouched = true;
    await runCli(['--session', session, 'open', url, '--idle-timeout', '180000'], tmp);
    // 导航必须真的成功（临时服务以 2xx 交付了页面）才继续
    if (srv.getPageStatus() !== 200) {
      throw new Error('页面导航失败：临时服务没有以 2xx 交付该页面');
    }
    await runCli(['--session', session, 'resize', String(w), String(h)], tmp);

    const capture = async (opts) => {
      const code = writeShotCode(tmp, opts);
      await runCli(['--session', session, 'run-code', '--filename', toPosix(code)], tmp);
      if (srv.getPageStatus() !== 200) {
        throw new Error('页面导航失败：候选截图前页面未成功加载');
      }
    };
    const dropCandidate = (file) => {
      try {
        fs.rmSync(file, { force: true });
      } catch (e) {
        console.warn(`[shot] 删除临时截图失败（${file}）：${e.message}`);
      }
    };

    /**
     * 所有压缩/降质尝试都只写同目录的临时文件；
     * 只有「普通文件 + 非空 + 魔数正确 + 大小 ≤ 150KiB」的候选才会被采纳。
     */
    const attempt = async (quality, resizeTo, colorScheme = 'light') => {
      const tmpOut = path.join(
        path.dirname(outAbs),
        `.shot-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`,
      );
      try {
        await capture({ outAbs: tmpOut, quality, colorScheme, resizeTo });
        const size = validateImageFile(tmpOut);
        return { tmpOut, size, quality };
      } catch (e) {
        dropCandidate(tmpOut);
        throw e;
      }
    };

    let chosen = null;
    let lastErr = null;
    for (const q of JPEG_QUALITIES) {
      if (chosen) break;
      try {
        const c = await attempt(q, null);
        chosen = c; // attempt 只在完全合格（含大小上限）时返回
      } catch (e) {
        lastErr = e;
      }
    }
    // 质量压到底还超标：把视口缩小再截
    for (const k of [0.75, 0.6]) {
      if (chosen) break;
      const rw = Math.max(480, Math.round(w * k));
      const rh = Math.max(300, Math.round(h * k));
      try {
        await runCli(['--session', session, 'resize', String(rw), String(rh)], tmp);
        const c = await attempt(60, { w: rw, h: rh });
        chosen = c;
      } catch (e) {
        lastErr = e;
      }
    }

    if (!chosen) {
      throw new Error(
        `缩略图生成失败：所有候选均未通过校验（${lastErr && lastErr.message ? lastErr.message : '未知原因'}）`,
      );
    }
    try {
      await moveIntoPlace(chosen.tmpOut, outAbs);
    } catch (e) {
      dropCandidate(chosen.tmpOut);
      throw e;
    }
    bytes = chosen.size;

    const preview = path.join(tmp, 'tone.png');
    try {
      await capture({ outAbs: preview, colorScheme: 'light' });
      tone = pngTone(preview);
    } catch (e) {
      console.warn(`[shot] 无法判断缩略图亮度（${pageRel}），按浅色处理：${e.message}`);
    } finally {
      dropCandidate(preview);
    }

    const darkRel = rel.replace(/\.jpe?g$/i, '.dark.jpg');
    lastErr = null;
    for (const q of [chosen.quality, ...JPEG_QUALITIES.filter((value) => value < chosen.quality)]) {
      let dark;
      let reference;
      try {
        dark = await attempt(q, null, 'dark');
        // 降质后也要用同档位的浅色JPEG比较，避免把压缩差异误当成配色变化。
        if (q !== chosen.quality) reference = await attempt(q, null);
        if (fs.readFileSync(dark.tmpOut).equals(fs.readFileSync(reference?.tmpOut ?? outAbs))) {
          lastErr = null;
          break;
        }
        await moveIntoPlace(dark.tmpOut, safeJoin(root, darkRel));
        darkOutRel = toPosix(darkRel);
        darkBytes = dark.size;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
      } finally {
        if (dark) dropCandidate(dark.tmpOut);
        if (reference) dropCandidate(reference.tmpOut);
      }
    }
    if (lastErr) console.warn(`[shot] 深色缩略图生成失败（${pageRel}）：${lastErr.message}`);
  } catch (e) {
    mainError = e;
  }

  /* ---------------- 清理：全部结束后才生成最终结果 ---------------- */
  const cleanupErrors = [];
  let browserOk = true;
  if (browserTouched) {
    const first = await closeBrowser(session, tmp, runCli);
    if (!first.ok) {
      cleanupErrors.push(`浏览器会话 ${session} 首次关闭失败：${first.error}`);
      const second = await closeBrowser(session, tmp, runCli);
      if (!second.ok) cleanupErrors.push(`浏览器会话 ${session} 兜底关闭失败：${second.error}`);
      browserOk = second.ok;
    }
  }

  let serverOk = true;
  if (close) {
    try {
      await close();
    } catch (e) {
      serverOk = false;
      cleanupErrors.push(`临时静态服务关闭失败：${e && e.message ? e.message : e}`);
    }
  }

  // 临时目录可能被浏览器进程占着句柄，删不掉就重试几次
  let tmpOk = false;
  let tmpErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      tmpOk = true;
      break;
    } catch (e) {
      tmpErr = e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!tmpOk) {
    cleanupErrors.push(
      `临时目录删除失败：${tmp}（${tmpErr && (tmpErr.code || tmpErr.message) ? tmpErr.code || tmpErr.message : tmpErr}）`,
    );
  }

  const cleanupFailed = !(browserOk && serverOk && tmpOk);
  const cleanupError = cleanupErrors.join('；');

  if (mainError) {
    mainError.cleanupFailed = cleanupFailed;
    mainError.cleanupError = cleanupError;
    throw mainError;
  }

  return { outRel: toPosix(rel), bytes, darkOutRel, darkBytes, tone, cleanupFailed, cleanupError };
}

export default makeThumb;
