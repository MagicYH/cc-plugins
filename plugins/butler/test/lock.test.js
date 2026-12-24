import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { withLock } from '../lib/lock.js';

const LOCK_URL = new URL('../lib/lock.js', import.meta.url).href;
const lockPath = () => join(mkdtempSync(join(tmpdir(), 'butler-lock-')), 'write.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个子进程执行 body（可用 withLock、path、fs、sleep），返回子进程。 */
function child(path, body) {
  const code = `
    import { withLock } from ${JSON.stringify(LOCK_URL)};
    import fs from 'node:fs';
    const path = ${JSON.stringify(path)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    ${body}`;
  return spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
}

/** 和本进程同一台机器、同一进程命名空间的标记；FOREIGN 是别的沙盒的。 */
const LOCAL = { host: hostname(), ns: existsSync('/proc/self/ns/pid') ? readlinkSync('/proc/self/ns/pid') : '' };
const FOREIGN = { ...LOCAL, ns: 'pid:[1]' };

/** 一个已经退出的进程号。 */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

/** 每个子进程在锁里对计数文件做 20 次「读 → 等 → 写」，没有互斥就会丢更新。 */
async function contend(path, processes, options = '{}') {
  const counter = `${path}.count`;
  writeFileSync(counter, '0');
  const body = `for (let i = 0; i < 20; i++) await withLock(path, async () => {
    const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
    await sleep(1);
    fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
  }, ${options});`;
  const codes = await Promise.all(Array.from({ length: processes }, async () => (await once(child(path, body), 'exit'))[0]));
  assert.deepEqual(codes, Array(processes).fill(0));
  assert.equal(Number(readFileSync(counter, 'utf8')), processes * 20);
}

test('两个子进程抢同一把锁：互斥，结束后不留锁文件', async () => {
  const path = lockPath();
  await contend(path, 2);
  assert.deepEqual(readdirSync(join(path, '..')), ['write.lock.count']);
});

test('持有者被杀后，多个等待者同时接管仍然互斥', async () => {
  const path = lockPath();
  const holder = child(path, `await withLock(path, async () => { console.log('held'); await sleep(60000); });`);
  await once(holder.stdout, 'data');
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  assert.ok(existsSync(path));
  await contend(path, 6);
});

test('接管者自己也中途退出时，可以接着接管', async () => {
  const path = lockPath();
  writeFileSync(path, JSON.stringify({ ...LOCAL, pid: deadPid(), token: 'aaa', at: Date.now() }));
  writeFileSync(`${path}.aaa.takeover`, JSON.stringify({ ...LOCAL, pid: deadPid(), token: 'bbb', at: Date.now() }));
  assert.equal(await withLock(path, () => 'ok', { timeoutMs: 2000 }), 'ok');
  assert.deepEqual(readdirSync(join(path, '..')), []);
});

test('进程号被后来的程序复用时，视为持有者已退出', async () => {
  const path = lockPath();
  const other = spawn('sleep', ['30']);
  try {
    writeFileSync(path, JSON.stringify({ ...LOCAL, pid: other.pid, token: 'aaa', at: Date.now() - 3600_000 }));
    assert.equal(await withLock(path, () => 'ok', { timeoutMs: 5000 }), 'ok');
  } finally {
    other.kill();
  }
});

test('持有者还活着时等到超时，报 lock_timeout，不动对方的锁', async () => {
  const path = lockPath();
  const holder = child(path, `await withLock(path, async () => { console.log('held'); await sleep(60000); });`);
  await once(holder.stdout, 'data');
  try {
    await assert.rejects(withLock(path, () => {}, { timeoutMs: 200 }), { code: 'lock_timeout' });
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, holder.pid);
  } finally {
    holder.kill('SIGKILL');
  }
});

test('同一调用链可重入；同进程的两个独立任务仍互斥；抛错会释放', async () => {
  const path = lockPath();
  assert.equal(await withLock(path, () => withLock(path, async () => 'inner')), 'inner');

  let inside = 0;
  const task = () => withLock(path, async () => {
    inside++;
    assert.equal(inside, 1);
    await sleep(20);
    inside--;
  });
  await Promise.all([task(), task(), task()]);

  await assert.rejects(withLock(path, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(path), false);
});

test('锁记录主机名和进程命名空间', async () => {
  const path = lockPath();
  await withLock(path, () => {
    const { host, ns, pid } = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual({ host, ns, pid }, { ...LOCAL, pid: process.pid });
  });
});

test('持有者在别的进程命名空间：进程号查不到也不抢，心跳停了才接管', async () => {
  const path = lockPath();
  // 子进程拿到锁后，把锁改成别的沙盒写的样子（进程号在这边查不到），心跳照常
  const holder = child(path, `await withLock(path, async () => {
    fs.writeFileSync(path, JSON.stringify({ ...JSON.parse(fs.readFileSync(path, 'utf8')), ns: 'pid:[1]', pid: ${deadPid()} }));
    console.log('held');
    await sleep(60000);
  }, { heartbeatMs: 50 });`);
  await once(holder.stdout, 'data');
  await assert.rejects(withLock(path, () => {}, { timeoutMs: 1500, staleMs: 600 }), { code: 'lock_timeout' });
  assert.ok(existsSync(path));
  holder.kill('SIGKILL');
  await once(holder, 'exit');
  const start = Date.now();
  assert.equal(await withLock(path, () => 'ok', { timeoutMs: 5000, staleMs: 600 }), 'ok');
  assert.ok(Date.now() - start >= 500);
  assert.deepEqual(readdirSync(join(path, '..')), []);
});

test('别的命名空间的持有者和接管者都死了：多个等待者同时接管仍然互斥', async () => {
  const path = lockPath();
  writeFileSync(path, JSON.stringify({ ...FOREIGN, pid: 1, token: 'aaa', at: Date.now() }));
  writeFileSync(`${path}.aaa.takeover`, JSON.stringify({ ...FOREIGN, pid: 1, token: 'bbb', at: Date.now() }));
  await contend(path, 6, '{ staleMs: 300 }');
});
