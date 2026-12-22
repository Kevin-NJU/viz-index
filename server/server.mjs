// server/server.mjs
// 「调研可视化总入口」后端：静态服务 + 任务队列 API + 打包下载。
// 只监听 127.0.0.1；不弹窗、不开有界面的浏览器、不抢前台焦点。

import http from 'node:http';
import { promises as fsp, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startWorker, readState, enqueueJob, getLastLog } from './worker.mjs';
import { readCatalog, writeCatalogAtomic, withCatalogLock } from './ingest.mjs';
import { zipDir } from './zip.mjs';
import { getPort } from './port.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.VIZ_ROOT
  ? path.resolve(process.env.VIZ_ROOT)
  : path.resolve(__dirname, '..');

const port = getPort();
const MAX_BODY = 1024 * 1024; // 1MB

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

/* ------------------------------------------------------------------ */
/* 响应小工具                                                          */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function notFound(res) {
  sendText(res, 404, '404 未找到');
}

function readBody(req, res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY) {
        over = true;
        // 停止累积；先把 413 发出去（带 Connection: close），客户端才拿得到响应
        if (res && !res.headersSent) {
          const body = Buffer.from(JSON.stringify({ ok: false, error: '请求体过大（超过 1MiB）' }), 'utf8');
          res.writeHead(413, {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(body.length),
            'cache-control': 'no-store',
            connection: 'close',
          });
          res.end(body);
        }
        req.resume(); // 丢弃剩余数据
        reject(Object.assign(new Error('请求体过大'), { status: 413, handled: true }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (e) => {
      if (!over) reject(e);
    });
  });
}

async function readJsonBody(req, res) {
  const raw = await readBody(req, res);
  if (!raw.trim()) return {};
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 });
    }
    return obj;
  } catch (e) {
    if (e.status) throw e;
    throw Object.assign(new Error('JSON 解析失败'), { status: 400 });
  }
}

/**
 * 写接口来源校验（防跨站 CSRF）：
 *  - 必须带非空的 x-viz-client 请求头，否则 403
 *  - 带 origin 时必须等于本机服务地址，否则 403
 *  - content-type 必须是 application/json（允许带 ; charset=utf-8），否则 415
 * 不实现 OPTIONS 预检、不发任何 CORS 头。
 * @returns {boolean} true 表示放行
 */
function checkWriteRequest(req, res) {
  const client = req.headers['x-viz-client'];
  if (!client || !String(client).trim()) {
    sendJson(res, 403, { ok: false, error: '缺少 x-viz-client 请求头，拒绝写请求' });
    return false;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== null && String(origin).trim() !== '') {
    const got = String(origin).trim().toLowerCase().replace(/\/+$/, '');
    const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    if (!allowed.includes(got)) {
      sendJson(res, 403, { ok: false, error: '来源不被允许' });
      return false;
    }
  }
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    sendJson(res, 415, { ok: false, error: 'content-type 必须是 application/json' });
    return false;
  }
  return true;
}

function normalizeRel(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/* ------------------------------------------------------------------ */
/* 静态文件                                                            */
/* ------------------------------------------------------------------ */

/** 平台一致的路径比较：Windows 下统一小写，否则大小写别名会漏掉沙箱 */
const IS_WIN = process.platform === 'win32';
const foldCase = (p) => (IS_WIN ? String(p).toLowerCase() : String(p));

/** 只有这三个顶层目录 + 根目录 index.html 对外提供，其它一律 404 */
const PUBLIC_TOP = new Set(['assets', 'pages', 'thumbs'].map((s) => foldCase(s)));

/** 非法路径段：空、. ..、点开头、含反斜杠/百分号/控制字符 */
function isBadSegment(seg) {
  if (!seg) return true;
  if (seg === '.' || seg === '..') return true;
  if (seg.startsWith('.')) return true;
  if (/[\x00-\x1f\x7f\\%]/.test(seg)) return true;
  return false;
}

/** 用 path.relative 判断 target 是否仍在 root 内；越界返回 null */
function relInside(root, target) {
  const rel = path.relative(foldCase(root), foldCase(target));
  if (!rel || path.isAbsolute(rel)) return null;
  if (rel.split(/[\\/]+/).some((seg) => seg === '..')) return null;
  return rel;
}

async function serveFile(res, abs, stat, method, sandbox) {
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'content-type': type,
    'content-length': String(stat.size),
    'cache-control': 'no-store',
  };
  // 归属 pages/ 的入库页面一律加沙箱：脚本仍可运行，但拿到不透明来源，无法调用管理 API
  if (sandbox) {
    headers['content-security-policy'] = 'sandbox allow-scripts allow-popups allow-top-navigation';
  }
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(abs);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  });
  stream.pipe(res);
}

/* ------------------------------------------------------------------ */
/* 子页面主题与导航                                                    */
/* ------------------------------------------------------------------ */

const NAV_MARK = '<!--viz-nav-->';
const NAV_SIGNS = [NAV_MARK, 'id="viz-nav"'];
const THEME_MARK = '<!--viz-theme-->';
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

/** 只允许站内可服务路径：主页与单层 pages/*.html，文件名不得以点开头（与静态白名单一致） */
const SAFE_PATH_RE = /^\/(?:index\.html|pages\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.html)$/;

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

let catalogCache = { mtimeMs: -1, at: 0, items: [] };

async function loadCatalogItems() {
  const file = path.join(rootDir, 'catalog.json');
  try {
    const st = await fsp.stat(file);
    if (catalogCache.mtimeMs === st.mtimeMs && Date.now() - catalogCache.at < 2000) {
      return catalogCache.items;
    }
    const obj = JSON.parse(await fsp.readFile(file, 'utf8'));
    const items = Array.isArray(obj && obj.items) ? obj.items.filter((i) => i && typeof i === 'object') : [];
    catalogCache = { mtimeMs: st.mtimeMs, at: Date.now(), items };
    return items;
  } catch {
    return [];
  }
}

