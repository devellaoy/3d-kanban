// The runner with Node scripts (.mjs), which run the same on every platform, and the Windows branches of the process code
// forced on whatever platform the tests run on (the spawn itself is native; only the choice of command and of kill is Windows').
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EnvManifest } from '../src/shared/kanban/env.js';
import { EnvRunner } from '../src/server/kanban/integrations/env/runner.js';
import { startScript } from '../src/server/kanban/integrations/env/proc.js';
import { allocateSlot, readLog, type ScriptSet } from '../src/server/kanban/integrations/env/store.js';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid: number) => {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((x) => setTimeout(x, 30));
  return !alive(pid);
};
/** Ends a process (and its group, when it has one) whatever happens, so a failing test leaves nothing running. */
const reap = (pid: number) => {
  for (const p of [-pid, pid]) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      // gone already
    }
  }
};

const HOLD = `setInterval(() => {}, 1000);`;
const SCRIPTS: Record<string, string> = {
  'setup.mjs': `import fs from 'node:fs'; fs.appendFileSync(process.env.MARKS, 'setup:' + process.env.OFFICE_TASK_ID + '\\n');`,
  'cleanup.mjs': `import fs from 'node:fs'; fs.appendFileSync(process.env.MARKS, 'cleanup\\n');`,
  // Starts a child of its own that outlives the script unless the whole tree is ended.
  'tree.mjs': `import { spawn } from 'node:child_process'; import fs from 'node:fs';
const c = spawn(process.execPath, ['-e', ${JSON.stringify(HOLD)}], { stdio: 'ignore' });
fs.writeFileSync(process.env.CHILD_PID, String(c.pid));
console.log('tree up'); ${HOLD}`,
  'hold.mjs': `console.log('hold up'); ${HOLD}`,
  'old.sh': `#!/bin/sh\nexit 0\n`,
};

function rig(t: { after(fn: () => void): void }, opts: { platform?: NodeJS.Platform; kill?: ConstructorParameters<typeof EnvRunner>[0]['kill']; killGraceMs?: number } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'env-node-'));
  const filesDir = path.join(root, 'files');
  const dir = path.join(root, 'scripts');
  const work = path.join(root, 'work');
  mkdirSync(dir, { recursive: true });
  mkdirSync(work);
  for (const [name, body] of Object.entries(SCRIPTS)) writeFileSync(path.join(dir, name), body);
  const marks = path.join(root, 'marks');
  const childPid = path.join(root, 'child.pid');
  writeFileSync(marks, '');
  const manifest: EnvManifest = {
    version: 1,
    scripts: [
      { id: 'setup', kind: 'setup', file: 'setup.mjs', label: 'Set up' },
      { id: 'tree', kind: 'start', file: 'tree.mjs', label: 'Tree', ready: { log: 'tree up', timeoutSec: 20 } },
      { id: 'hold', kind: 'start', file: 'hold.mjs', label: 'Hold', ready: { log: 'hold up', timeoutSec: 20 } },
      { id: 'cleanup', kind: 'cleanup', file: 'cleanup.mjs', label: 'Clean up' },
      { id: 'old', kind: 'setup', file: 'old.sh', label: 'Old' },
    ],
  };
  const set: ScriptSet = { manifest, dir };
  allocateSlot(filesDir, 1);
  const base = { PATH: process.env.PATH ?? '', MARKS: marks, CHILD_PID: childPid, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const runner = new EnvRunner({ filesDir, baseEnv: () => base, onChange: () => {}, aliveMs: 50, killGraceMs: 300, ...opts });
  t.after(() => {
    runner.stopEverything();
    try {
      reap(Number(readFileSync(childPid, 'utf8')));
    } catch {
      // there was no child
    }
    rmSync(root, { recursive: true, force: true });
  });
  const run = (script: string) => runner.run({ taskId: 1, script, set, workspace: work, params: { OFFICE_TASK_ID: '1' } });
  return { runner, run, marks, childPid, wait: (script: string, st: Parameters<EnvRunner['waitFor']>[2]) => runner.waitFor(1, script, st, 8000), log: (script: string) => readLog(filesDir, 1, script, 0).text };
}

test('Node scripts run: a setup, then a cleanup', async (t) => {
  const r = rig(t);
  r.run('setup');
  assert.equal((await r.wait('setup', ['ok', 'failed'])).status, 'ok');
  r.run('cleanup');
  assert.equal((await r.wait('cleanup', ['ok', 'failed'])).status, 'ok');
  assert.deepEqual(readFileSync(r.marks, 'utf8').split('\n').filter(Boolean), ['setup:1', 'cleanup']);
});

