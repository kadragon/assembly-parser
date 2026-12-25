// The contract between the application server and the collector and summary processes it runs.
// The server half starts a worker in its own process group with an IPC channel and marks it with
// the server's pid; the worker half recognizes that mark and exits when the server goes away.
import { spawn } from 'node:child_process';
import { acquireLock, lockedBy } from './ownership.js';

const OWNER = 'ASSEMBLY_OWNER_PID';
// characters of a worker's output: enough for the longest stale report (see rebuild.js)
const KEPT_OUTPUT = 50_000;
const KILL_AFTER_MS = 1500;

/**
 * Run a worker script under this server. `onExit` is called once with { code, error, output,
 * stopped }: `error` when the process could not run, `output` the end of what it printed, and
 * `stopped` whether stop() was called. Returns { pid, stop }; stop() resolves after `onExit`, once
 * the worker's whole process group has been killed.
 */
export function startWorker(script, args, onExit) {
  const child = spawn(process.execPath, [script, ...args], {
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, [OWNER]: String(process.pid) },
  });
  let output = '';
  // decoded by the stream, so a character split between two chunks survives
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (data) => {
      output = (output + data).slice(-KEPT_OUTPUT);
    });
  let stopped = false;
  let done = false;
  const finished = new Promise((resolve) => {
    const finish = (code, error) => {
      if (done) return;
      done = true;
      onExit({ code, error, output, stopped });
      resolve();
    };
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code));
  });

  async function stop() {
    if (!child.pid) return finished;
    stopped = true;
    let exited = false;
    const send = (pid, sig) => {
      try {
        process.kill(pid, sig);
      } catch (error) {
        if (error.code === 'ESRCH') return;
        // macOS answers EPERM for a group whose processes are all dying. Until the worker is known
        // to have exited, signal it alone: a live one that refuses is still an error.
        if (error.code !== 'EPERM' || pid > 0) throw error;
        if (!exited) send(child.pid, sig);
      }
    };
    const signal = (sig) => {
      if (process.platform === 'win32') child.kill(sig);
      else send(-child.pid, sig);
    };
    signal('SIGTERM');
    const timer = setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS);
    await finished;
    exited = true;
    clearTimeout(timer);
    // Descendants may outlive the direct child; kill the remaining process group.
    signal('SIGKILL');
  }
  return { pid: child.pid, stop };
}

/** Whether this process is a worker of a running server, not one started from a terminal. */
export const underServer = () =>
  Boolean(process.connected) && process.env[OWNER] === String(process.ppid);

/** Take a session's lock for this worker, unless the server that started it already holds it. */
export function workerLock(dir, role) {
  if (underServer() && lockedBy(dir, role, process.ppid)) return () => {};
  return acquireLock(dir, role);
}

/**
 * Exit cleanly, after `cleanup`, on a signal or when the server goes away. Returns a function for
 * a worker that has finished its work: it lets go of the server, whose IPC channel would otherwise
 * keep the process alive.
 */
export function exitWhenStopped(cleanup) {
  const shutdown = () => {
    cleanup();
    process.exit(0);
  };
  for (const event of ['SIGTERM', 'SIGINT', 'disconnect']) process.on(event, shutdown);
  return () => {
    if (!process.connected) return;
    process.removeListener('disconnect', shutdown);
    process.disconnect();
  };
}