function catalogPage(it) {
  return typeof it?.page === 'string' ? normalizeRel(it.page).replace(/^\/+/, '') : '';
}

/** 父页面路径：catalog 里的 parent 指向另一个子页面就用它，否则回主页；父链成环时回主页 */
function parentPathFor(items, item) {
  if (!item) return '/index.html';
  const norm = catalogPage(item);
  const byId = new Map();
  for (const it of items) {
    if (it && typeof it.id === 'string') byId.set(it.id, it);
  }
  const seen = new Set([norm]);
  let direct = '';
  let cur = item;
  const maxSteps = items.length + 2; // 环靠 seen 判定；这里只是防御性上限
  for (let depth = 0; depth < maxSteps; depth += 1) {
    const parentId = typeof cur.parent === 'string' ? cur.parent : '';
    if (!parentId) break;
    const p = byId.get(parentId);
    if (!p) break;
    const pp = catalogPage(p);
    if (!pp || seen.has(pp)) return '/index.html'; // 自指或成环：直接回主页
    seen.add(pp);
    if (!direct) direct = pp;
    cur = p;
  }
  if (cur && typeof cur.parent === 'string' && byId.get(cur.parent)) return '/index.html'; // 走到上限仍可能有环：保守回主页
  if (direct && direct !== norm && SAFE_PATH_RE.test(`/${direct}`)) return `/${direct}`;
  return '/index.html';
}

const PAGE_THEME_STYLE = `
<style id="viz-theme-style">
html[data-viz-pending]{visibility:hidden}
html[data-viz-pending][data-theme="dark"]{background-color:#0c0e12}
html[data-viz-pending][data-theme="light"]{background-color:#f6f7f9}
html[data-viz-flip="1"],
html[data-viz-flip="1"] :is(img,video,picture,canvas,iframe,embed,object):not(:is(img,video,picture,canvas,iframe,embed,object) *){
  filter:invert(1) hue-rotate(180deg);
}
#viz-nav{
  position:fixed;left:14px;bottom:14px;z-index:2147483000;
  display:flex;gap:8px;align-items:center;
  font:13px/1 'Segoe UI','Microsoft YaHei UI','PingFang SC',system-ui,sans-serif;
  --viz-nav-bg:rgba(18,22,30,.84);--viz-nav-fg:#eef2f8;--viz-nav-border:rgba(255,255,255,.18);
  --viz-nav-shadow:rgba(0,0,0,.28);--viz-nav-accent:#6c9bff;
}
html[data-theme="light"]:not([data-viz-flip="1"]) #viz-nav,
html[data-theme="dark"][data-viz-flip="1"] #viz-nav{
  --viz-nav-bg:rgba(255,255,255,.86);--viz-nav-fg:#1b1f27;--viz-nav-border:rgba(0,0,0,.12);
  --viz-nav-shadow:rgba(0,0,0,.12);--viz-nav-accent:#2f6feb;
}
#viz-nav > .viz-nav-button{
  display:inline-flex;align-items:center;gap:6px;padding:9px 13px;border-radius:999px;
  font:inherit;white-space:nowrap;cursor:pointer;text-decoration:none;
  background:var(--viz-nav-bg);color:var(--viz-nav-fg);border:1px solid var(--viz-nav-border);
  box-shadow:0 6px 18px var(--viz-nav-shadow);
}
#viz-nav > button:disabled{display:none}
#viz-nav > [aria-pressed="true"]{border-color:var(--viz-nav-accent)}
</style>`;

// 这三个函数序列化为子页面内联脚本，在浏览器里运行。
function initPageTheme(prefersDark, tone) {
  try {
    const root = document.documentElement;
    const savedTheme = /^viztheme=(light|dark)(?:@\d{1,15})?;/.exec(window.name)?.[1];
    root.dataset.theme = savedTheme ?? (window.matchMedia(prefersDark).matches ? 'dark' : 'light');
    if (tone) root.dataset.vizTone = tone;
    const showPage = () => root.removeAttribute('data-viz-pending');
    document.addEventListener('DOMContentLoaded', showPage, { once: true });
    window.setTimeout(showPage, 1500);
    root.dataset.vizPending = '1';
  } catch {
    // 初始化失败时保留页面自身的样式。
  }
}