test('a start script that starts a child is ready, and stopping it ends the script and the child', async (t) => {
  const r = rig(t);
  r.run('tree');
  assert.equal((await r.wait('tree', ['ready', 'failed'])).status, 'ready');
  const pid = r.runner.lastRun(1, 'tree')!.pid!;
  const child = Number(readFileSync(r.childPid, 'utf8'));
  assert.ok(alive(pid) && alive(child));
  r.runner.stop(1, 'tree');
  assert.equal((await r.wait('tree', ['stopped', 'failed'])).status, 'stopped');
  assert.ok(await gone(pid), 'the script is gone');
  assert.ok(await gone(child), 'the child went with it');
});

test('on Windows a script that is not a Node script is refused, with nothing started', async (t) => {
  const r = rig(t, { platform: 'win32' });
  r.run('old');
  assert.equal((await r.wait('old', ['failed', 'ok'])).status, 'failed');
  assert.match(r.log('old'), /on Windows a script must be a Node script \(\.mjs, \.cjs or \.js\)/);
  assert.equal(r.runner.lastRun(1, 'old')?.pid, undefined);
});

test('on Windows a stop is taskkill of the tree, in the sync form at shutdown, and never of a process that has ended', async (t) => {
  const calls: { args: string[]; sync: boolean }[] = [];
  // The injected runner really ends the process, so nothing is left running.
  const kill = (args: string[], sync: boolean, _failed: (why: string) => void) => {
    calls.push({ args, sync });
    reap(Number(args[1]));
  };
  const r = rig(t, { platform: 'win32', kill });
  r.run('hold');
  assert.equal((await r.wait('hold', ['ready', 'failed'])).status, 'ready');
  const pid = r.runner.lastRun(1, 'hold')!.pid!;
  r.runner.stop(1, 'hold');
  assert.equal((await r.wait('hold', ['stopped', 'failed'])).status, 'stopped');
  assert.ok(await gone(pid));
  assert.deepEqual(calls, [{ args: ['/pid', String(pid), '/T', '/F'], sync: false }], 'one kill: the grace-period one found the process gone');
  // Shutdown: synchronous.
  r.run('hold');
  assert.equal((await r.wait('hold', ['ready', 'failed'])).status, 'ready');
  const pid2 = r.runner.lastRun(1, 'hold')!.pid!;
  r.runner.stopEverything();
  assert.deepEqual(calls[1], { args: ['/pid', String(pid2), '/T', '/F'], sync: true });
  assert.ok(await gone(pid2));
  // A process that has ended is not killed (its pid may be someone else's by now).
  const before = calls.length;
  let ended: (() => void) | undefined;
  const done = new Promise<void>((res) => (ended = res));
  const proc = startScript({ file: path.join(path.dirname(r.childPid), 'scripts', 'setup.mjs'), cwd: os.tmpdir(), env: { MARKS: path.join(os.tmpdir(), `env-node-${process.pid}-m`) }, drainMs: 50, platform: 'win32', kill, onOutput: () => {}, onReady: () => {}, onEnd: () => ended!() });
  await done;
  assert.equal(proc.running(), false);
  proc.signal('SIGKILL');
  proc.signal('SIGKILL', { sync: true });
  assert.equal(calls.length, before);
  rmSync(path.join(os.tmpdir(), `env-node-${process.pid}-m`), { force: true });
});

test('on Windows a taskkill that fails is told in the log and the script and its child both stay; a new stop request tries again and ends them', async (t) => {
  const calls: string[][] = [];
  let r!: ReturnType<typeof rig>;
  // The first taskkill fails and ends nothing; the second really ends the tree (the script and the child it started).
  const kill = (args: string[], _sync: boolean, failed: (why: string) => void) => {
    calls.push(args);
    if (calls.length === 1) return failed('taskkill exited with 1');
    reap(Number(readFileSync(r.childPid, 'utf8')));
    reap(Number(args[1]));
  };
  r = rig(t, { platform: 'win32', kill, killGraceMs: 60_000 });
  r.run('tree');
  assert.equal((await r.wait('tree', ['ready', 'failed'])).status, 'ready');
  const pid = r.runner.lastRun(1, 'tree')!.pid!;
  const child = Number(readFileSync(r.childPid, 'utf8'));
  t.after(() => [pid, child].forEach(reap));
  r.runner.stop(1, 'tree');
  assert.equal(calls.length, 1);
  assert.match(r.log('tree'), /\[office\] stopping the process tree failed \(taskkill exited with 1\): it is still running/);
  // The root is not ended alone: it is what a later taskkill finds the app by.
  await new Promise((x) => setTimeout(x, 100));
  assert.ok(alive(pid) && alive(child), 'a failed stop leaves the script and its child');
  assert.equal(r.runner.state(1, 'tree').status, 'ready');
  r.runner.stop(1, 'tree');
  assert.equal(calls.length, 2, 'the second request called taskkill again');
  assert.equal((await r.wait('tree', ['stopped', 'failed'])).status, 'stopped');
  assert.ok((await gone(pid)) && (await gone(child)));
});
