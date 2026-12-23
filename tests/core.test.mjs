import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveSpawn, enqueueJob, readState, startWorker, buildPrompt } from '../server/worker.mjs';
import { ingestRun } from '../server/ingest.mjs';
import { getPort } from '../server/port.mjs';
import { zipDir } from '../server/zip.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'viz-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'catalog.json'), '{"items":[]}');
  return root;
}

function env(t, key, value) {
  const saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  process.env[key] = value;
}

const windows = process.platform === 'win32';
test('默认入口、旧命令和转发脚本均保留原始参数', { skip: !windows }, async t => {
  const root = await fixture(t);
  env(t, 'PATH', root);
  env(t, 'USERPROFILE', root);
  const wrapper = path.join(root, 'alias.cmd');
  const js = path.join(root, 'cli file.js');
  await writeFile(wrapper, 'powershell -File "%~dp0qodercn-dispatcher.ps1" %*');
  await writeFile(js, '');
  await writeFile(path.join(root, 'qoderclicn.cmd'), '"%_prog%" "%dp0%\\cli file.js" %*');
  env(t, 'QODERCN_CLI_BIN', wrapper);
  const args = ['-p', 'hi\n"%PATH%" & | ^'];
  for (const command of ['', 'qodercn', 'qoderclicn', wrapper]) {
    const spec = resolveSpawn(command, args);
    assert.equal(spec.cmd, process.execPath);
    assert.equal(spec.shell, false);
    assert.deepEqual(spec.args, [js, ...args]);
  }
  process.env.QODERCN_CLI_BIN = process.execPath;
  assert.deepEqual(resolveSpawn('qodercn', args).args, args);
  assert.deepEqual(resolveSpawn('', args).args, [js, ...args]);
  process.env.QODERCN_CLI_BIN = wrapper;
  process.env.PATH = '';
  assert.throws(() => resolveSpawn(wrapper), /无法安全解析/);
  const bin = path.join(root, '.qoder-cn', 'bin', 'qoderclicn', 'qoderclicn.exe');
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(bin, '');
  assert.equal(resolveSpawn('').cmd, bin);
});

test('拒绝不存在的程序、无入口的包装脚本和命令解释器', async t => {
  const root = await fixture(t);
  const bad = path.join(root, 'bad.cmd');
  await writeFile(bad, 'echo "%~dp0ignored.js"');
  await writeFile(path.join(root, 'ignored.js'), '');
  for (const cmd of ['nonexistent-cmd-xyz', path.join(root, 'missing.exe'), bad, 'cmd.exe']) {
    assert.throws(() => resolveSpawn(cmd, []), /无法安全解析调研命令/);
  }
});

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('等待条件超时');
}