function installPageTheme(prefersDark) {
  const root = document.documentElement;
  const originalConditions = new Map();
  let override;

  function collectMediaRules(container, dark, light, parents = []) {
    let rules;
    try {
      rules = container.cssRules;
    } catch {
      return; // 沙箱可能无法读取链接样式表。
    }
    for (const rule of rules ?? []) {
      if (rule instanceof CSSMediaRule) {
        if (/prefers-color-scheme\s*:\s*dark\b/i.test(rule.conditionText)) dark.push({ rule, parents });
        if (/prefers-color-scheme\s*:\s*light\b/i.test(rule.conditionText)) light.push(rule);
      }
      if (rule.cssRules) collectMediaRules(rule, dark, light, [...parents, rule]);
    }
  }

  function setCondition(rule, condition) {
    // Chromium也有只读的conditionText，MediaList可写入同一条件。
    if (!Reflect.set(rule, 'conditionText', condition)) rule.media.mediaText = condition;
  }

  function darkCss({ rule, parents }) {
    let css = Array.from(rule.cssRules, (child) => child.cssText).join('\n');
    // 保留外层分组条件，例如@supports及视口宽度限制。
    for (const parent of [...parents].reverse()) {
      const text = parent.cssText;
      css = text.slice(0, text.indexOf('{') + 1) + css + '}';
    }
    return css;
  }

  function backgroundTone(element) {
    if (!element) return null;
    const color = getComputedStyle(element).backgroundColor;
    if (!/^rgba?\(/.test(color)) return null;
    const [r, g, b, alpha = 1] = color.match(/[\d.]+/g).map(Number);
    if (alpha === 0) return null;
    return r * 0.2126 + g * 0.7152 + b * 0.0722 < 128 ? 'dark' : 'light';
  }

  window.__vizApplyTheme = (theme) => {
    try {
      for (const [rule, original] of originalConditions) setCondition(rule, original);
      originalConditions.clear();
      override?.remove();
      override = undefined;
      delete root.dataset.vizFlip;
      root.dataset.theme = theme;

      const dark = [];
      const light = [];
      for (const sheet of document.styleSheets ?? []) {
        if (!sheet.disabled) collectMediaRules(sheet, dark, light);
      }
      if (dark.length || light.length) {
        const systemTheme = window.matchMedia(prefersDark).matches ? 'dark' : 'light';
        if (theme === systemTheme) return;
        for (const rule of theme === 'dark' ? light : dark.map(({ rule }) => rule)) {
          originalConditions.set(rule, rule.conditionText);
          setCondition(rule, 'not all');
        }
        if (theme === 'dark' && dark.length) {
          override = document.createElement('style');
          override.textContent = dark.map(darkCss).join('\n');
          document.head.append(override);
        }
      } else {
        // 读取原来背景前撤掉临时底色。这里同步完成，不会在中间重绘。
        root.removeAttribute('data-viz-pending');
        const tone = root.dataset.vizTone || backgroundTone(document.body) || backgroundTone(root) || 'light';
        if (tone !== theme) root.dataset.vizFlip = '1';
      }
    } catch {
      // 配色调整失败也要让页面可见。
    } finally {
      root.removeAttribute('data-viz-pending');
    }
  };

  if (root.dataset.theme) window.__vizApplyTheme(root.dataset.theme);
}

function initPageNav(base, safePath, prefersDark) {
  try {
    const nav = document.getElementById('viz-nav');
    const up = nav.querySelector('[data-viz-up]');
    const root = document.documentElement;
    const stackText = () => /vizstack=(\[[\s\S]*\])\s*$/.exec(window.name)?.[1];
    // 手动选择带时间戳（viztheme=主题@毫秒），主页只接受比本机记录更新的选择；跟随系统时不写主题段
    const writeName = (theme, stack, stamp) => {
      try {
        window.name = stamp ? 'viztheme=' + theme + '@' + stamp + ';vizstack=' + stack : 'vizstack=' + stack;
      } catch {
        // 受限时仍保留静态导航。
      }
    };

    let stack = [];
    try {
      const saved = JSON.parse(stackText() || '[]');
      if (Array.isArray(saved)) stack = saved;
    } catch {
      // 栈无效时从当前页起步。
    }
    const current = location.pathname;
    if (/(^|[#&])vizup\b/.test(location.hash)) stack = [current];
    else if (stack.at(-1) !== current) stack.push(current);
    stack = stack.slice(-20);
    const currentStack = JSON.stringify(stack);
    const savedTheme = /^viztheme=(light|dark)(?:@(\d{1,15}))?;/.exec(window.name);
    const theme = savedTheme?.[1] || root.dataset.theme || (window.matchMedia(prefersDark).matches ? 'dark' : 'light');
    writeName(theme, currentStack, savedTheme ? savedTheme[2] || String(Date.now()) : '');

    const previous = stack.at(-2);
    if (typeof previous === 'string' && previous !== current && safePath.test(previous)) {
      up.href = base + previous + '#vizup';
    }

    const buttons = nav.querySelectorAll('[data-viz-theme]');
    const updateButtons = (theme) => {
      for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.vizTheme === theme));
    };
    updateButtons(theme);
    document.addEventListener('DOMContentLoaded', () => {
      if (typeof window.__vizApplyTheme !== 'function') return;
      for (const button of buttons) {
        button.addEventListener('click', () => {
          const next = button.dataset.vizTheme;
          writeName(next, stackText() || currentStack, String(Date.now()));
          window.__vizApplyTheme(next);
          updateButtons(next);
        });
        button.disabled = false;
      }
    }, { once: true });
  } catch {
    // 静态链接仍可用。
  }
}

function buildNavSnippet(upPath) {
  const base = `http://127.0.0.1:${port}`;
  const upHref = escAttr(`${base}${SAFE_PATH_RE.test(upPath) ? upPath : '/index.html'}#vizup`);
  const homeHref = escAttr(`${base}/index.html`);
  return `${NAV_MARK}<div id="viz-nav">
  <a class="viz-nav-button" data-viz-up="1" href="${upHref}">← 上一级</a>
  <a class="viz-nav-button" data-viz-home="1" href="${homeHref}">⌂ 主页</a>
  <button class="viz-nav-button" data-viz-theme="light" type="button" aria-pressed="false" disabled>明亮</button>
  <button class="viz-nav-button" data-viz-theme="dark" type="button" aria-pressed="false" disabled>暗夜</button>
</div>
<script>(${initPageNav})(${JSON.stringify(base)}, ${SAFE_PATH_RE}, ${JSON.stringify(SYSTEM_DARK_QUERY)});</script>`;
}

/** 标签结束位置（引号感知：属性值里的 > 不会截断） */
function tagEnd(html, from) {
  let q = null;
  for (let j = from; j < html.length; j++) {
    const c = html[j];
    if (q) {
      if (c === q) q = null;
    } else if (c === '"' || c === "'") {
      q = c;
    } else if (c === '>') {
      return j + 1;
    }
  }
  return html.length;
}

/** 读取标签名（局部转小写，保留闭标签的前导斜杠：</head> → '/head'） */
function tagNameAt(html, lt) {
  const start = lt + 1;
  let j = start;
  if (html[j] === '/') j += 1;
  while (j < html.length && /[A-Za-z0-9!:-]/.test(html[j])) j += 1;
  return html.slice(start, j).toLowerCase();
}

/** 从 from 起找闭合标签（要求后面紧跟空白、> 或 /，避免把 </script-x> 当成闭合） */
function findCloseTag(html, from, name) {
  const m = new RegExp(`</${name}(?=[\\s>/])`, 'i').exec(html.slice(from));
  return m ? from + m.index : -1;
}

/** 从 from 起找与当前开标签配对的闭标签：按同一套词法规则扫描（跳过注释、引号属性、整块容器） */
function findMatchingClose(html, from, name) {
  let depth = 1;
  let i = from;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return -1;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (!/^[A-Za-z/!]/.test(html[lt + 1] || '')) {
      i = lt + 1;
      continue;
    }
    const tn = tagNameAt(html, lt);
    const next = Math.max(tagEnd(html, lt + 1), lt + 1);
    if (tn === name) {
      depth += 1;
      i = next;
      continue;
    }
    if (tn === `/${name}`) {
      depth -= 1;
      if (depth === 0) return lt;
      i = next;
      continue;
    }
    if (RAW_TEXT_TAGS.has(tn)) {
      const close = findCloseTag(html, next, tn);
      if (close < 0) return -1;
      i = Math.max(tagEnd(html, close + 2), next);
      continue;
    }
    i = next;
  }
  return -1;
}

/** 这些容器的内容不当作可注入的位置：整块跳到闭合标签 */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'title', 'template', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);
/** 其中 template 可以同类嵌套，需要按深度配对 */
const NESTABLE_TAGS = new Set(['template']);

