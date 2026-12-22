#!/usr/bin/env node
// 生成「调研可视化总入口」静态页（index.html）。
// 用法：node server/build-index.mjs [--root <dir>]   （默认 root = 本脚本所在目录的上一级）
// 只用 Node 内置模块；读 rootDir/catalog.json 与 rootDir/jobs/state.json，原子写入 rootDir/index.html。
import { readFile, writeFile, rename, unlink, open, stat } from 'node:fs/promises';
import { statSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPort } from './port.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');

const GROUPS = [
  { key: 'web', name: '全网调研可视化' },
  { key: 'local', name: '本机扫描' },
];
const STATUS = { queued: '排队中', running: '进行中', done: '已完成', failed: '失败' };
const NEW_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Windows 下目标被占用时 rename 会持续 EPERM，这里做有界重试 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);
const RENAME_RETRY_DELAYS = [40, 80, 160, 320, 640];

/* ---------- 基础工具 ---------- */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'
  );
}

/** 内联脚本里的数据：序列化后再把 < > & 转成 \u 形式，杜绝 </script> 提前闭合 */
function safeJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/**
 * 链接白名单：只接受 pages/ thumbs/ assets/ 下的单层文件名。
 * 拒绝协议、主机、根路径、.. 、%、反斜杠、控制字符与子目录层级。
 */
const SAFE_HREF_RE = /^(?:pages|thumbs|assets)\/([A-Za-z0-9._-]+)$/;
function isSafeRel(v) {
  const s = String(v == null ? '' : v);
  const m = SAFE_HREF_RE.exec(s);
  if (!m) return false;
  const name = m[1];
  if (name.startsWith('.')) return false; // 点开头文件（含 . 与 ..）一律拒绝
  return true;
}

/**
 * 跨进程锁：根目录下独占创建的锁文件，内容 = pid + 随机 token + 时间戳。
 *  - 陈旧判定：超过 10 分钟 **且** 持有者进程已不存在才允许抢占；持有者还活着就继续等（有界 10 秒后抛错，绝不强抢）。
 *  - 释放：必须重新读锁文件，核对 pid + token 仍是自己那一份才删除，绝不删掉别人的锁。
 */
const LOCK_FILE = '.index-build.lock';
const LOCK_RETRY_MS = 100;
const LOCK_MAX_WAIT_MS = 10000;
const LOCK_STALE_MS = 10 * 60 * 1000;

/** 统一待重建标记：任何写入点重建入口页失败都写它，由定时器统一补做 */
const REBUILD_PENDING_FILE = '.rebuild-pending';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomToken() {
  return randomBytes(16).toString('hex');
}

/**
 * 进程是否还活着：process.kill(pid, 0) 成功或 EPERM 都算活着，只有 ESRCH 才算已死。
 * pid 未知（锁文件写坏/正在写）一律按活着处理——绝不因为读不到 pid 就盲目抢占。
 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !(e && e.code === 'ESRCH');
  }
}

/** 读锁文件；返回 null 表示锁已经不在了（被别人删掉/释放） */
async function readLockInfo(lockPath) {
  let raw;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  let info = null;
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === 'object' && !Array.isArray(o)) info = o;
  } catch {
    info = null;
  }
  let at = info ? Number(info.at) || 0 : 0;
  if (!at) {
    try {
      at = (await stat(lockPath)).mtimeMs;
    } catch {
      at = 0;
    }
  }
  return { raw, info, at };
}

/** 锁文件里那一份是不是自己的（pid + token 都必须匹配） */
function isMyLock(info, lock) {
  return (
    !!info &&
    Number(info.pid) === lock.pid &&
    typeof info.token === 'string' &&
    info.token === lock.token
  );
}