test('模拟CLI接收多行主题，进程失败后任务退出运行态', async t => {
  const root = await fixture(t);
  const cli = path.join(root, 'stub.mjs');
  await writeFile(cli, "import {writeFileSync} from 'node:fs';writeFileSync('args.json',JSON.stringify(process.argv.slice(2)));process.exitCode=7;");
  env(t, 'VIZ_QODER_CMD', cli);
  const topic = '主题\n中文 & "%PATH%"';
  const job = await enqueueJob(root, topic);
  const worker = startWorker({ rootDir: root });
  try {
    await worker.tick();
    const result = await waitFor(async () => {
      const [j] = (await readState(root)).jobs;
      return j && j.status === 'failed' ? j : null;
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.exitCode, 7);
    const run = path.join(root, job.runDir);
    const args = JSON.parse(await readFile(path.join(run, 'args.json'), 'utf8'));
    assert.deepEqual(args.slice(0, 2), ['-p', buildPrompt(topic)]);
    assert.deepEqual(args.slice(-2), ['-w', run]);
  } finally {
    await worker.stop();
  }
});

test('多个任务同时并行启动并各自完成收尾', async t => {
  const root = await fixture(t);
  const barrier = path.join(root, 'go.flag');
  const cli = path.join(root, 'parallel-stub.mjs');
  await writeFile(
    cli,
    `import {existsSync, writeFileSync} from 'node:fs';
writeFileSync('started.flag', String(process.pid));
const deadline = Date.now() + 8000;
while (!existsSync(${JSON.stringify(barrier)}) && Date.now() < deadline) {
  await new Promise(r => setTimeout(r, 25));
}
if (!existsSync(${JSON.stringify(barrier)})) { process.exitCode = 9; }
else {
  writeFileSync('page.html', '<title>Parallel</title>');
  console.log('RESULT_HTML=page.html');
}`,
  );
  env(t, 'VIZ_QODER_CMD', cli);
  const jobs = [];
  for (let i = 0; i < 3; i++) jobs.push(await enqueueJob(root, `并行主题-${i}`));
  const worker = startWorker({
    rootDir: root,
    ingestDeps: {
      async makeThumb({ outRel }) {
        await writeFile(path.join(root, outRel), 'stub');
        return { outRel, tone: 'light' };
      },
      writeIndex() {},
    },
  });
  try {
    await worker.tick();
    await waitFor(async () => {
      for (const j of jobs) {
        try {
          await readFile(path.join(root, j.runDir, 'started.flag'), 'utf8');
        } catch {
          return false;
        }
      }
      return true;
    });
    assert.equal(worker.childCount, 3);
    await writeFile(barrier, 'ok');
    const finalJobs = await waitFor(async () => {
      const list = (await readState(root)).jobs;
      return list.length === 3 && list.every(j => j.status === 'done') ? list : null;
    });
    assert.equal(finalJobs.length, 3);
    assert.equal(worker.childCount, 0);
  } finally {
    await worker.stop();
  }
});

test('任务终态补丁损坏时保留原文件内容', async t => {
  const root = await fixture(t);
  const dir = path.join(root, 'jobs');
  await mkdir(dir);
  await writeFile(path.join(dir, 'pending.json'), '{"entries":');
  const worker = startWorker({ rootDir: root });
  try {
    await worker.tick();
    const backup = (await readdir(dir)).find(f => f.endsWith('.corrupt'));
    assert.ok(backup);
    assert.equal(await readFile(path.join(dir, backup), 'utf8'), '{"entries":');
  } finally {
    await worker.stop();
  }
});

test('并发入队保留所有任务和页面快照', async t => {
  const root = await fixture(t);
  await Promise.all(Array.from({ length: 5 }, () => enqueueJob(root, '同一主题')));
  const { jobs } = await readState(root);
  assert.equal(new Set(jobs.map(j => j.id)).size, 5);
  const html = await readFile(path.join(root, 'index.html'), 'utf8');
  assert.equal(html.match(/data-status="queued"/g).length, 5);
});

test('并发入库分配不同编号，保留同名历史页面', async t => {
  const root = await fixture(t);
  const runDir = path.join(root, 'runs', 'sample');
  await mkdir(runDir, { recursive: true });
  await mkdir(path.join(root, 'pages'));
  const old = path.join(root, 'pages', '01-demo.html');
  await writeFile(old, 'old');
  await writeFile(path.join(runDir, 'new.html'), '<title>Demo</title>');
  const deps = {
    async makeThumb({ outRel }) {
      await writeFile(path.join(root, outRel), 'stub');
      return { outRel, tone: 'light' };
    },
    writeIndex() {},
  };
  await Promise.all([1, 2].map(() => ingestRun({ rootDir: root, runDir, deps })));
  assert.equal(await readFile(old, 'utf8'), 'old');
  const { items } = JSON.parse(await readFile(path.join(root, 'catalog.json'), 'utf8'));
  assert.deepEqual(items.map(i => i.id).sort(), ['02-demo', '03-demo']);
});

test('端口优先级及范围校验', t => {
  env(t, 'VIZ_PORT', '');
  env(t, 'PORT', '5432');
  assert.equal(getPort(), 5432);
  process.env.VIZ_PORT = '5433';
  assert.equal(getPort(), 5433);
  for (const raw of ['-1', '0', '4320abc', '65536']) {
    process.env.VIZ_PORT = raw;
    assert.throws(() => getPort(), /端口/);
  }
});

test('异常退出但目录根已有完整HTML时自动补录入库', async t => {
  const root = await fixture(t);
  const cli = path.join(root, 'crash-after-html.mjs');
  await writeFile(
    cli,
    `import {writeFileSync} from 'node:fs';
const body = '<!doctype html><html><head><title>Recovered</title></head><body>' + 'x'.repeat(18000) + '</body></html>';
writeFileSync('成品报告.html', body);
process.exitCode = 3221226505;`,
  );
  env(t, 'VIZ_QODER_CMD', cli);
  await enqueueJob(root, '崩溃前已写出成品');
  const worker = startWorker({
    rootDir: root,
    ingestDeps: {
      async makeThumb({ outRel }) {
        await writeFile(path.join(root, outRel), 'stub');
        return { outRel, tone: 'light' };
      },
      writeIndex() {},
    },
  });
  try {
    await worker.tick();
    const result = await waitFor(async () => {
      const [j] = (await readState(root)).jobs;
      return j && j.status === 'done' ? j : null;
    });
    assert.equal(result.itemIds.length, 1);
    assert.match(result.summary, /已自动补录成品HTML/);
  } finally {
    await worker.stop();
  }
});

test('下载包排除仓库元数据、临时文件和审阅记录', async t => {
  const root = await fixture(t);
  const hidden = ['.git/HEAD', 'docs/reviews/review-old.md', 'jobs/state.json', '.index.html.1.tmp'];
  for (const rel of hidden) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'test');
  }
  const zip = await zipDir(root);
  assert.ok(zip.includes('catalog.json'));
  for (const rel of hidden) assert.ok(!zip.includes(rel), rel);
});