/**
 * 扫描 HTML，只认「真实」标签：
 *  - 注释整段跳过；
 *  - script/style 连内容一起跳过；
 *  - 每个标签按引号感知找到结束位置，绝不在属性值里继续找 <body>；
 *  - 游标单调前进，不会死循环。
 */
function scanHtml(html) {
  const found = {
    doctypeEnd: -1, htmlOpenEnd: -1, headOpenEnd: -1, headClose: -1, headEnd: -1,
    bodyStart: -1, bodyEnd: -1, bodyClose: -1,
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (!/^[A-Za-z/!]/.test(html[lt + 1] || '')) {
      i = lt + 1; // 文本里的 < ，不是标签
      continue;
    }
    const name = tagNameAt(html, lt);
    const next = Math.max(tagEnd(html, lt + 1), lt + 1);
    if (RAW_TEXT_TAGS.has(name)) {
      let endPos;
      if (NESTABLE_TAGS.has(name)) {
        // 同类标签可嵌套：按词法规则配对，避免模板里注释/属性/脚本中的假标签干扰
        const matched = findMatchingClose(html, next, name);
        endPos = matched < 0 ? -1 : matched;
      } else {
        endPos = findCloseTag(html, next, name);
      }
      if (endPos < 0) break;
      i = Math.max(tagEnd(html, endPos + 2), next);
      continue;
    }
    if (name === '!doctype') {
      if (found.doctypeEnd < 0) found.doctypeEnd = next;
    } else if (name === 'html') {
      if (found.htmlOpenEnd < 0) found.htmlOpenEnd = next;
    } else if (name === 'head') {
      if (found.headOpenEnd < 0) found.headOpenEnd = next;
    } else if (name === 'body') {
      if (found.bodyEnd < 0) found.bodyEnd = next;
      if (found.bodyStart < 0) found.bodyStart = lt;
    } else if (name === '/body') {
      if (found.bodyClose < 0) found.bodyClose = lt;
    } else if (name === '/head') {
      if (found.headEnd < 0) found.headEnd = next;
      if (found.headClose < 0) found.headClose = lt;
    }
    i = next;
  }
  return found;
}

/** 导航优先放在<body>后，缺省时放在</head>或文档开头的合法位置之后。 */
function navInsertion(p, snippet) {
  const at = p.bodyEnd >= 0 ? p.bodyEnd : p.headEnd >= 0 ? p.headEnd : Math.max(p.htmlOpenEnd, p.doctypeEnd, 0);
  return { at, snippet };
}

function themeInsertions(html, p, tone) {
  const head = p.headOpenEnd >= 0 ? p.headOpenEnd : Math.max(p.htmlOpenEnd, p.doctypeEnd, 0);
  const tail = p.bodyClose >= 0 ? p.bodyClose : html.length;
  const query = JSON.stringify(SYSTEM_DARK_QUERY);
  return [
    { at: head, snippet: `${THEME_MARK}<script>(${initPageTheme})(${query}, ${JSON.stringify(tone)});</script>${PAGE_THEME_STYLE}` },
    { at: tail, snippet: `<script>(${installPageTheme})(${query});</script>` },
  ];
}

/** 子页面自身没有 favicon：输出时补链接，应用窗口标题栏不回落默认图标。
 *  位置优先 </head> 前；无 head 就放 <body> 前（解析器会归进 head）；再没有就 doctype 后，绝不插到 doctype 前触发怪异模式 */
const FAV_MARK = '<!--viz-fav-->';
function faviconInsertion(p) {
  const base = `http://127.0.0.1:${port}`;
  const link =
    FAV_MARK +
    `<link id="viz-fav" rel="icon" href="${base}/assets/favicon.svg?v=2" type="image/svg+xml">` +
    `<link rel="alternate icon" href="${base}/assets/favicon-32.png?v=2" type="image/png">`;
  const at = p.headClose >= 0 ? p.headClose : p.bodyStart >= 0 ? p.bodyStart : Math.max(p.htmlOpenEnd, p.doctypeEnd, 0);
  return { at, snippet: link };
}

