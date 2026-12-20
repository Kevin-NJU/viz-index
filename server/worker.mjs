// server/worker.mjs
// 任务队列执行器：每 5 秒扫一次队列，并发固定为 1，无头调起 Qoder CLI 跑 web-research-viz 技能，
// 调研完成后调 ingest.mjs 自动入库。
// 契约：export function startWorker({ rootDir, getBaseUrl })

import { spawn } from 'node:child_process';
import { promises as fsp, createWriteStream, readFileSync, existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import { ingestRun, slugify, writeJsonAtomic } from './ingest.mjs';

const SCAN_INTERVAL_MS = 5000;
const TAIL_LINES = 20;
const ERROR_TAIL_LINES = 10;
const MAX_TAIL_JOBS = 100;

/** jobId -> 最近 20 行日志（供 /api/jobs 用） */
const tails = new Map();

export function getLastLog(jobId) {
  const arr = tails.get(jobId);
  return arr ? arr.slice() : [];
}

function rememberTail(jobId, lines) {
  tails.set(jobId, lines.slice(-TAIL_LINES));
  if (tails.size > MAX_TAIL_JOBS) {
    const firstKey = tails.keys().next().value;
    if (firstKey !== undefined && firstKey !== jobId) tails.delete(firstKey);
  }
}

/* ------------------------------------------------------------------ */
/* 状态文件（原子写 + 进程内串行）                                      */
/* ------------------------------------------------------------------ */

let stateLock = Promise.resolve();

function withStateLock(fn) {
  const run = stateLock.then(() => fn());
  stateLock = run.then(
    () => {},
    () => {},
  );
  return run;
}

export function statePath(rootDir) {
  return path.join(rootDir, 'jobs', 'state.json');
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

export async function readState(rootDir) {
  let txt;
  try {
    txt = await fsp.readFile(statePath(rootDir), 'utf8');
  } catch (e) {
    // 只有「文件不存在」才当初始空队列；占用/权限/其它错误一律抛，绝不拿空数据覆盖真实状态
    if (e && e.code === 'ENOENT') return { jobs: [] };
    throw new Error(`读取任务状态失败：${e && (e.code || e.message) ? e.code || e.message : e}`);
  }
  let obj;
  try {
    obj = JSON.parse(txt);
  } catch (e) {
    throw new Error(`任务状态文件解析失败：${e && e.message ? e.message : e}`);
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.jobs)) {
    throw new Error('任务状态文件结构非法（缺少 jobs 数组）');
  }
  return obj;
}

export async function writeState(rootDir, state) {
  const file = statePath(rootDir);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let done = false;
  try {
    // 写入与替换放进同一个 try/finally：写一半失败也一定会清理临时文件
    await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
    await renameWithRetry(tmp, file);
    done = true;
  } finally {
    if (!done) {
      try {
        await fsp.unlink(tmp);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') {
          console.warn(`[worker] 清理临时状态文件失败：${tmp}（${e && (e.code || e.message) ? e.code || e.message : e}）`);
        }
      }
    }
  }
}

