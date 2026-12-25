import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireLock, alive } from '../src/ownership.js';
import { startWorker } from '../src/worker.js';

const MODULE = JSON.stringify(new URL('../src/worker.js', import.meta.url).href);
const OWNERSHIP = JSON.stringify(new URL('../src/ownership.js', import.meta.url).href);

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, name);
  const script = (source, name = 'worker.mjs') => {
    fs.writeFileSync(file(name), source);
    return file(name);
  };
  return { root, file, script };
}

async function until(fn) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('condition not reached');
}

test('a worker reports its exit code and the end of its output once', async (t) => {
  const { script } = setup(t);
  const source = "console.error('x'.repeat(60000)); console.error('끝'); process.exitCode = 3;";
  const exits = [];
  await new Promise((resolve) => {
    startWorker(script(source), [], (exit) => {
      exits.push(exit);
      resolve();
    });
  });
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 3);
  assert.equal(exits[0].stopped, false);
  assert.equal(exits[0].output.length, 50_000);
  assert.ok(exits[0].output.endsWith('x\n끝\n'));
});

// Windows has no process groups: only the worker itself is stopped there
const noGroups = process.platform === 'win32' && 'no process groups';
test('stop outlasts a worker that ignores signals and takes its descendants down', {
  skip: noGroups,
}, async (t) => {
  const { file, script } = setup(t);
  const source = `import { spawn } from 'node:child_process';
import fs from 'node:fs';
process.on('SIGTERM', () => {});
const idle = "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)";
const child = spawn(process.execPath, ['-e', idle], { stdio: 'ignore' });
fs.writeFileSync(process.argv[2] + '.tmp', String(child.pid));
fs.renameSync(process.argv[2] + '.tmp', process.argv[2]);
setInterval(() => {}, 1000);`;
  let exit;
  const worker = startWorker(script(source), [file('pid')], (result) => {
    exit = result;
  });
  await until(() => fs.existsSync(file('pid')));
  const descendant = Number(fs.readFileSync(file('pid'), 'utf8'));
  t.after(() => {
    if (alive(descendant)) process.kill(descendant, 'SIGKILL');
  });
  await worker.stop();
  assert.equal(exit.stopped, true, 'onExit runs before stop resolves');
  await until(() => !alive(worker.pid) && !alive(descendant));
});

// Reports whether it runs under a server, takes the lock, and notes its cleanup.
const WORKER = `import fs from 'node:fs';
import { exitWhenStopped, underServer, workerLock } from ${MODULE};
const dir = process.argv[2];
const release = workerLock(dir, 'collector');
process.on('exit', release);
const done = exitWhenStopped(() => fs.writeFileSync(dir + '/cleaned', ''));
fs.writeFileSync(dir + '/ready.tmp', JSON.stringify({ pid: process.pid, owned: underServer() }));
fs.renameSync(dir + '/ready.tmp', dir + '/ready');
if (process.argv[3] === 'once') done();
else setInterval(() => {}, 1000);`;

test('a worker shares the lock its server holds, and lets go of the server when it is done', async (t) => {
  const { root, file, script } = setup(t);
  const release = acquireLock(root, 'collector');
  const { code, output } = await new Promise((resolve) => {
    startWorker(script(WORKER), [root, 'once'], resolve);
  });
  assert.equal(code, 0, output);
  assert.equal(JSON.parse(fs.readFileSync(file('ready'), 'utf8')).owned, true);
  assert.equal(fs.existsSync(file('cleaned')), false, 'finishing is not being stopped');
  assert.ok(fs.existsSync(file('.collector.lock')), 'the lock stays with the server');
  release();
});

test('a worker started from a terminal takes its own lock and is not under a server', async (t) => {
  const { root, file, script } = setup(t);
  const child = spawn(process.execPath, [script(WORKER), root], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await until(() => fs.existsSync(file('ready')));
  assert.equal(JSON.parse(fs.readFileSync(file('ready'), 'utf8')).owned, false);
  assert.throws(() => acquireLock(root, 'collector'), /already owned/);
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
  assert.ok(fs.existsSync(file('cleaned')));
  assert.equal(fs.existsSync(file('.collector.lock')), false);
});

test('a worker cleans up and exits when its server is killed', async (t) => {
  const { root, file, script } = setup(t);
  const server = script(
    `import { startWorker } from ${MODULE};
import { acquireLock } from ${OWNERSHIP};
acquireLock(${JSON.stringify(root)}, 'collector');
startWorker(${JSON.stringify(script(WORKER))}, [${JSON.stringify(root)}], () => {});`,
    'server.mjs',
  );
  const child = spawn(process.execPath, [server], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await until(() => fs.existsSync(file('ready')));
  const { pid } = JSON.parse(fs.readFileSync(file('ready'), 'utf8'));
  child.kill('SIGKILL');
  await until(() => !alive(pid));
  assert.ok(fs.existsSync(file('cleaned')));
});