/** 给pages/下的HTML补主题、导航条及favicon，已存在的片段跳过。 */
async function servePageWithNav(res, abs, stat, method, sandbox, relFromRoot) {
  let html;
  try {
    html = (await fsp.readFile(abs)).toString('utf8');
  } catch (e) {
    sendText(res, 500, `读取页面失败：${e && e.code ? e.code : e}`);
    return;
  }
  const addNav = !NAV_SIGNS.every((s) => html.includes(s));
  const addTheme = !(html.includes(THEME_MARK) && html.includes('id="viz-theme-style"'));
  const positions = scanHtml(html);
  const insertions = [];
  let nav;
  if (addNav || addTheme) {
    const items = await loadCatalogItems();
    const item = items.find((it) => foldCase(catalogPage(it)) === foldCase(normalizeRel(relFromRoot)));
    if (addTheme) {
      const tone = item?.thumbTone === 'dark' && !item.thumbDark ? 'dark' : null;
      insertions.push(...themeInsertions(html, positions, tone));
    }
    if (addNav) nav = navInsertion(positions, buildNavSnippet(parentPathFor(items, item)));
  }
  if (!(html.includes(FAV_MARK) && html.includes('id="viz-fav"'))) {
    insertions.push(faviconInsertion(positions));
  }
  if (nav) insertions.push(nav);
  // 同一位置按加入顺序输出，确保省略head时主题脚本也先运行。
  let offset = 0;
  const parts = [];
  for (const { at, snippet } of insertions.sort((a, b) => a.at - b.at)) {
    parts.push(html.slice(offset, at), snippet);
    offset = at;
  }
  parts.push(html.slice(offset));
  const body = Buffer.from(parts.join(''), 'utf8');
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  };
  if (sandbox) {
    headers['content-security-policy'] = 'sandbox allow-scripts allow-popups allow-top-navigation';
  }
  res.writeHead(200, headers);
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, '路径编码非法');
    return;
  }
  if (decoded.includes('\0')) {
    notFound(res);
    return;
  }

  let rel = decoded.replace(/^\/+/, '');
  if (!rel) rel = 'index.html';

  // ① 词法白名单：只放行 index.html 与 assets/ pages/ thumbs/ 下的文件
  const segs = rel.split('/');
  if (segs.some(isBadSegment)) {
    notFound(res);
    return;
  }
  const lexTop = foldCase(segs[0]);
  if (segs.length === 1) {
    if (lexTop !== 'index.html') {
      notFound(res);
      return;
    }
  } else if (!PUBLIC_TOP.has(lexTop)) {
    notFound(res);
    return;
  }

  // ② 真实路径校验：越出根目录、指向别的顶层目录一律 404
  let realRoot;
  let realAbs;
  let stat;
  try {
    realRoot = await fsp.realpath(rootDir);
  } catch {
    notFound(res);
    return;
  }
  try {
    realAbs = await fsp.realpath(path.resolve(rootDir, rel));
  } catch {
    notFound(res);
    return;
  }
  try {
    stat = await fsp.stat(realAbs);
  } catch {
    notFound(res);
    return;
  }
  if (!stat.isFile()) {
    notFound(res);
    return;
  }

  const inside = relInside(realRoot, realAbs);
  if (!inside) {
    notFound(res);
    return;
  }
  // 真实路径逐段复用拒绝规则：真实目标里任何以 . 开头的段（点目录/点文件）一律 404
  const realSegs = inside.split(/[\\/]+/);
  if (realSegs.some(isBadSegment)) {
    notFound(res);
    return;
  }
  const realTop = foldCase(realSegs[0]);
  if (realSegs.length === 1) {
    if (realTop !== 'index.html') {
      notFound(res);
      return;
    }
  } else if (!PUBLIC_TOP.has(realTop)) {
    notFound(res);
    return;
  }
  // 禁止跨公开顶层目录的别名：pages/x.html 经联接点指到 thumbs/ 之类一律 404
  if (realTop !== lexTop) {
    notFound(res);
    return;
  }

  // ③ pages/ 下的活动内容始终带沙箱 CSP（请求路径与真实路径任一落在 pages 都算）
  // 是否注入导航按「请求路径」的扩展名判断，别名指向 HTML 时不会误注入
  const isPageHtml = (realTop === 'pages' || lexTop === 'pages') && /\.html$/i.test(String(rel || ''));
  if (isPageHtml) {
    await servePageWithNav(res, realAbs, stat, req.method, true, String(rel || '').replace(/\\/g, '/'));
    return;
  }
  await serveFile(res, realAbs, stat, req.method, realTop === 'pages' || lexTop === 'pages');
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

async function handleHealth(res) {
  const st = await readState(rootDir);
  const jobs = st.jobs || [];
  sendJson(res, 200, {
    ok: true,
    service: 'viz-index',
    port,
    jobs: jobs.length,
    running: jobs.filter((j) => j && j.status === 'running').length,
    queued: jobs.filter((j) => j && j.status === 'queued').length,
    done: jobs.filter((j) => j && j.status === 'done').length,
    failed: jobs.filter((j) => j && j.status === 'failed').length,
  });
}

async function handleCatalog(res) {
  try {
    const txt = await fsp.readFile(path.join(rootDir, 'catalog.json'), 'utf8');
    const body = Buffer.from(txt, 'utf8');
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    sendJson(res, 500, { ok: false, error: 'catalog.json 不存在或无法读取' });
  }
}

async function handleJobs(res) {
  const st = await readState(rootDir);
  const jobs = (st.jobs || []).map((j) => {
    if (!j) return j;
    if (j.status === 'running' || j.status === 'queued') {
      return { ...j, lastLog: getLastLog(j.id) };
    }
    return j;
  });
  sendJson(res, 200, { jobs });
}