/** 读-改-写串行化；读失败或 mutator 抛错则整个变更放弃、绝不落盘 */
export async function mutateState(rootDir, mutator) {
  return withStateLock(async () => {
    const st = await readState(rootDir);
    const res = await mutator(st);
    await writeState(rootDir, st);
    return res;
  });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function makeJobId(now, topic) {
  const d = now instanceof Date ? now : new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(
    d.getMinutes(),
  )}${pad2(d.getSeconds())}`;
  const slug = slugify(topic, 30) || 'topic';
  return `${stamp}-${slug}`;
}

/** 写统一待重建标记（模块缺失或写失败只打警告） */
async function markRebuildPendingSafe(rootDir) {
  try {
    const m = await import('./build-index.mjs');
    if (typeof m.markRebuildPending !== 'function') {
      console.warn('[worker] server/build-index.mjs 未导出 markRebuildPending，跳过待重建标记');
      return;
    }
    await m.markRebuildPending(path.resolve(rootDir));
  } catch (e) {
    console.warn(
      `[worker] 写待重建标记失败：${e && (e.code || e.message) ? e.code || e.message : e}`,
    );
  }
}

/** 重建入口页（状态已落盘后调用）；模块缺失或失败只打警告，不影响任务结果，但会写待重建标记由定时器补做 */
export async function rebuildIndexSafe(rootDir) {
  try {
    const m = await import('./build-index.mjs');
    if (typeof m.writeIndex !== 'function') {
      console.warn('[worker] server/build-index.mjs 未导出 writeIndex，跳过重建入口页');
      await markRebuildPendingSafe(rootDir);
      return;
    }
    await m.writeIndex(path.resolve(rootDir));
  } catch (e) {
    console.warn(
      `[worker] 重建入口页失败（不影响任务结果）：${e && (e.code || e.message) ? e.code || e.message : e}`,
    );
    await markRebuildPendingSafe(rootDir);
  }
}

/** 入队一个调研任务，返回 job 对象 */
export async function enqueueJob(rootDir, topic) {
  const job = await mutateState(rootDir, (st) => {
    const now = new Date();
    const base = makeJobId(now, topic);
    let id = base;
    let n = 2;
    while (st.jobs.some((j) => j && j.id === id)) id = `${base}-${n++}`;
    const job = {
      id,
      topic: String(topic || '').trim(),
      status: 'queued',
      createdAt: now.toISOString(),
      startedAt: null,
      finishedAt: null,
      itemIds: [],
      summary: '',
      error: '',
      exitCode: null,
      logFile: `jobs/${id}.log`,
      runDir: `runs/${id}`,
    };
    st.jobs.push(job);
    return job;
  });
  // 入队也是一次状态变更：提交后重建入口页，避免无 JS 打开时看不到新任务
  await rebuildIndexSafe(rootDir);
  return job;
}

/* ------------------------------------------------------------------ */
/* 命令解析：绕开 cmd.exe，保证多行 prompt 能安全传参                    */
/* ------------------------------------------------------------------ */

function findOnPath(name) {
  const isWin = process.platform === 'win32';
  const rawPath = process.env.PATH || '';
  const dirs = rawPath.split(isWin ? ';' : ':').filter(Boolean);
  const exts = isWin
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const base = path.basename(name);
  const hasExt = /\.[a-z0-9]+$/i.test(base);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, hasExt && isWin ? base : base + ext);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function findNode() {
  return findOnPath('node') || process.execPath;
}

/** 从 .cmd/.bat 包装脚本里找出真正要跑的 .cjs/.mjs/.js 入口 */
function readShimTarget(cmdPath) {
  let text = '';
  try {
    text = readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(cmdPath);
  const matches = text.match(/["']?[^"'\s]*\.(?:cjs|mjs|js)["']?/gi) || [];
  for (const raw of matches.reverse()) {
    let p = raw.replace(/^["']|["']$/g, '');
    p = p.replace(/%~?dp0%?/gi, dir).replace(/%dp0%/gi, dir);
    p = p.replace(/[\\/]+/g, path.sep);
    try {
      if (existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * 解析出最终 spawn 形态。
 * 只允许三种安全形态，一律 shell:false + 参数数组：
 *   ① 目标是 .mjs/.cjs/.js        → node <脚本> + args
 *   ② Windows 下解析到 .exe/.com   → 直接 spawn
 *   ③ .cmd/.bat 里能读出 .cjs/.mjs/.js 入口 → node <脚本> + args
 * 其它情况（找不到可执行文件、.cmd 里没有脚本入口、无扩展名的怪文件）一律抛中文 Error，
 * 让任务以 failed 收尾并写明原因——绝不把用户输入交给 cmd.exe 展开。
 * @returns {{cmd:string, args:string[], shell:false, note:string}}
 */
export function resolveSpawn(cmdRaw, cliArgs) {
  const name = String(cmdRaw || 'qodercn').trim();
  let target = name.replace(/^["']|["']$/g, '');
  const m = target.match(/^(?:node|node\.exe)\s+(.+)$/i);
  if (m) target = m[1].trim().replace(/^["']|["']$/g, '');

  const fail = () => new Error(`无法安全解析调研命令 ${name}，未找到可执行文件或脚本入口`);

  if (/\.(mjs|cjs|js)$/i.test(target)) {
    const script = path.resolve(target);
    let ok = false;
    try {
      ok = existsSync(script);
    } catch {
      ok = false;
    }
    if (!ok) throw fail();
    return { cmd: findNode(), args: [script, ...cliArgs], shell: false, note: 'node-script' };
  }

  const resolved = path.isAbsolute(target) ? target : findOnPath(target);

  if (process.platform === 'win32') {
    if (resolved && /\.(exe|com)$/i.test(resolved)) {
      return { cmd: resolved, args: cliArgs, shell: false, note: 'exe' };
    }
    if (resolved && /\.(cmd|bat)$/i.test(resolved)) {
      const js = readShimTarget(resolved);
      if (js) {
        return { cmd: findNode(), args: [js, ...cliArgs], shell: false, note: `shim->node (${path.basename(resolved)})` };
      }
    }
    throw fail();
  }

  if (!resolved) throw fail();
  return { cmd: resolved, args: cliArgs, shell: false, note: 'posix' };
}

/* ------------------------------------------------------------------ */
/* prompt 模板                                                         */
/* ------------------------------------------------------------------ */

export function buildPrompt(topic) {
  const t = String(topic || '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  return `/web-research-viz
调研主题：${t}
硬要求：
1) 按技能流程并行开多路子代理调研，笔记落在当前工作目录的 research/ 下。
2) 最终产物是单个静态 HTML 文件（内联 CSS 与 SVG，不依赖 JS 才能显示），直接写在当前工作目录根下，文件名用中文标题，不要放进 build/、output/、verify/ 等子目录。
3) 全部完成后，在输出的最后一行单独写：RESULT_HTML=<产物的相对路径>（有多页就写多行 RESULT_HTML=）。
4) 不要修改本工作目录以外的任何文件，不要对外发布。`;
}

/* ------------------------------------------------------------------ */
/* summary                                                             */
/* ------------------------------------------------------------------ */

function pickNumber(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const keys = ['records', 'totalRecords', 'total', 'count', 'items', 'n', 'sources', 'notes'];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (Array.isArray(v)) return v.length;
  }
  for (const v of Object.values(obj)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

async function buildSummary(runDir) {
  const parts = [];
  let routes = 0;
  try {
    const entries = await fsp.readdir(path.join(runDir, 'research'), { withFileTypes: true });
    routes = entries.filter((e) => !e.name.startsWith('.')).length;
  } catch {
    routes = 0;
  }

  let records = null;
  for (const rel of ['build/stats.json', 'stats.json', 'build/data.json']) {
    try {
      const obj = JSON.parse(await fsp.readFile(path.join(runDir, rel), 'utf8'));
      const n = pickNumber(obj) ?? pickNumber(obj && obj.stats);
      if (n !== null && n !== undefined) {
        records = n;
        break;
      }
    } catch {
      /* 读不到就下一个 */
    }
  }

  if (routes > 0) parts.push(`${routes}路调研`);
  if (records !== null && records !== undefined) parts.push(`${records}条记录`);
  return parts.join('、');
}

/* ------------------------------------------------------------------ */
/* worker                                                              */
/* ------------------------------------------------------------------ */

/** 单个调研子进程的时限（分钟），默认 180；超时会回收进程树并以 failed 收尾 */
function jobTimeoutMinutes() {
  const raw = Number(process.env.VIZ_JOB_TIMEOUT_MIN);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return 180;
}

/** 回收命令自身的时限：回收命令结束（或超时）之后才允许结算终态 */
const KILL_TIMEOUT_MS = 15000;

/**
 * 有界回收本次子进程树：Windows 用 taskkill /PID /T /F（自带时限），
 * 失败再退回 child.kill()。返回 { ok, error }：回收失败必须如实写进任务的 error。
 */
export async function killProcessTree(proc) {
  const pid = proc && proc.pid;
  let taskkillError = '';
  if (process.platform === 'win32' && pid) {
    const r = await new Promise((resolve) => {
      let killer = null;
      let timer = null;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(v);
      };
      try {
        killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
        });
      } catch (e) {
        finish({ ok: false, error: `taskkill 启动失败：${e && e.message ? e.message : e}` });
        return;
      }
      timer = setTimeout(() => {
        try {
          killer.kill();
        } catch {
          /* ignore */
        }
        finish({ ok: false, error: `taskkill 超过 ${KILL_TIMEOUT_MS}ms 未结束` });
      }, KILL_TIMEOUT_MS);
      killer.on('error', (e) => finish({ ok: false, error: `taskkill 执行失败：${e && e.message ? e.message : e}` }));
      killer.on('close', (code) =>
        finish(code === 0 ? { ok: true, error: '' } : { ok: false, error: `taskkill 退出码 ${code}` }),
      );
    });
    if (r.ok) return { ok: true, error: '' };
    taskkillError = r.error;
  }
  try {
    proc.kill();
  } catch (e) {
    return {
      ok: false,
      error: `${taskkillError ? `${taskkillError}；` : ''}child.kill() 失败：${e && e.message ? e.message : e}`,
    };
  }
  if (taskkillError) {
    // 进程树没被完整回收：如实报告，不能当成功
    return { ok: false, error: `${taskkillError}（已退回 child.kill()，只回收了直接子进程）` };
  }
  return { ok: true, error: '' };
}

/**
 * 启动队列执行器。
 * @param {{rootDir:string, getBaseUrl:()=>string|Promise<string>}} opts
 * @returns {{stop:()=>Promise<boolean>, tick:()=>Promise<void>, getLastLog:(id:string)=>string[]}}
 */
export function startWorker({ rootDir, getBaseUrl }) {
  const root = path.resolve(rootDir);
  let busy = false;
  let ticking = false;
  let stopped = false;
  let child = null;
  let timer = null;
  let kick = null;
  let killTimer = null;

  /** 终态补丁写盘失败时的内存待补写表：jobId -> { patch, tries } */
  const pendingFinal = new Map();
  let pendingTries = 0;
  let pendingNextTryAt = 0;
  const FINAL_RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000];
  const RECOVER_RETRY_MS = 5000;
  /** 待补写补丁的持久化位置：重启后先回放，再做「残留 running 标 failed」的整理 */
  const pendingFile = path.join(root, 'jobs', 'pending.json');

  /** 把内存里的待补写补丁同步落盘（原子写）；清空后删除该文件 */
  async function persistPendingFinals() {
    try {
      if (!pendingFinal.size) {
        try {
          await fsp.unlink(pendingFile);
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e;
        }
        return;
      }
      const entries = {};
      for (const [jobId, entry] of pendingFinal.entries()) {
        entries[jobId] = { patch: entry.patch, tries: entry.tries };
      }
      await writeJsonAtomic(pendingFile, { version: 1, savedAt: new Date().toISOString(), entries });
    } catch (e) {
      console.error(`[worker] 待补写终态落盘失败：${e && e.message ? e.message : e}`);
    }
  }

  /** 启动时先回放待补写补丁；回放成功或清空后删除该文件 */
  async function replayPendingFinals() {
    let txt;
    try {
      txt = await fsp.readFile(pendingFile, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return;
      throw e;
    }
    let obj = null;
    try {
      obj = JSON.parse(txt);
    } catch {
      console.error(`[worker] 待补写补丁文件已损坏，无法回放：${pendingFile}`);
      obj = null;
    }
    const entries = obj && obj.entries && typeof obj.entries === 'object' ? obj.entries : {};
    let replayed = 0;
    for (const jobId of Object.keys(entries)) {
      const entry = entries[jobId];
      if (!entry || !entry.patch || typeof entry.patch !== 'object') continue;
      await mutateState(root, (st) => {
        const j = st.jobs.find((x) => x && x.id === jobId);
        if (!j) return false;
        Object.assign(j, entry.patch);
        return true;
      });
      replayed += 1;
    }
    await fsp.unlink(pendingFile).catch(() => {});
    if (replayed) console.log(`[worker] 已回放 ${replayed} 条待补写终态`);
  }

  /** 启动恢复：残留的 running 任务标记为 failed，不自动重跑；失败要一直重试到成功 */
  let readyDone = false;
  async function ensureReady() {
    while (!readyDone && !stopped) {
      try {
        // 先回放待补写补丁，再整理残留 running，避免真实终态被通用中断原因覆盖
        await replayPendingFinals();
        await mutateState(root, (st) => {
          let changed = false;
          for (const j of st.jobs) {
            if (j && j.status === 'running') {
              j.status = 'failed';
              j.error = '服务重启导致中断，可重新提交';
              j.finishedAt = new Date().toISOString();
              changed = true;
            }
          }
          return changed;
        });
        readyDone = true;
        // 启动恢复也是一次状态变更：提交后重建入口页
        await rebuildIndexSafe(root);
      } catch (e) {
        console.error(`[worker] 启动时整理队列失败，将重试：${e && e.message ? e.message : e}`);
        await sleep(RECOVER_RETRY_MS);
      }
    }
  }

  /** 先把内存里待补写的终态写回；全部成功才返回 true（否则本轮不领新任务） */
  async function flushPendingFinals(force = false) {
    if (!pendingFinal.size) return true;
    if (!force && Date.now() < pendingNextTryAt) return false; // 退避中
    let allOk = true;
    for (const [jobId, entry] of [...pendingFinal.entries()]) {
      try {
        await mutateState(root, (st) => {
          const j = st.jobs.find((x) => x && x.id === jobId);
          if (!j) return false;
          Object.assign(j, entry.patch);
          return true;
        });
        pendingFinal.delete(jobId);
        await rebuildIndexSafe(root);
      } catch (e) {
        entry.tries += 1;
        allOk = false;
        console.error(
          `[worker] 补写任务 ${jobId} 终态失败（第 ${entry.tries} 次）：${e && e.message ? e.message : e}`,
        );
      }
    }
    await persistPendingFinals();
    if (!allOk) {
      pendingTries = Math.min(pendingTries + 1, FINAL_RETRY_DELAYS.length);
      pendingNextTryAt = Date.now() + FINAL_RETRY_DELAYS[pendingTries - 1];
      return false;
    }
    pendingTries = 0;
    pendingNextTryAt = 0;
    return true;
  }

  async function finishJob(jobId, patch) {
    try {
      await mutateState(root, (st) => {
        const j = st.jobs.find((x) => x && x.id === jobId);
        if (!j) return false;
        Object.assign(j, patch);
        return true;
      });
      pendingFinal.delete(jobId);
      // 状态提交后再重建一次入口页，避免无 JS 打开时任务快照永远滞后
      await rebuildIndexSafe(root);
      await persistPendingFinals();
    } catch (e) {
      // 写盘失败不能丢：存进内存 + 落盘到 jobs/pending.json，下一轮 tick 带退避补写
      const prev = pendingFinal.get(jobId);
      pendingFinal.set(jobId, { patch, tries: prev ? prev.tries + 1 : 1 });
      if (!pendingNextTryAt || Date.now() > pendingNextTryAt) {
        pendingTries = Math.min(pendingTries + 1, FINAL_RETRY_DELAYS.length);
        pendingNextTryAt = Date.now() + FINAL_RETRY_DELAYS[pendingTries - 1];
      }
      console.error(
        `[worker] 任务 ${jobId} 终态写入失败，已存入内存待补写：${e && e.message ? e.message : e}`,
      );
      await persistPendingFinals();
    }
  }

  async function runJob(job) {
    const runDir = path.join(root, 'runs', job.id);
    const logFile = path.join(root, 'jobs', `${job.id}.log`);
    await fsp.mkdir(runDir, { recursive: true });
    await fsp.mkdir(path.dirname(logFile), { recursive: true });

    const prompt = buildPrompt(job.topic);
    try {
      await fsp.writeFile(path.join(runDir, 'prompt.txt'), prompt, 'utf8');
    } catch {
      /* 留档失败不影响主流程 */
    }

    let spec;
    try {
      spec = resolveSpawn(process.env.VIZ_QODER_CMD || 'qodercn', [
        '-p',
        prompt,
        '--permission-mode',
        'bypass_permissions',
        '-w',
        runDir,
      ]);
    } catch (e) {
      await finishJob(job.id, {
        status: 'failed',
        error: e && e.message ? e.message : String(e),
        exitCode: null,
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    let logFailed = false;
    const logStream = createWriteStream(logFile, { flags: 'a' });
    // 立刻接管流错误：否则未处理的流错误会把服务进程带崩
    logStream.on('error', (err) => {
      if (!logFailed) {
        console.warn(`[worker] 任务 ${job.id} 日志写入失败：${err && err.message ? err.message : err}`);
      }
      logFailed = true;
    });
    const safeWrite = (chunk) => {
      if (logFailed) return;
      try {
        logStream.write(chunk);
      } catch (e) {
        logFailed = true;
        console.warn(`[worker] 任务 ${job.id} 日志写入异常：${e && e.message ? e.message : e}`);
      }
    };

    safeWrite(
      `\n=== [${job.id}] ${new Date().toISOString()} ===\n` +
        `命令：${spec.cmd} ${spec.args.map((a) => (a === prompt ? '<prompt>' : a)).join(' ')}\n` +
        `工作目录：${runDir}\n--- 输出 ---\n`,
    );

    const lines = []; // 合并后的最近日志（供 tail 与失败摘要）
    const outLines = []; // 仅 stdout（供 RESULT_HTML 与入库日志解析）
    const resultPaths = [];
    const pushTail = (line) => {
      lines.push(line);
      if (lines.length > TAIL_LINES) lines.shift();
    };

    /** 每个流各自一个解码器 + 各自的半行缓冲：另一条流插进来也不会拼坏这一条 */
    const makeStreamState = (onLine) => {
      const decoder = new StringDecoder('utf8');
      let partial = '';
      let flushed = false;
      return {
        feed(chunk) {
          partial += decoder.write(chunk);
          let idx;
          let pushed = false;
          while ((idx = partial.indexOf('\n')) >= 0) {
            const line = partial.slice(0, idx).replace(/\r$/, '');
            partial = partial.slice(idx + 1);
            pushTail(line);
            onLine(line);
            pushed = true;
          }
          if (pushed) rememberTail(job.id, lines); // 运行中也要能拿到最近 20 行
        },
        flush() {
          if (flushed) return;
          flushed = true;
          const rest = decoder.end();
          if (rest) partial += rest;
          if (partial) {
            const line = partial.replace(/\r$/, '');
            partial = '';
            pushTail(line);
            onLine(line);
          }
          rememberTail(job.id, lines);
        },
      };
    };

    // RESULT_HTML 只从 stdout 解析；stderr 只进日志
    const outState = makeStreamState((line) => {
      outLines.push(line);
      if (outLines.length > 5000) outLines.shift();
      const m = line.match(/^[ \t]*RESULT_HTML[ \t]*=[ \t]*(.+?)[ \t]*$/i);
      if (m) resultPaths.push(m[1]);
    });
    const errState = makeStreamState(() => {});
    const flushAll = () => {
      outState.flush();
      errState.flush();
    };

    const timeoutMin = jobTimeoutMinutes();
    const timeoutMs = timeoutMin * 60 * 1000;

    const outcome = await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let killPromise = null;
      let proc;
      const timeoutReason = `调研任务超过时限 ${timeoutMin} 分钟，已强制回收进程`;
      const timeoutOutcome = (k) => ({
        ok: false,
        code: null,
        signal: null,
        reason: timeoutReason,
        killError: k && k.ok ? '' : k && k.error ? k.error : '进程树回收失败',
      });
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        flushAll();
        resolve(value);
      };
      const settle = (value) => {
        if (settled) return;
        if (!timedOut) {
          finish(value);
          return;
        }
        // 超时路径：一律等进程树回收命令结束（或其自身超时）之后才结算，
        // 绝不在回收还没完成时就把任务写进终态
        if (killPromise) killPromise.then((k) => finish(timeoutOutcome(k)));
      };
      try {
        proc = spawn(spec.cmd, spec.args, {
          cwd: runDir,
          shell: false,
          windowsHide: true, // 绝不弹窗抢焦点
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (e) {
        settle({ ok: false, reason: `无法启动调研命令：${e.message}`, code: null });
        return;
      }
      child = proc;
      if (proc.stdout) proc.stdout.on('data', (d) => { safeWrite(d); outState.feed(d); });
      if (proc.stderr) proc.stderr.on('data', (d) => { safeWrite(d); errState.feed(d); });
      proc.on('error', (err) => {
        settle({ ok: false, reason: `无法启动调研命令：${err.message}`, code: null });
      });
      proc.on('close', (code, signal) => {
        settle({ ok: code === 0, code, signal, reason: null });
      });
      // 子进程时限：超时回收整棵进程树，避免一条卡死的任务把队列堵死
      killTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true; // 同步置位，先于任何后续事件
        killPromise = killProcessTree(proc).catch((e) => ({
          ok: false,
          error: `进程树回收异常：${e && e.message ? e.message : e}`,
        }));
        // 回收命令结束（或自身超时）后才结算终态
        killPromise.then((k) => finish(timeoutOutcome(k)));
      }, timeoutMs);
    });

    child = null;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      logStream.on('close', done);
      logStream.on('error', done);
      try {
        logStream.end(done);
      } catch (e) {
        logFailed = true;
        console.warn(`[worker] 任务 ${job.id} 日志流关闭失败：${e && e.message ? e.message : e}`);
        done();
      }
    });

    const lastLines = lines.slice(-ERROR_TAIL_LINES);
    const tailText = lastLines.length ? `\n最后 ${lastLines.length} 行日志：\n${lastLines.join('\n')}` : '';

    /** 收尾统一走这里：日志写失败要在 error 字段里留痕 */
    const finish = async (patch) => {
      const p = { ...patch };
      if (logFailed) {
        const base = p.error ? String(p.error) : '';
        p.error = base ? `${base}\n日志写入失败，详见控制台` : '日志写入失败，详见控制台';
      }
      await finishJob(job.id, p);
    };

    if (!outcome.ok) {
      let reason = outcome.reason
        ? outcome.reason
        : `调研进程异常退出（退出码 ${outcome.code}${outcome.signal ? `，信号 ${outcome.signal}` : ''}）`;
      // 进程树回收失败必须如实写进 error，不能还报成功
      if (outcome.killError) reason = `${reason}（进程树回收失败：${outcome.killError}）`;
      await finish({
        status: 'failed',
        error: `${reason}${tailText}`,
        exitCode: outcome.code === undefined ? null : outcome.code,
        finishedAt: new Date().toISOString(),
      });
      return;
    }

    let baseUrl = '';
    try {
      baseUrl = typeof getBaseUrl === 'function' ? await getBaseUrl() : '';
    } catch {
      baseUrl = '';
    }

    try {
      const items = await ingestRun({
        rootDir: root,
        runDir,
        jobId: job.id,
        baseUrl,
        resultPaths,
        logText: outLines.join('\n'),
        topic: job.topic,
      });
      if (!Array.isArray(items) || !items.length) {
        await finish({
          status: 'failed',
          error: `入库未产生任何条目${tailText}`,
          exitCode: outcome.code,
          finishedAt: new Date().toISOString(),
        });
        return;
      }
      const summary = await buildSummary(runDir);
      await finish({
        status: 'done',
        itemIds: items.map((it) => it.id),
        summary,
        error: '',
        exitCode: outcome.code,
        finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      await finish({
        status: 'failed',
        error: `入库失败：${e.message}${tailText}`,
        exitCode: outcome.code,
        finishedAt: new Date().toISOString(),
      });
    }
  }

  async function tick() {
    if (busy || ticking || stopped) return;
    ticking = true;
    try {
      await ensureReady();
      if (!readyDone || stopped) return;
      // 有待补写的终态时先补写，补写成功前不领新任务
      if (!(await flushPendingFinals())) return;

      const st = await readState(root);
      if (!st.jobs.some((j) => j && j.status === 'queued')) return;

      // 领取：直接拿已提交的任务对象，不再二次 readState（二次读取失败会让任务永远卡在 running）
      const claimed = await mutateState(root, (s) => {
        const j = s.jobs.find((x) => x && x.status === 'queued');
        if (!j) return null;
        j.status = 'running';
        j.startedAt = new Date().toISOString();
        j.error = '';
        return { ...j };
      });
      if (!claimed) return;

      busy = true;
      try {
        await rebuildIndexSafe(root); // 领取也是一次状态变更
        try {
          await runJob(claimed);
        } catch (e) {
          console.error(`[worker] 任务 ${claimed.id} 执行异常：${e.message}`);
          await finishJob(claimed.id, {
            status: 'failed',
            error: `内部错误：${e.message}`,
            finishedAt: new Date().toISOString(),
          });
        }
      } finally {
        busy = false;
      }
    } catch (e) {
      console.error(`[worker] 扫队列失败：${e && e.message ? e.message : e}`);
    } finally {
      ticking = false;
    }
  }

  timer = setInterval(() => {
    tick().catch(() => {});
  }, SCAN_INTERVAL_MS);
  kick = setTimeout(() => {
    tick().catch(() => {});
  }, 300);

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    if (kick) clearTimeout(kick);
    if (killTimer) clearTimeout(killTimer);
    timer = null;
    kick = null;
    killTimer = null;
    if (child) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    // 正常关闭：停止领取，并给待补写的终态一次有界补写机会（进程退出前尽量落盘）
    return Promise.race([
      flushPendingFinals(true).catch(() => false),
      sleep(2000).then(() => false),
    ]);
  }

  return { stop, tick, getLastLog };
}