async function acquireIndexLock(root) {
  const lockPath = path.join(root, LOCK_FILE);
  const mine = { pid: process.pid, token: randomToken(), at: Date.now() };
  const payload = JSON.stringify(mine);
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.writeFile(payload, 'utf8');
      } catch (writeErr) {
        try {
          await fh.close();
        } catch {
          /* ignore */
        }
        try {
          await unlink(lockPath);
        } catch {
          /* ignore：写不进去就把自己刚建的空锁删掉，避免留下无法识别持有者的锁 */
        }
        throw writeErr;
      } finally {
        try {
          await fh.close();
        } catch {
          /* ignore */
        }
      }
      return { lockPath, pid: mine.pid, token: mine.token };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;

      let held = null;
      try {
        held = await readLockInfo(lockPath);
      } catch {
        held = null;
      }
      if (held === null) {
        // 锁刚被别人删掉（或暂时读不到）：稍等一下再重试，别空转
        if (Date.now() >= deadline) {
          throw new Error(`等待入口页重建锁超时（${LOCK_MAX_WAIT_MS}ms）：${lockPath}`);
        }
        await sleep(LOCK_RETRY_MS);
        continue;
      }

      const holderPid = held.info ? Number(held.info.pid) : NaN;
      const age = Date.now() - (held.at || 0);
      // 只有「超时 + 持有者已死」才允许抢占；删之前再核对一次内容仍是同一份，避免删掉别人刚换上的新锁
      if (age > LOCK_STALE_MS && !processAlive(holderPid)) {
        // 抢占临界区：只有一个等待者能创建 steal 标记，进入后必须重新判定，
        // 避免「两个等待者都读到旧锁 → 后到者把接任者的新锁 rename 走」
        const stealPath = `${lockPath}.steal`;
        let entered = false;
        try {
          const sfh = await open(stealPath, 'wx');
          try {
            await sfh.close();
          } catch {
            /* ignore */
          }
          entered = true;
        } catch {
          entered = false; // 别人正在抢占：继续按 100ms 重试
        }
        if (entered) {
          try {
            const again = await readLockInfo(lockPath);
            if (again) {
              const p2 = again.info ? Number(again.info.pid) : NaN;
              const age2 = Date.now() - (again.at || 0);
              if (age2 > LOCK_STALE_MS && !processAlive(p2)) {
                const claim = `${lockPath}.stale-${mine.token}`;
                try {
                  await rename(lockPath, claim);
                  try {
                    await unlink(claim);
                  } catch {
                    /* ignore */
                  }
                } catch {
                  /* 锁已变化：继续重试 */
                }
              }
            }
          } finally {
            try {
              await unlink(stealPath);
            } catch {
              /* ignore */
            }
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(`等待入口页重建锁超时（${LOCK_MAX_WAIT_MS}ms）：${lockPath}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

async function releaseIndexLock(lock) {
  if (!lock || !lock.lockPath) return;
  const lockPath = lock.lockPath;
  try {
    const held = await readLockInfo(lockPath);
    if (held === null) return; // 已经不在了
    if (!isMyLock(held.info, lock)) {
      console.warn(`[build-index] 锁文件已不属于本次构建（pid/token 不匹配），不删除：${lockPath}`);
      return;
    }
    await unlink(lockPath);
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      console.warn(`[build-index] 释放重建锁失败：${lockPath}（${e && (e.code || e.message) ? e.code || e.message : e}）`);
    }
  }
}

/**
 * 统一待重建队列：重建入口页失败时在根目录写一个 `.rebuild-pending` 标记（原子写，内容带时间戳）。
 * 由 server 的定时 tick 发现标记后重试一次，成功后删除标记。
 */
export async function markRebuildPending(rootDir) {
  const root = path.resolve(rootDir || DEFAULT_ROOT);
  const target = path.join(root, REBUILD_PENDING_FILE);
  const tmp = path.join(
    root,
    `.rebuild-pending.${process.pid}.${Date.now()}.${randomToken().slice(0, 8)}.tmp`,
  );
  const body = JSON.stringify({ at: new Date().toISOString(), pid: process.pid });
  try {
    await writeFile(tmp, body, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS.length; attempt++) {
      try {
        await rename(tmp, target);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RENAME_RETRY_CODES.has(err && err.code)) break;
        if (attempt < RENAME_RETRY_DELAYS.length) await sleep(RENAME_RETRY_DELAYS[attempt]);
      }
    }
    if (lastErr) throw lastErr;
    return target;
  } catch (e) {
    try {
      await unlink(tmp);
    } catch {
      /* ignore */
    }
    throw new Error(`写待重建标记失败：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
}

export { REBUILD_PENDING_FILE, acquireIndexLock, releaseIndexLock };

/**
 * 严格读 catalog：
 *  - 损坏 / 被占用 / 权限错误 / 结构非法 / items 含非对象元素一律抛错；
 *  - 只有 ENOENT 才可能当空目录，且仅限「首次初始化」（调用方传入 allowMissing）。
 * 调用方保留上一次的 index.html。
 */
async function readCatalogStrict(file, allowMissing) {
  let txt;
  try {
    txt = await readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT' && allowMissing) {
      return { generatedAt: null, port: 4320, items: [] };
    }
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
  if (!Array.isArray(obj.items)) {
    throw new Error('catalog.json 结构非法（缺少 items 数组）');
  }
  if (!obj.items.every((it) => it && typeof it === 'object' && !Array.isArray(it))) {
    throw new Error('catalog.json 结构非法（items 中存在非对象条目）');
  }
  return obj;
}

/**
 * 严格读任务状态：
 *  - 坏 JSON / 结构非法一律抛错（绝不把坏状态当空队列）；
 *  - 只有 ENOENT 才可能当空队列，且仅限「首次初始化」（调用方传入 allowMissing）。
 */
async function readStateStrict(file, allowMissing) {
  let txt;
  try {
    txt = await readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT' && allowMissing) return { jobs: [] };
    throw new Error(`读取 jobs/state.json 失败：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
  let obj;
  try {
    obj = JSON.parse(txt);
  } catch (e) {
    throw new Error(`jobs/state.json 解析失败：${e && e.message ? e.message : e}`);
  }
  if (Array.isArray(obj)) return { jobs: obj };
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.jobs)) {
    throw new Error('jobs/state.json 结构非法（缺少 jobs 数组）');
  }
  return obj;
}

function fmtTime(t) {
  return String(t || '').slice(0, 16).replace('T', ' ');
}

function normJobs(state) {
  const raw = Array.isArray(state) ? state : state && Array.isArray(state.jobs) ? state.jobs : [];
  const list = raw
    .filter((j) => j && typeof j === 'object')
    .map((j) => ({
      id: String(j.id ?? ''),
      topic: String(j.topic ?? ''),
      status: STATUS[j.status] ? j.status : 'queued',
      createdAt: String(j.createdAt ?? ''),
      itemIds: Array.isArray(j.itemIds) ? j.itemIds.map((x) => String(x)) : [],
      error: j.error ? String(j.error) : '',
      summary: j.summary ? String(j.summary) : '',
      lastLog: Array.isArray(j.lastLog) ? j.lastLog.map((x) => String(x)).join('\n') : j.lastLog ? String(j.lastLog) : '',
    }));
  list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return list;
}

/* ---------- 静态片段 ---------- */

function cardHtml(it, ctx = {}) {
  const hasThumb = (rel) => (typeof ctx.hasThumb === 'function' ? ctx.hasThumb(rel) : true);
  const tags = (it.tags || []).filter(Boolean);
  const search = [it.title, it.desc, ...tags, ...((it.keywords || []).filter(Boolean))].filter(Boolean).join(' ');
  // 非法 href 整条跳过；page/thumb 非法视为缺失
  const extras = (it.extras || [])
    .filter((e) => e && e.label && isSafeRel(e.href))
    .map((e) => `<a class="sec" href="${esc(e.href)}">${esc(e.label)}</a>`)
    .join('');
  const meta =
    (typeof ctx.isNew === 'function' && ctx.isNew(it) ? '<span class="new">最新</span>' : '') +
    `<span>${esc(it.date || '')}</span>` +
    (it.needsJs ? '<span class="tag">需JS渲染</span>' : '') +
    extras;
  const pageOk = isSafeRel(it.page);
  const lightOk = isSafeRel(it.thumb) && hasThumb(it.thumb);
  const darkOk = isSafeRel(it.thumbDark) && hasThumb(it.thumbDark);
  // 单套配色的页面只有一张图，与主题明暗相反时反色；thumbTone 只在没有深色变体时有效
  const nativeDark = !darkOk && it.thumbTone === 'dark';
  const light = lightOk
    ? { src: it.thumb, inv: nativeDark }
    : darkOk
      ? { src: it.thumbDark, inv: true }
      : null;
  const dark = darkOk
    ? { src: it.thumbDark, inv: false }
    : lightOk
      ? { src: it.thumb, inv: !nativeDark }
      : null;
  const thumbImg = (cls, img) =>
    img ? `<img class="thumb ${cls}${img.inv ? ' inv' : ''}" src="${esc(img.src)}" alt="" loading="lazy">` : '';
  const thumbHtml = !light && !dark
    ? `<div class="thumb thumb-ph" role="img" aria-label="无缩略图">无缩略图</div>`
    : thumbImg('t-light', light) + thumbImg('t-dark', dark);
  const titleHtml = pageOk
    ? `<a class="tlink" href="${esc(it.page)}">${esc(it.title)}</a>`
    : `<span class="tlink">${esc(it.title)}</span>`;
  return (
    `<article class="card" data-id="${esc(it.id || '')}" data-search="${esc(search)}" data-title="${esc(it.title)}" ` +
    `data-desc="${esc(it.desc)}" data-tags="${esc(JSON.stringify(tags))}" data-date="${esc(it.date || '')}" ` +
    `data-added="${esc(ctx.sortTime ? ctx.sortTime(it) : '')}" data-seq="${Number.isInteger(ctx.seq) ? ctx.seq : ''}">` +
    thumbHtml +
    `<div class="body">` +
    (tags.length ? `<p class="kicker">${esc(tags.join(' · '))}</p>` : '') +
    `<h3 title="${esc(it.title)}">${titleHtml}</h3>` +
    `<p class="desc">${esc(it.desc)}</p><div class="meta">${meta}</div></div></article>`
  );
}

function jobHtml(j, titles) {
  let h =
    `<li class="job" data-status="${j.status}"><div class="jh">` +
    `<span class="badge ${j.status}">${STATUS[j.status]}</span>` +
    `<span class="jt">${esc(j.topic)}</span>` +
    `<span class="jd">${esc(fmtTime(j.createdAt))}</span></div>`;
  if (j.summary) h += `<p class="jx">${esc(j.summary)}</p>`;
  if (j.error) h += `<p class="je">失败原因：${esc(j.error)}</p>`;
  if (j.itemIds.length) {
    h +=
      '<p class="jl">新增页面：' +
      j.itemIds
        .map((id) => `<a class="sec" href="pages/${encodeURIComponent(id)}.html">${esc(titles[id] || id)}</a>`)
        .join(' · ') +
      '</p>';
  }
  if (j.lastLog) h += `<details class="jlog"><summary>日志摘要</summary><pre>${esc(j.lastLog)}</pre></details>`;
  return h + '</li>';
}

/* ---------- 页面模板 ---------- */

const CSS = `
:root{
  color-scheme:light;
  --bg:#f4f6f9; --panel:#ffffff; --line:#e1e5ec; --text:#15181e; --muted:#5a6472; --faint:#8791a0;
  --accent:#2f6feb; --chip:#eef1f6; --warn:#b06a00; --warnbg:#fdf1dc; --ok:#1a7f37; --bad:#c0392b;
  --shadow:0 1px 2px rgba(16,24,40,.05),0 10px 26px rgba(16,24,40,.06);
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --bg:#0c0e12; --panel:#14181f; --line:#242a35; --text:#e9ecf2; --muted:#98a2b3; --faint:#6c7686;
  --accent:#6c9bff; --chip:#1b2029; --warn:#e6b25c; --warnbg:#2a2214; --ok:#4cc38a; --bad:#ff8a7a;
  --shadow:0 1px 2px rgba(0,0,0,.45),0 12px 32px rgba(0,0,0,.35);
}
/* 脚本被禁用时没有 data-theme，退回跟随系统深浅色 */
@media (prefers-color-scheme:dark){
  :root:not([data-theme]){
    color-scheme:dark;
    --bg:#0c0e12; --panel:#14181f; --line:#242a35; --text:#e9ecf2; --muted:#98a2b3; --faint:#6c7686;
    --accent:#6c9bff; --chip:#1b2029; --warn:#e6b25c; --warnbg:#2a2214; --ok:#4cc38a; --bad:#ff8a7a;
    --shadow:0 1px 2px rgba(0,0,0,.45),0 12px 32px rgba(0,0,0,.35);
  }
}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;background:var(--bg);color:var(--text);
  font:15px/1.6 "Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Hiragino Sans GB",system-ui,-apple-system,"Segoe UI",sans-serif;
  -webkit-font-smoothing:antialiased;
}
.wrap{max-width:1200px;margin:0 auto;padding:40px 24px 56px}
header.top{padding-bottom:22px;border-bottom:1px solid var(--line)}
.hrow{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px}
.theme{display:flex;gap:6px}
h1{margin:0 0 8px;font-size:28px;line-height:1.25;letter-spacing:.3px}
.sub{margin:0;color:var(--muted);font-size:14px}
.ns{margin:18px 0 0;font-size:13px;color:var(--warn);background:var(--warnbg);border-radius:10px;padding:8px 12px}
.panel{margin-top:22px;background:var(--panel);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);padding:16px 18px}
.search{position:relative;display:flex;align-items:center}
.search svg{position:absolute;left:14px;width:18px;height:18px;color:var(--faint);pointer-events:none}
#q{
  width:100%;font:inherit;font-size:16px;color:var(--text);background:var(--bg);
  border:1px solid var(--line);border-radius:12px;padding:12px 14px 12px 42px;
}
#topic{
  flex:1 1 260px;min-width:0;font:inherit;color:var(--text);background:var(--bg);
  border:1px solid var(--line);border-radius:10px;padding:9px 12px;
}
#topic{height:42px;resize:none;line-height:1.5}
#q:focus,#topic:focus{outline:2px solid var(--accent);outline-offset:-1px}
.btn.small{font-size:12.5px;padding:6px 11px}
.btn{
  font:inherit;font-size:13.5px;color:var(--text);background:var(--chip);border:1px solid var(--line);
  border-radius:10px;padding:9px 14px;cursor:pointer;
}
.btn:hover:not(:disabled){border-color:var(--accent);color:var(--accent)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover:not(:disabled){color:#fff;filter:brightness(1.08)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.stat{margin:10px 2px 0;font-size:12.5px;color:var(--faint)}
.note{margin:0;font-size:13px;color:var(--muted)}
.note.err{color:var(--bad)}
.offline{margin:12px 0 0;font-size:13px;color:var(--warn);background:var(--warnbg);border-radius:10px;padding:8px 12px}
code{font-family:ui-monospace,Consolas,"Courier New",monospace;font-size:12.5px}
.jbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.jbar .hint{font-size:13px;color:var(--faint)}
.jform{display:flex;flex-wrap:wrap;gap:10px;margin-top:12px}
.jlist{list-style:none;margin:14px 0 0;padding:0;display:flex;flex-direction:column;gap:10px}
.jlist:empty{margin:0}
.job{border:1px solid var(--line);border-radius:12px;padding:10px 12px;background:var(--bg)}
.jh{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.badge{font-size:11.5px;line-height:1.6;border-radius:999px;padding:1px 9px;background:var(--chip);color:var(--muted);border:1px solid var(--line)}
.badge.running{color:var(--accent);border-color:var(--accent)}
.badge.done{color:var(--ok);border-color:var(--ok)}
.badge.failed{color:var(--bad);border-color:var(--bad)}
.jt{font-size:14px;font-weight:600}
.jd{margin-left:auto;font-size:12px;color:var(--faint)}
.jx,.je,.jl{margin:6px 0 0;font-size:13px;word-break:break-word}
.jx{color:var(--muted)}
.je{color:var(--bad)}
.jlog{margin-top:6px;font-size:12.5px;color:var(--muted)}
.jlog pre{margin:6px 0 0;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-all;background:var(--chip);border-radius:8px;padding:8px 10px;font-size:12px}
.jdone{margin-top:12px}
.jdone > summary{
  display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;padding:4px 2px;border-radius:8px;
  font-size:13.5px;font-weight:600;color:var(--muted);
}
.jdone > summary::-webkit-details-marker{display:none}
.jdone > summary:hover{color:var(--accent)}
.jdone > summary::before{
  content:"";width:0;height:0;border-left:5px solid currentColor;
  border-top:4px solid transparent;border-bottom:4px solid transparent;transition:transform .16s ease;
}
.jdone[open] > summary::before{transform:rotate(90deg)}
.jdone .jlist{margin-top:10px}
.filters{margin-top:20px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.chip{
  font:inherit;font-size:12.5px;color:var(--muted);background:var(--chip);border:1px solid var(--line);
  border-radius:999px;padding:4px 12px;cursor:pointer;
}
.chip:hover:not(:disabled){border-color:var(--accent)}
.chip:disabled{cursor:default;opacity:.6}
.chip.on{color:#fff;background:var(--accent);border-color:var(--accent)}
.sortbtn{margin-left:auto}
.moretags > summary{display:inline-block;list-style:none}
.moretags > summary::-webkit-details-marker{display:none}
.empty{margin:26px 0 0;padding:20px;text-align:center;color:var(--muted);font-size:14px;border:1px dashed var(--line);border-radius:14px}
.group{margin-top:34px}
.group h2{
  margin:0 0 14px;padding-bottom:10px;border-bottom:1px solid var(--line);
  font-size:18px;font-weight:700;display:flex;align-items:baseline;gap:10px;
}
.count{
  font-size:12px;font-weight:500;color:var(--muted);background:var(--chip);
  border:1px solid var(--line);border-radius:999px;padding:2px 10px;
}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:20px}
.card{
  position:relative;display:flex;flex-direction:column;overflow:hidden;
  background:var(--panel);border:1px solid var(--line);border-radius:14px;
  box-shadow:var(--shadow);transition:transform .16s ease,border-color .16s ease;
}
.card:hover{transform:translateY(-3px);border-color:var(--accent)}
.card:focus-within{border-color:var(--accent)}
.thumb{
  display:block;width:100%;aspect-ratio:16/10;object-fit:cover;object-position:top center;
  background:var(--chip);border-bottom:1px solid var(--line);
}
/* 单套配色的封面在相反主题下反色，整页封面明暗一致 */
.thumb.inv{filter:invert(1) hue-rotate(180deg)}
.thumb.t-dark{display:none}
:root[data-theme="dark"] .thumb.t-light{display:none}
:root[data-theme="dark"] .thumb.t-dark{display:block}
@media (prefers-color-scheme:dark){
  :root:not([data-theme]) .thumb.t-light{display:none}
  :root:not([data-theme]) .thumb.t-dark{display:block}
}
.thumb.thumb-ph{
  display:flex;align-items:center;justify-content:center;
  background:var(--chip);color:var(--faint);font-size:13px;letter-spacing:.5px;
}
.body{display:flex;flex-direction:column;gap:6px;padding:14px 16px 15px;flex:1}
.kicker{
  margin:0;font-size:12px;font-weight:600;letter-spacing:.3px;color:var(--accent);line-height:1.4;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
h3{
  margin:0;font-size:17px;line-height:1.35;font-weight:700;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
.tlink{color:inherit;text-decoration:none}
.tlink::after{content:"";position:absolute;inset:0;z-index:1}
.tlink:hover{color:var(--accent)}
.desc{
  margin:0;color:var(--muted);font-size:13.5px;line-height:1.55;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
.meta{
  margin-top:auto;padding-top:10px;display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;
  font-size:12px;color:var(--faint);
}
.new{color:var(--accent);font-weight:700}
.sec{position:relative;z-index:2;color:var(--accent);text-decoration:none;border-bottom:1px solid transparent}
.sec:hover{border-bottom-color:currentColor}
.tag{
  font-size:11.5px;line-height:1.5;color:var(--warn);background:var(--warnbg);
  border-radius:999px;padding:1px 8px;
}
mark{background:var(--warnbg);color:inherit;border-radius:3px;padding:0 1px}
footer{
  margin-top:40px;padding-top:16px;border-top:1px solid var(--line);color:var(--faint);font-size:12.5px;
  display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;
}
footer .tools{display:flex;flex-wrap:wrap;gap:8px;margin-left:auto}
@media (max-width:560px){
  .wrap{padding:26px 16px 40px}
  h1{font-size:23px}
  .jd{margin-left:0}
}
`;

// 客户端增强脚本：只做增强，删掉它页面依然完整可读。
// 用 String.raw 写，保留正则里的反斜杠；脚本内不使用反引号与 \${}。
const CLIENT_JS = String.raw`
(function(){
var PORT=__PORT__;
var BASE=location.protocol.indexOf('http')===0?'':'http://127.0.0.1:'+PORT;
var TITLES=__TITLES__;
var ST={queued:'排队中',running:'进行中',done:'已完成',failed:'失败'};
var POST_HEADERS={'x-viz-client':'1','content-type':'application/json'};
function $(s,r){return (r||document).querySelector(s)}
function $$(s,r){return Array.prototype.slice.call((r||document).querySelectorAll(s))}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return c==='&'?'&amp;':c==='<'?'&lt;':c==='>'?'&gt;':'&quot;'})}
function fmt(t){return String(t||'').slice(0,16).replace('T',' ')}
function note(sel,txt,err){var el=$(sel);el.textContent=txt||'';el.hidden=!txt;el.className='note'+(err?' err':'')}

var cards=$$('.card'),grids=$$('.grid'),state={q:'',tag:'',order:'desc'};

function hl(t,toks){
  if(!toks.length)return esc(t);
  var re=new RegExp('('+toks.map(function(x){return x.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&')}).join('|')+')','gi');
  return t.split(re).map(function(p,i){return i%2?'<mark>'+esc(p)+'</mark>':esc(p)}).join('');
}
function apply(){
  var toks=state.q.toLowerCase().split(/\s+/).filter(Boolean),n=0;
  cards.forEach(function(c){
    var ok=toks.every(function(t){return c.dataset.search.toLowerCase().indexOf(t)>-1});
    if(ok&&state.tag)ok=JSON.parse(c.dataset.tags).indexOf(state.tag)>-1;
    c.hidden=!ok;
    if(ok)n++;
    var tl=$('.tlink',c);if(tl)tl.innerHTML=hl(c.dataset.title,toks);
    var de=$('.desc',c);if(de)de.innerHTML=hl(c.dataset.desc,toks);
  });
  grids.forEach(function(g){
    var sec=g.closest('.group'),v=$$('.card',g).filter(function(c){return !c.hidden}).length;
    sec.hidden=v===0;
    $('.count',sec).textContent=v+'条';
  });
  $('#stat').textContent='命中 '+n+' 条 / 共 '+cards.length+' 条';
  $('#empty').hidden=n>0;
}
function sortCards(){
  var dir=state.order==='desc'?1:-1;
  grids.forEach(function(g){
    $$('.card',g).sort(function(a,b){
      var x=a.dataset.added||'',y=b.dataset.added||'';
      if(x!==y)return (x<y?1:-1)*dir;
      x=a.dataset.date||'';y=b.dataset.date||'';
      if(x!==y)return (x<y?1:-1)*dir;
      return (Number(b.dataset.seq||0)-Number(a.dataset.seq||0))*dir;
    }).forEach(function(c){g.appendChild(c)});
  });
}
function curTheme(){return document.documentElement.getAttribute('data-theme')==='dark'?'dark':'light'}
function paintTheme(){
  var t=curTheme();
  $$('.chip[data-set-theme]').forEach(function(b){
    var on=b.dataset.setTheme===t;
    b.classList.toggle('on',on);
    b.setAttribute('aria-pressed',on?'true':'false');
  });
}
$$('.chip[data-set-theme]').forEach(function(b){
  b.addEventListener('click',function(){
    var t=b.dataset.setTheme==='dark'?'dark':'light',now=String(Date.now());
    try{localStorage.setItem('viz-theme',t);localStorage.setItem('viz-theme-at',now)}catch(e){}
    // 存不进去时也记住这是手动选择（内存里），系统切色不再覆盖它
    document.documentElement.dataset.themeManual=t;
    document.documentElement.setAttribute('data-theme',t);
    syncThemeName(t,now);
    paintTheme();
  });
  b.disabled=false;
});
// 手动选择写进 window.name：viztheme=<主题>@<时间戳>;vizstack=<栈>（vizstack 段保持在最后），子页面据此跟随
function syncThemeName(t,at){
  var n=String(window.name||''),m=n.match(/vizstack=(\[[\s\S]*\])\s*$/),st='';
  if(m){try{var v=JSON.parse(m[1]);if(Array.isArray(v)&&v.length<=20&&v.every(function(x){return typeof x==='string'}))st=';vizstack='+JSON.stringify(v)}catch(e){}}
  try{window.name='viztheme='+t+'@'+at+st}catch(e){}
}
try{
  var themeMedia=window.matchMedia('(prefers-color-scheme: dark)');
  if(themeMedia&&themeMedia.addEventListener)themeMedia.addEventListener('change',paintTheme);
}catch(e){}

var q=$('#q'),ta=$('#topic');
q.addEventListener('input',function(){state.q=q.value;apply()});
ta.addEventListener('input',function(){ta.style.height='auto';ta.style.height=ta.scrollHeight+'px'});
// 发起调研的表单默认收起，点一下展开并聚焦输入框，再点收起
var jt=$('#jtoggle'),jw=$('#jform-wrap');
function openForm(open){
  jw.hidden=!open;
  jt.setAttribute('aria-expanded',open?'true':'false');
  if(open)ta.focus();
}
jt.addEventListener('click',function(){openForm(jw.hidden)});
jt.disabled=false;
$$('.chip[data-tag]').forEach(function(b){
  b.addEventListener('click',function(){
    state.tag=b.dataset.tag;
    $$('.chip[data-tag]').forEach(function(x){x.classList.toggle('on',x===b)});
    apply();
    // 选中的是折叠区里的标签时，把它显示在「更多标签」上，收起后也知道当前筛的是什么
    var more=$('.moretags > summary');
    if(more)more.textContent=more.dataset.label+(b.dataset.tag&&b.closest('.moretags')?' · '+b.dataset.tag:'');
  });
});
var sb=$('#sort');
sb.addEventListener('click',function(){
  state.order=state.order==='desc'?'asc':'desc';
  sb.textContent='时间：'+(state.order==='desc'?'最新在前':'最早在前');
  sortCards();
});

function jobHtml(j){
  var s=ST[j.status]?j.status:'queued';
  var h='<li class="job" data-status="'+s+'"><div class="jh"><span class="badge '+s+'">'+ST[s]+'</span>'+
    '<span class="jt">'+esc(j.topic)+'</span><span class="jd">'+esc(fmt(j.createdAt))+'</span></div>';
  if(j.summary)h+='<p class="jx">'+esc(j.summary)+'</p>';
  if(j.error)h+='<p class="je">失败原因：'+esc(j.error)+'</p>';
  var ids=j.itemIds||[];
  if(ids.length)h+='<p class="jl">新增页面：'+ids.map(function(id){
    return '<a class="sec" href="pages/'+encodeURIComponent(id)+'.html">'+esc(TITLES[id]||id)+'</a>';
  }).join(' · ')+'</p>';
  var log=Array.isArray(j.lastLog)?j.lastLog.join('\n'):(j.lastLog||'');
  if(log)h+='<details class="jlog"><summary>日志摘要</summary><pre>'+esc(log)+'</pre></details>';
  return h+'</li>';
}
// 两张任务列表分开比对、分开重绘：进行中的始终可见，已完成的收在折叠区里，轮询不会把展开状态冲掉
// 缓存用 null 起步：首次轮询即使拿到空列表，也要把静态快照里已过时的任务清掉
var lastActive=null,lastDone=null;
function renderJobs(list){
  var sorted=(list||[]).slice().sort(function(a,b){
    return a.createdAt<b.createdAt?1:a.createdAt>b.createdAt?-1:0;
  });
  var active=sorted.filter(function(j){return (ST[j.status]?j.status:'queued')!=='done'});
  var done=sorted.filter(function(j){return (ST[j.status]?j.status:'queued')==='done'});
  var ah=active.map(jobHtml).join(''),dh=done.map(jobHtml).join('');
  if(ah!==lastActive){lastActive=ah;$('#jlist').innerHTML=ah}
  if(dh!==lastDone){lastDone=dh;$('#jdlist').innerHTML=dh}
  $('#jdone-n').textContent=done.length;
  $('#jdone').hidden=!done.length;
}

// 在线状态与「进行中」状态分开维护：轮询只更新在线状态与任务列表，绝不解除进行中的禁用
var online=false,busyGo=false,busyReshot=false;
function syncButtons(){
  $('#offline').hidden=online;
  $('#topic').disabled=!online;
  $('#zip').disabled=!online;
  // 按钮启用条件 = 在线 且 该操作不在进行中
  $('#go').disabled=!online||busyGo;
  $('#reshot').disabled=!online||busyReshot;
}
function setOffline(off){online=!off;syncButtons()}
var GO_TIMEOUT_MS=30000,RESHOT_TIMEOUT_MS=300000;
function api(p,opt,timeoutMs){
  var o=opt||{};
  var ctl=(typeof AbortController==='function')?new AbortController():null;
  var timer=null,timedOut=false;
  if(ctl&&timeoutMs>0){
    var c={};for(var k in o)c[k]=o[k];
    c.signal=ctl.signal;
    o=c;
    timer=setTimeout(function(){timedOut=true;try{ctl.abort()}catch(e){}},timeoutMs);
  }
  function done(){if(timer){clearTimeout(timer);timer=null}}
  var body=fetch(BASE+p,o).then(function(r){
    return r.text().then(function(t){
      var j=null;try{j=JSON.parse(t)}catch(e){}
      if(!r.ok){
        var m=j&&(j.error||j.message||j.msg);
        var err=new Error(m||'');
        err.offline=!m;
        throw err;
      }
      return j;
    });
  },function(){var err=new Error('');err.offline=true;throw err});
  return body.then(function(v){done();return v},function(e){
    done();
    if(timedOut){var te=new Error('请求超时');te.timeout=true;throw te}
    throw e;
  });
}

// 只有 /api/jobs 返回的 JSON 里带 jobs 数组才算在线；200 但不是合法 JSON 一律按离线处理
function poll(){
  api('/api/jobs').then(function(d){
    if(d&&Array.isArray(d.jobs)){setOffline(false);renderJobs(d.jobs)}
    else{setOffline(true)}
  }).catch(function(){setOffline(true)});
}

$('#jobform').addEventListener('submit',function(e){
  e.preventDefault();
  var t=ta.value.trim();
  if(!t){note('#jobmsg','请先输入要调研的主题',true);return}
  if(busyGo)return;
  busyGo=true;syncButtons();
  api('/api/jobs',{method:'POST',headers:POST_HEADERS,body:JSON.stringify({topic:t})},GO_TIMEOUT_MS)
    .then(function(d){
      // 提交回调不许把页面切到在线；只有通过校验的 GET 轮询才能切在线
      if(d&&d.ok===true&&d.job){ta.value='';note('#jobmsg','已加入队列')}
      else{note('#jobmsg',(d&&(d.error||d.message))||'提交失败',true)}
      poll();
    })
    .catch(function(err){
      // 超时不代表没提交成功：绝不静默，明确提示去看任务列表
      if(err&&err.timeout){note('#jobmsg','提交结果未知，请看下方任务列表',true);poll();return}
      if(err&&err.offline){setOffline(true);openForm(true);note('#jobmsg','本机服务连不上，未能提交，请先启动本机服务',true)}
      else note('#jobmsg',(err&&err.message)||'提交失败',true);
    })
    .finally(function(){busyGo=false;syncButtons()});
});

$('#zip').addEventListener('click',function(){location.href=BASE+'/api/zip'});
$('#reshot').addEventListener('click',function(){
  if(busyReshot)return;
  busyReshot=true;syncButtons();note('#toolmsg','正在重截缩略图…');
  api('/api/thumbs/refresh',{method:'POST',headers:POST_HEADERS,body:JSON.stringify({all:true})},RESHOT_TIMEOUT_MS)
    .then(function(d){
      var n=((d&&d.updated)||[]).length;
      var stamp=Date.now();
      var list=(d&&Array.isArray(d.thumbs))?d.thumbs:null;
      if(list){
        // 逐张换图：新地址带时间戳立刻可见；原本是占位块的直接换成两张 <img>
        var REL=/^thumbs\/[A-Za-z0-9._-]+$/;
        list.forEach(function(x){
          if(!x||!x.id||typeof x.thumb!=='string'||!REL.test(x.thumb))return;
          var dark=(typeof x.dark==='string'&&REL.test(x.dark))?x.dark:null;
          $$('.card').forEach(function(c){
            if(String(c.dataset.id||'')!==String(x.id))return;
            var li=$('img.t-light',c),di=$('img.t-dark',c);
            if(!li||!di){
              var ph=$('.thumb.thumb-ph',c);
              if(!ph||!ph.parentNode)return;
              var frag=document.createDocumentFragment();
              li=document.createElement('img');li.className='thumb t-light';
              di=document.createElement('img');di.className='thumb t-dark';
              frag.appendChild(li);frag.appendChild(di);
              ph.parentNode.replaceChild(frag,ph);
            }
            var qs='?t='+Date.now();
            li.setAttribute('src',x.thumb+qs);
            di.setAttribute('src',(dark||x.thumb)+qs);
            di.classList.toggle('inv',!dark&&x.tone!=='dark');
            // 有深色变体时浅色图就是原生浅色；没有变体时接口没给明暗值就保持浅色图现状
            if(dark||x.tone==='light')li.classList.remove('inv');
            else if(x.tone==='dark')li.classList.add('inv');
          });
        });
      }else{
        $$('img.thumb').forEach(function(i){var s=i.getAttribute('src');if(!s)return;s=s.split('?')[0];i.setAttribute('src',s+'?t='+stamp)});
      }
      note('#toolmsg','已重截 '+n+' 张缩略图');
    })
    .catch(function(err){
      if(err&&err.timeout){note('#toolmsg','重截请求超时（超过 5 分钟），结果未知，请稍后刷新页面查看',true);return}
      if(err&&err.offline){setOffline(true);note('#toolmsg','')}
      else note('#toolmsg',(err&&err.message)||'重截失败',true);
    })
    .finally(function(){busyReshot=false;syncButtons()});
});

if(location.protocol.indexOf('http')!==0)setOffline(true);
syncButtons();
paintTheme();
apply();
// 「最新」标记按生成时刻计算；入口页是静态文件，打开时再按当前时间把过期的标记藏掉
(function(){
  var now=Date.now();
  cards.forEach(function(c){
    var ms=Date.parse(c.dataset.added||''),n=$('.new',c);
    if(n&&(!isFinite(ms)||now-ms>=86400000))n.hidden=true;
  });
})();
poll();
setInterval(poll,5000);
})();
`;
function buildHtml(catalog, jobs, ctx = {}) {
  const items = (Array.isArray(catalog.items) ? catalog.items : []).filter((it) => it && typeof it === 'object');
  const port = getPort(catalog.port || 4320);
  const genDate = String(catalog.generatedAt || '').slice(0, 10);

  const tagCount = new Map();
  for (const it of items) {
    for (const t of (it.tags || []).filter(Boolean)) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  }
  const tags = [...tagCount.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((e) => e[0]);
  // 主标签 = 每个条目的第一个标签（代表它所在的领域），按出现次数排序，同次数保持首次出现的先后；其余标签收进「更多标签」
  const primarySet = new Set();
  const primary = [];
  for (const it of items) {
    const t = (it.tags || []).filter(Boolean)[0];
    if (t && !primarySet.has(t)) {
      primarySet.add(t);
      primary.push(t);
    }
  }
  primary.sort((a, b) => (tagCount.get(b) || 0) - (tagCount.get(a) || 0));
  const secondary = tags.filter((t) => !primarySet.has(t));
  const chip = (t) => `<button type="button" class="chip" data-tag="${esc(t)}">${esc(t)}</button>`;
  const chips =
    '<button type="button" class="chip on" data-tag="">全部</button>' +
    primary.map(chip).join('') +
    (secondary.length
      ? `<details class="moretags"><summary class="chip" data-label="更多标签 ${secondary.length}">更多标签 ${secondary.length}</summary>${secondary.map(chip).join('')}</details>`
      : '');

  const titles = {};
  for (const it of items) if (it.id) titles[it.id] = it.title || it.id;

  const groupOf = (it) => (it.group === 'local' ? 'local' : 'web');
  // 入库时刻：条目自带 addedAt 优先，其次按任务状态里的 itemIds 反查创建时间，都没有时退回当天零点
  const jobTime = new Map();
  for (const j of jobs) for (const id of j.itemIds) if (!jobTime.has(id)) jobTime.set(id, j.createdAt);
  // 入库时刻：addedAt、任务创建时间、当天零点里取第一个能解析成时间的
  const sortTime = (it) => {
    for (const c of [it.addedAt, jobTime.get(it.id), it.date ? `${it.date}T00:00:00` : '']) {
      const s = String(c || '');
      if (s && Number.isFinite(Date.parse(s))) return s;
    }
    return '';
  };
  // 「最新」标记：入库时刻在本次生成前 24 小时之内，过了这个窗口重建后自然消失
  const buildMs = Date.now();
  const isNew = (it) => {
    const ms = Date.parse(sortTime(it));
    return Number.isFinite(ms) && Math.abs(buildMs - ms) < NEW_WINDOW_MS;
  };
  const byGroup = { web: [], local: [] };
  items.forEach((it, i) => byGroup[groupOf(it)].push({ it, i, seq: i, t: sortTime(it) }));
  for (const k of Object.keys(byGroup)) {
    // 最新在前：入库时刻 → 日期 → 目录里的先后（越靠后越新），前端切换排序时用同一组键
    // 入库时刻缺失的条目按当天零点参与比较，不会仅因为没有时间戳就被排到更早的条目后面
    byGroup[k].sort((a, b) => {
      if (a.t !== b.t) return a.t < b.t ? 1 : -1;
      const x = String(a.it.date || ''), y = String(b.it.date || '');
      if (x !== y) return x < y ? 1 : -1;
      return b.i - a.i;
    });
  }

  const groupsHtml = GROUPS.map((g) => {
    const list = byGroup[g.key];
    if (!list.length) return '';
    return (
      `<section class="group"><h2>${g.name}<span class="count">${list.length}条</span></h2>` +
      `<div class="grid">${list.map((x) => cardHtml(x.it, { hasThumb: ctx.hasThumb, sortTime, seq: x.seq, isNew })).join('')}</div></section>`
    );
  }).join('');

  // 进行中的任务始终可见；已完成的默认收起，避免历史任务把主页撑长
  const activeJobs = jobs.filter((j) => j.status !== 'done');
  const doneJobs = jobs.filter((j) => j.status === 'done');
  const activeJobsHtml = activeJobs.map((j) => jobHtml(j, titles)).join('');
  const doneJobsHtml = doneJobs.map((j) => jobHtml(j, titles)).join('');
  const webN = byGroup.web.length, localN = byGroup.local.length;
  const sub =
    `共${items.length}页` +
    (webN ? `，全网调研${webN}页` : '') +
    (localN ? `，本机扫描${localN}页` : '') +
    '。点卡片直接看图。';

  const js = CLIENT_JS.replace('__PORT__', String(port)).replace('__TITLES__', () => safeJson(titles));

  // 双击打开时的探针 token：服务端原样回显，页面只认自己发的这个
  const probeToken =
    Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>调研可视化总入口</title>
<link rel="icon" href="assets/favicon.svg?v=2" type="image/svg+xml">
<link rel="alternate icon" href="assets/favicon-32.png?v=2" type="image/png">
<script>
// 主题：先看本次会话里是否已有手动选择（data-theme-manual），再读本机存储，都没有就跟随系统；
// 子页面导航条上切换的主题随 window.name 带回来（viztheme=<主题>@<时间戳>），只接受比本机记录更新的手动选择。
// 必须排在样式表之前，避免首屏先亮后暗闪一下
(function(){try{
  var d=document.documentElement,m=null;
  try{m=window.matchMedia('(prefers-color-scheme: dark)')}catch(e){}
  function read(k){try{return localStorage.getItem(k)||''}catch(e){return ''}}
  function storedAt(){var s=read('viz-theme-at');return /^\\d{1,15}$/.test(s)?Number(s):0}
  var w=String(window.name||'').match(/^viztheme=(light|dark)(?:@(\\d{1,15}))?;/);
  if(w){
    var at=Number(w[2]||0);
    if(at>storedAt()||(at===0&&!read('viz-theme'))){
      var stamp=at||Date.now();
      try{localStorage.setItem('viz-theme',w[1]);localStorage.setItem('viz-theme-at',String(stamp))}catch(e){}
      d.dataset.themeManual=w[1];
    }
  }
  function pick(){var v=d.dataset.themeManual||read('viz-theme');return v==='dark'||v==='light'?v:(m&&m.matches?'dark':'light')}
  function apply(){d.setAttribute('data-theme',pick())}
  apply();
  if(m&&m.addEventListener)m.addEventListener('change',function(){if(d.dataset.themeManual)return;apply()});
}catch(e){}})();
</script>
<script>
// 双击打开（file://）时先用 <script> 探测本机服务：只有对方原样回显我们发的 token 才跳转，
// 端口上别的 200 脚本骗不了它；不在跑就留在本页看提示条
(function(){try{
  if(location.protocol!=='file:')return;
  var base='http://127.0.0.1:${port}';
  var token='${probeToken}';
  var done=false;
  function go(){if(done)return;done=true;location.replace(base+'/');}
  window.__vizPing=function(t){if(t===token)go();};
  var s=document.createElement('script');
  s.src=base+'/api/ping.js?t='+encodeURIComponent(token);
  s.onerror=function(){done=true;};
  document.head.appendChild(s);
  setTimeout(function(){done=true;},1500);
}catch(e){}})();
</script>
<style>${CSS}</style>
</head>
<body>
<div class="wrap">

<header class="top">
  <div class="hrow">
    <h1>调研可视化总入口</h1>
    <div class="theme" role="group" aria-label="配色">
      <button type="button" class="chip" data-set-theme="light" aria-pressed="false" disabled>明亮</button>
      <button type="button" class="chip" data-set-theme="dark" aria-pressed="false" disabled>暗夜</button>
    </div>
  </div>
  <p class="sub">${esc(sub)}</p>
  <noscript><p class="ns">当前未启用JavaScript：全部卡片、标签与任务快照均为静态内容，可完整阅读；搜索、筛选与下单功能不可用。</p></noscript>
</header>

<section class="panel">
  <div class="search">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
    <input id="q" type="search" placeholder="搜关键词，如 新能源 / Agent / 口碑" aria-label="搜索调研">
  </div>
  <p class="stat" id="stat">命中 ${items.length} 条 / 共 ${items.length} 条</p>
</section>

<section class="panel" id="jobs">
  <div class="jbar">
    <button type="button" class="chip" id="jtoggle" aria-expanded="false" aria-controls="jform-wrap" disabled>+ 发起新主题调研</button>
    <span class="hint">输入一句话，本机自动完成调研并加入主页</span>
    <p class="note" id="jobmsg" hidden></p>
  </div>
  <div id="jform-wrap" hidden>
    <p class="offline" id="offline">本机服务未启动或连不上：请点开始菜单的「调研可视化入口」，或在本目录运行 <code>node server/server.mjs</code></p>
    <form class="jform" id="jobform" action="#jobs" method="get">
      <textarea id="topic" rows="1" placeholder="输入要调研的主题或一句话，例如：固态电池量产进展与争议" aria-label="调研主题" disabled></textarea>
      <button type="submit" class="btn primary" id="go" disabled>开始调研</button>
    </form>
  </div>
  <ul class="jlist" id="jlist">${activeJobsHtml}</ul>
  <details class="jdone" id="jdone"${doneJobs.length ? '' : ' hidden'}>
    <summary>已完成的任务<span class="count" id="jdone-n">${doneJobs.length}</span></summary>
    <ul class="jlist" id="jdlist">${doneJobsHtml}</ul>
  </details>
</section>

<section class="filters" aria-label="按标签筛选">
  ${chips}
  <button type="button" class="chip sortbtn" id="sort" data-order="desc">时间：最新在前</button>
</section>

<p class="empty" id="empty" hidden>没有相关调研，可以点上方「发起新主题调研」</p>

${groupsHtml}

<footer>
  <span>生成日期${esc(genDate)} · 内容为公开信息调研汇总</span>
  <span class="tools">
    <button type="button" class="btn small" id="zip" disabled>打包下载</button>
    <button type="button" class="btn small" id="reshot" disabled>重截全部缩略图</button>
  </span>
  <p class="note" id="toolmsg" hidden></p>
</footer>

</div>
<script>${js}</script>
<script>try{var d=document.documentElement,t=d.dataset.themeManual||'',a='';if(t){try{a=localStorage.getItem('viz-theme-at')||''}catch(e){}if(!/^\\d{1,15}$/.test(a))a=String(Date.now());}window.name=(t?'viztheme='+t+'@'+a+';':'')+'vizstack='+JSON.stringify([location.pathname==='/'?'/index.html':location.pathname]);}catch(e){}</script>
</body>
</html>
`;
}

/* ---------- 对外接口 ---------- */

async function writeIndexOnce(rootDir) {
  const root = path.resolve(rootDir || DEFAULT_ROOT);
  const target = path.join(root, 'index.html');

  // 跨进程串行：读两份源文件 → 生成 → 原子替换 整段都在锁里，
  // 避免独立 CLI 用旧快照覆盖服务刚生成的新入口
  const lock = await acquireIndexLock(root);
  try {
    // 只有「首次初始化」（index.html 还不存在）才允许缺文件按空处理；
    // 已有入口时缺文件必须抛错并保留旧入口，绝不产出无卡片的页面
    const firstInit = !existsSync(target);
    const catalog = await readCatalogStrict(path.join(root, 'catalog.json'), firstInit);
    const state = await readStateStrict(path.join(root, 'jobs', 'state.json'), firstInit);
    const hasThumb = (rel) => {
      try {
        return statSync(path.join(root, rel)).isFile();
      } catch {
        return false;
      }
    };
    const html = buildHtml(catalog, normJobs(state), { hasThumb });

    // 唯一临时文件名：避免与并发的缩略图刷新/入库重建争用同一个临时文件
    const tmp = path.join(
      root,
      `.index.html.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    let done = false;
    try {
      // 写入与替换放进同一个 try/finally：写一半失败也一定会清理临时文件
      await writeFile(tmp, html, 'utf8');
      let lastErr = null;
      for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS.length; attempt++) {
        try {
          await rename(tmp, target);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (!RENAME_RETRY_CODES.has(err && err.code)) break;
          if (attempt < RENAME_RETRY_DELAYS.length) {
            await new Promise((r) => setTimeout(r, RENAME_RETRY_DELAYS[attempt]));
          }
        }
      }
      if (lastErr) throw lastErr;
      done = true;
    } finally {
      if (!done) {
        try {
          await unlink(tmp);
        } catch (e) {
          if (!e || e.code !== 'ENOENT') {
            console.warn(
              `[build-index] 清理临时文件失败：${tmp}（${e && (e.code || e.message) ? e.code || e.message : e}）`,
            );
          }
        }
      }
    }
    return html;
  } finally {
    await releaseIndexLock(lock);
  }
}

/**
 * 串行重建锁：模块级 Promise 链，所有 writeIndex 调用排队串行执行，
 * 避免并发的旧快照最后 rename 覆盖掉新快照。
 */
let indexChain = Promise.resolve();

export function writeIndex(rootDir) {
  const run = indexChain.then(() => writeIndexOnce(rootDir));
  indexChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/* ---------- 命令行 ---------- */

function parseArgs(argv) {
  let root = process.env.VIZ_ROOT || DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') root = argv[++i] || root;
    else if (a.startsWith('--root=')) root = a.slice(7) || root;
  }
  return { root: path.resolve(root) };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { root } = parseArgs(process.argv.slice(2));
  const html = await writeIndex(root);
  console.log(`已生成 ${path.join(root, 'index.html')}（${Buffer.byteLength(html, 'utf8')} 字节）`);
}