async function handlePostJob(req, res) {
  const body = await readJsonBody(req, res);
  // 状态变更：顺带补做上次失败的入口页重建
  if (indexRetryPending) await tryWriteIndex();
  // topic 必须是字符串：对象/数组被 String() 转成 "[object Object]" 之类会绕过长度校验
  if (typeof body.topic !== 'string') {
    sendJson(res, 400, { ok: false, error: '调研主题必须是字符串' });
    return;
  }
  const topic = body.topic.trim();
  if (topic.includes('\0')) {
    sendJson(res, 400, { ok: false, error: '调研主题不能包含空字符' });
    return;
  }
  if (topic.length < 2) {
    sendJson(res, 400, { ok: false, error: '调研主题至少需要 2 个字符' });
    return;
  }
  if (topic.length > 200) {
    sendJson(res, 400, { ok: false, error: '调研主题过长（最多 200 个字符）' });
    return;
  }
  const job = await enqueueJob(rootDir, topic);
  sendJson(res, 200, { ok: true, job });
}

async function loadMakeThumb() {
  try {
    const m = await import('./shot.mjs');
    return typeof m.makeThumb === 'function' ? m.makeThumb : null;
  } catch {
    return null;
  }
}

/**
 * 重建入口页；失败时写统一的待重建标记 `.rebuild-pending`（保留最近一次有效的 index.html），
 * 由定时 tick 与下一次状态变更补做。
 */
let indexRetryPending = false;

/** 动态取 build-index 模块（缺失只警告） */
async function loadBuildIndex() {
  try {
    return await import('./build-index.mjs');
  } catch (e) {
    console.warn(`[server] 未找到 server/build-index.mjs：${e && (e.code || e.message) ? e.code || e.message : e}`);
    return null;
  }
}

/** 待重建标记文件的绝对路径（取模块里的常量，模块缺失时退回默认名） */
async function pendingMarkerPath() {
  const m = await loadBuildIndex();
  const name =
    m && typeof m.REBUILD_PENDING_FILE === 'string' && m.REBUILD_PENDING_FILE ? m.REBUILD_PENDING_FILE : '.rebuild-pending';
  return path.join(rootDir, name);
}

/** 写统一待重建标记（模块缺失或写失败只打警告） */
async function markPendingSafe() {
  try {
    const m = await loadBuildIndex();
    if (!m || typeof m.markRebuildPending !== 'function') {
      console.warn('[server] build-index.mjs 未导出 markRebuildPending，跳过待重建标记');
      return;
    }
    await m.markRebuildPending(rootDir);
  } catch (e) {
    console.warn(`[server] 写待重建标记失败：${e && e.message ? e.message : e}`);
  }
}

async function tryWriteIndex() {
  try {
    const m = await import('./build-index.mjs');
    if (typeof m.writeIndex !== 'function') throw new Error('build-index.mjs 未导出 writeIndex');
    await m.writeIndex(rootDir);
    if (indexRetryPending) console.log('[server] 入口页待重试重建已补做成功');
    indexRetryPending = false;
    return true;
  } catch (e) {
    indexRetryPending = true;
    console.warn(
      `[server] 重建入口页失败（已标记待重试，保留旧入口）：${e && (e.code || e.message) ? e.code || e.message : e}`,
    );
    await markPendingSafe();
    return false;
  }
}

/**
 * 定时 tick：发现 `.rebuild-pending` 标记文件就重试一次重建；
 * 成功后删除标记，失败保留标记等下一轮（单次在途，不叠加）。
 */
const INDEX_RETRY_MS = 10000;
let indexTickBusy = false;

async function retryPendingIndex() {
  if (indexTickBusy) return;
  const marker = await pendingMarkerPath();
  try {
    await fsp.access(marker);
  } catch {
    return; // 没有标记：不做无意义重建
  }
  indexTickBusy = true;
  try {
    let before = null;
    try {
      before = await fsp.readFile(marker, 'utf8');
    } catch {
      before = null;
    }
    const ok = await tryWriteIndex();
    if (ok && before !== null) {
      // 原子认领标记：rename 到唯一路径后核对内容，只有内容仍是重建前那一份才消费；
      // 重建期间被更新的标记必须放回原位，绝不误删新待办
      const claim = `${marker}.done-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let claimed = false;
      try {
        await fsp.rename(marker, claim);
        claimed = true;
      } catch {
        claimed = false; // 标记已被别人消费或刚被重写：不动它
      }
      if (claimed) {
        let content = null;
        try {
          content = await fsp.readFile(claim, 'utf8');
        } catch {
          content = null;
        }
        if (content === before) {
          try {
            await fsp.unlink(claim);
          } catch (e) {
            console.warn(`[server] 删除已消费的待重建标记失败：${claim}（${e && (e.code || e.message) ? e.code || e.message : e}）`);
          }
        } else {
          console.log('[server] 待重建标记在重建期间被更新，已放回，等下一轮重建');
          try {
            await fsp.rename(claim, marker);
          } catch {
            try {
              await fsp.writeFile(marker, content === null ? before : content, 'utf8');
            } catch {
              /* ignore：保留 claim 由人工处理 */
            }
            try {
              await fsp.unlink(claim);
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  } finally {
    indexTickBusy = false;
  }
}

setInterval(() => {
  retryPendingIndex().catch(() => {});
}, INDEX_RETRY_MS).unref?.();

async function removeOldDarkThumb(darkRel) {
  const dir = path.join(rootDir, 'thumbs');
  const name = path.posix.basename(darkRel);
  try {
    const expectedDir = path.join(await fsp.realpath(rootDir), 'thumbs');
    if (foldCase(await fsp.realpath(dir)) !== foldCase(expectedDir)) {
      throw new Error('thumbs目录指向其他位置');
    }
    // Windows文件查找不区分大小写，先核对实际文件名。
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const file = entries.find((entry) => entry.name === name);
    if (!file) return;
    if (!file.isFile()) throw new Error('旧深色缩略图不是普通文件');
    await fsp.unlink(path.join(dir, name));
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[server] 删除旧深色缩略图失败（${name}）：${e.message}`);
  }
}

async function thumbMissing(rel) {
  const st = await fsp.stat(path.join(rootDir, rel)).catch(() => null);
  return !st?.isFile() || st.size === 0;
}

// 截图、写目录与删旧图一起排队，避免两个刷新请求交错处理同一份封面。
let thumbsRefreshQueue = Promise.resolve();
async function handleThumbsRefresh(req, res) {
  const body = await readJsonBody(req, res);
  const run = thumbsRefreshQueue.then(() => refreshThumbs(body, res));
  thumbsRefreshQueue = run.catch(() => {});
  return run;
}

async function refreshThumbs(body, res) {
  // 状态变更：顺带补做上次失败的入口页重建
  if (indexRetryPending) await tryWriteIndex();

  const catalog = await readCatalog(rootDir);
  const items = catalog.items || [];
  let targets;
  if (body.all === true) {
    targets = items.filter((it) => it && it.page);
  } else {
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!id) {
      sendJson(res, 400, { ok: false, error: '需要提供 id，或 {"all":true}' });
      return;
    }
    const found = items.find((it) => it && it.id === id);
    if (!found) {
      sendJson(res, 404, { ok: false, error: `目录中没有这个条目：${id}` });
      return;
    }
    targets = [found];
  }

  const makeThumb = await loadMakeThumb();
  if (!makeThumb) {
    sendJson(res, 500, { ok: false, error: '缩略图模块 server/shot.mjs 不可用' });
    return;
  }

  const results = [];
  const failed = [];
  for (const item of targets) {
    if (typeof item.id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(item.id) || isBadSegment(item.id)) {
      failed.push({ id: item.id, error: '条目ID不能用作缩略图文件名' });
      continue;
    }
    const pageRel = normalizeRel(item.page);
    const stem = `thumbs/${item.id}`;
    const darkRel = `${stem}.dark.jpg`;
    const storedThumb = normalizeRel(item.thumb);
    const outRel = storedThumb.replace(/\.jpe?g$/i, '.jpg') === `${stem}.jpg` ? storedThumb : `${stem}.jpg`;
    const lightMissingBefore = await thumbMissing(outRel);
    const darkMissingBefore = item.thumbDark === darkRel && await thumbMissing(darkRel);
    try {
      const r = await makeThumb({ rootDir, pageRel, outRel });
      const newRel = r && typeof r.outRel === 'string' && r.outRel ? normalizeRel(r.outRel) : outRel;
      // 清理结果必须让调用方看得见：失败或出现过异常都要打日志
      if (r && (r.cleanupFailed || r.cleanupError)) {
        console.warn(
          `[server] 缩略图会话清理有问题（${item.id}）：cleanupFailed=${!!r.cleanupFailed} ${r.cleanupError || ''}`,
        );
      }
      const dark = normalizeRel(r?.darkOutRel) === darkRel ? darkRel : null;
      const tone = r?.tone === 'dark' ? 'dark' : 'light';
      const missingBefore = lightMissingBefore || (dark !== null && darkMissingBefore);
      results.push({ id: item.id, thumb: newRel, dark, tone, darkRel, missingBefore });
    } catch (e) {
      console.warn(`[server] 重截缩略图失败（${item.id}）：${e.message}`);
      if (e && (e.cleanupFailed || e.cleanupError)) {
        console.warn(`[server] 该次截图清理异常（${item.id}）：cleanupFailed=${!!e.cleanupFailed} ${e.cleanupError || ''}`);
      }
      failed.push({ id: item.id, error: e && e.message ? e.message : String(e) });
    }
  }

  if (!results.length && failed.length) {
    sendJson(res, 500, { ok: false, error: `缩略图重截失败：${failed[0].error}`, failed });
    return;
  }

  const updated = [];
  const staleDark = [];
  let changed = false;
  await withCatalogLock(async () => {
    const cat = await readCatalog(rootDir);
    for (const r of results) {
      const it = (cat.items || []).find((x) => x && x.id === r.id);
      if (!it) continue;
      if (it.thumb !== r.thumb) {
        it.thumb = r.thumb;
        changed = true;
      }
      if (r.dark) {
        if (it.thumbDark !== r.dark) {
          it.thumbDark = r.dark;
          changed = true;
        }
        if (Object.hasOwn(it, 'thumbTone')) {
          delete it.thumbTone;
          changed = true;
        }
      } else {
        if (Object.hasOwn(it, 'thumbDark')) {
          delete it.thumbDark;
          changed = true;
        }
        if (it.thumbTone !== r.tone) {
          it.thumbTone = r.tone;
          changed = true;
        }
        staleDark.push(r.darkRel);
      }
      updated.push(r.id);
    }
    if (changed) {
      cat.generatedAt = new Date().toISOString();
      await writeCatalogAtomic(rootDir, cat);
    }
  });
  // 目录成功落盘后再删除旧图，避免写入失败时留下指向已删除文件的条目。
  for (const darkRel of staleDark) await removeOldDarkThumb(darkRel);

  // 路径没变也要重建，才能替换入口页里已有的占位或反色图。
  const needRebuild = results.some((r) => r.missingBefore);
  if (changed || needRebuild) await tryWriteIndex();
  // thumbs：给前端换图/补占位块用的真实缩略图路径
  sendJson(res, 200, {
    ok: true,
    updated,
    thumbs: results.map(({ id, thumb, dark, tone }) => ({ id, thumb, dark, tone })),
    failed,
  });
}

/** 进程内打包互斥：同一时刻只允许一个 /api/zip，避免两个大包同时占内存 */
let zipBusy = false;

async function handleZip(req, res) {
  // HEAD 只回头部，不做全量打包
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': '0',
      'content-disposition': 'attachment; filename="viz-index.zip"',
      'cache-control': 'no-store',
    });
    res.end();
    return;
  }

  if (zipBusy) {
    sendJson(res, 503, {
      ok: false,
      error: '已有打包任务正在进行（同一时刻只允许一个打包请求），请稍后重试',
    });
    return;
  }
  zipBusy = true;
  let released = false;
  let buildDone = false;
  let resDone = false;
  // 解锁必须同时满足「构建已完成」与「响应已结束（finish 或 close）」。
  // 客户端在打包期间提前断开时，锁仍要持有到构建结束，避免叠加多个并发打包。
  const maybeRelease = () => {
    if (released || !buildDone || !resDone) return;
    released = true;
    zipBusy = false;
  };
  res.on('finish', () => {
    resDone = true;
    maybeRelease();
  });
  res.on('close', () => {
    resDone = true;
    maybeRelease();
  });
  if (res.destroyed) {
    resDone = true;
    maybeRelease();
  }
  try {
    const buf = await zipDir(rootDir);
    buildDone = true;
    if (res.destroyed || res.writableEnded) {
      // 客户端已经断开：不再写响应，锁等 close 事件确认后释放
      maybeRelease();
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': String(buf.length),
      'content-disposition': 'attachment; filename="viz-index.zip"',
      'cache-control': 'no-store',
    });
    res.end(buf);
  } catch (e) {
    buildDone = true;
    if (res.destroyed || res.writableEnded) {
      // 响应已经没了：不再重复写，锁等 close 事件确认后释放
      maybeRelease();
      console.warn(`[server] 打包失败（客户端已断开）：${e && e.message ? e.message : e}`);
      return;
    }
    // 交给外层统一回 500；锁等这次响应真正结束后才释放
    throw e;
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

async function handler(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://127.0.0.1:${port}`);
  } catch {
    sendText(res, 400, '非法请求');
    return;
  }
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    if (pathname === '/favicon.ico' || pathname === '/favicon') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      try {
        // 与静态白名单同一套真实路径校验：符号链接/联接点指到白名单外一律不返回
        const realRoot = await fsp.realpath(rootDir);
        const realAbs = await fsp.realpath(path.join(rootDir, 'assets', 'icon.ico'));
        const inside = relInside(realRoot, realAbs);
        const segs = inside ? inside.split(/[\\/]+/) : [];
        const st = await fsp.stat(realAbs);
        if (!inside || segs.some(isBadSegment) || foldCase(segs[0]) !== 'assets' || !st.isFile()) {
          throw new Error('图标路径越界');
        }
        const ico = await fsp.readFile(realAbs);
        res.writeHead(200, {
          'content-type': 'image/x-icon',
          'content-length': String(ico.length),
          'cache-control': 'no-store',
        });
        res.end(method === 'HEAD' ? undefined : ico);
      } catch {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
      }
      return;
    }

    // 探针脚本：供双击打开（file://）的入口页用 <script> 标签探测本机服务是否在跑。
    // 原样回显调用方给的 token，页面只认自己发的 token，别人的 200 脚本骗不了它；不涉及任何业务数据
    if (pathname === '/api/ping.js') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      let token = '';
      try {
        token = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('t') || '');
      } catch {
        token = '';
      }
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(token)) token = '';
      const pingBody = Buffer.from(`window.__vizPing&&window.__vizPing(${JSON.stringify(token)});`, 'utf8');
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': String(pingBody.length),
        'cache-control': 'no-store',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      res.end(pingBody);
      return;
    }

    if (pathname === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      return await handleHealth(res);
    }
    if (pathname === '/api/catalog') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      return await handleCatalog(res);
    }
    if (pathname === '/api/jobs') {
      if (method === 'GET' || method === 'HEAD') return await handleJobs(res);
      if (method === 'POST') {
        if (!checkWriteRequest(req, res)) return;
        return await handlePostJob(req, res);
      }
      return sendJson(res, 405, { ok: false, error: '方法不允许' });
    }
    if (pathname === '/api/thumbs/refresh') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      if (!checkWriteRequest(req, res)) return;
      return await handleThumbsRefresh(req, res);
    }
    if (pathname === '/api/zip') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '方法不允许' });
      return await handleZip(req, res);
    }
    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: '接口不存在' });
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return sendText(res, 405, '方法不允许');
    }
    return await serveStatic(req, res, pathname);
  } catch (e) {
    if (e && e.handled) return; // 响应已经发出（例如 413），不要再写一次
    const status = e && e.status ? e.status : 500;
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      return;
    }
    sendJson(res, status, { ok: false, error: e && e.message ? e.message : '服务器内部错误' });
  }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

let worker = null;

const server = http.createServer((req, res) => {
  handler(req, res).catch(() => {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器内部错误' });
    else {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  });
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`端口 ${port} 已被占用，请用环境变量 VIZ_PORT 换一个端口后重试。`);
    process.exit(1);
  }
  console.error(`服务启动失败：${e && e.message ? e.message : e}`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`serving ${rootDir} on http://127.0.0.1:${port}`);
  worker = startWorker({
    rootDir,
    getBaseUrl: () => `http://127.0.0.1:${port}`,
  });
});

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    server.close();
  } catch {
    /* ignore */
  }
  const done = () => process.exit(0);
  // 给在写状态的收尾留一点时间：worker 停领任务，并尽量把待补写的终态写回（有界等待）
  let pending = null;
  try {
    pending = worker ? worker.stop() : null;
  } catch {
    pending = null;
  }
  const guard = setTimeout(done, 3000);
  if (guard.unref) guard.unref();
  if (pending && typeof pending.then === 'function') {
    pending.then(done, done);
  } else {
    setTimeout(done, 600).unref();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => {
  console.error(`[server] 未处理的 Promise 异常：${e && e.message ? e.message : e}`);
});
process.on('uncaughtException', (e) => {
  console.error(`[server] 未捕获异常（服务继续运行）：${e && e.stack ? e.stack : e}`);
});
