import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EnvManifest, EnvScript } from '../src/shared/kanban/env.js';
import { EnvRunner } from '../src/server/kanban/integrations/env/runner.js';
import { allocateSlot, contentHash, readLog, readTaskState, updateTaskState, type ScriptSet } from '../src/server/kanban/integrations/env/store.js';

/** A task environment with the given scripts (id -> [manifest entry, shell body]); the runner is stopped with the test. */
function rig(t: { after(fn: () => void): void }, scripts: Record<string, [Omit<EnvScript, 'id' | 'file' | 'label'>, string]>, opts: { runTimeoutMs?: number; killGraceMs?: number } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'env-runner-'));
  const filesDir = path.join(root, 'files');
  const dir = path.join(root, 'scripts');
  const work = path.join(root, 'work');
  mkdirSync(dir, { recursive: true });
  mkdirSync(work);
  const manifest: EnvManifest = { version: 1, scripts: [] };
  for (const [id, [entry, body]] of Object.entries(scripts)) {
    manifest.scripts.push({ id, file: `${id}.sh`, label: id, ...entry });
    writeFileSync(path.join(dir, `${id}.sh`), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(dir, `${id}.sh`), 0o755);
  }
  const set: ScriptSet = { manifest, dir };
  allocateSlot(filesDir, 1);
  const changes: number[] = [];
  const runner = new EnvRunner({ filesDir, baseEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }), onChange: (id) => void changes.push(id), aliveMs: 50, ...opts });
  t.after(() => {
    runner.stopEverything();
    rmSync(root, { recursive: true, force: true });
  });
  const run = (script: string, params: Record<string, string> = {}, workspace = work) => runner.run({ taskId: 1, script, set, workspace, params });
  const log = (script: string) => readLog(filesDir, 1, script, 0).text;
  return { runner, run, log, set, filesDir, work, root, changes, wait: (script: string, st: Parameters<EnvRunner['waitFor']>[2], ms = 5000) => runner.waitFor(1, script, st, ms) };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a setup runs to its end: exit code, log, the variables and the workspace it ran in', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'echo "key=$OFFICE_TASK_KEY slot=$OFFICE_ENV_SLOT"; pwd'], bad: [{ kind: 'setup' }, 'echo oops >&2; exit 3'] });
  assert.equal((r.run('setup', { OFFICE_TASK_KEY: 'k1', OFFICE_ENV_SLOT: '2' }) as { status: string }).status, 'running');
  const done = await r.wait('setup', ['ok', 'failed']);
  assert.equal(done.status, 'ok');
  assert.equal(done.exitCode, 0);
  assert.match(r.log('setup'), /key=k1 slot=2/);
  assert.ok(r.log('setup').includes(path.basename(r.work)));
  assert.deepEqual(readTaskState(r.filesDir, 1)?.prepared, [r.work]);
  assert.equal(r.runner.lastRun(1, 'setup')?.hash, contentHash(r.set));
  const failed = (r.run('bad'), await r.wait('bad', ['ok', 'failed']));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 3);
  assert.match(r.log('bad'), /oops/);
  assert.ok(r.changes.length > 2);
  assert.equal(r.runner.run({ taskId: 1, script: 'nope', set: r.set, workspace: r.work, params: {} }), "There's no script nope");
});

test('a second run of a script that is running joins it', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'echo once >> "$OFFICE_ENV_DIR/count"; sleep 0.3'] });
  const dir = path.join(r.filesDir, 'env', 'tasks', 'task-1');
  r.run('setup', { OFFICE_ENV_DIR: dir });
  assert.equal((r.run('setup', { OFFICE_ENV_DIR: dir }) as { status: string }).status, 'running');
  await r.wait('setup', ['ok']);
  assert.equal(readFileSync(path.join(dir, 'count'), 'utf8'), 'once\n');
});

test('a start script is ready by its log pattern and stopping it ends the whole process group', async (t) => {
  const r = rig(t, { api: [{ kind: 'start', ready: { log: 'listening on \\d+', timeoutSec: 20 } }, 'sleep 60 &\necho $! > "$OFFICE_ENV_DIR/child.pid"\necho "listening on 8080"\nwait'] });
  const dir = path.join(r.filesDir, 'env', 'tasks', 'task-1');
  r.run('api', { OFFICE_ENV_DIR: dir });
  const ready = await r.wait('api', ['ready', 'failed']);
  assert.equal(ready.status, 'ready');
  const child = Number(readFileSync(path.join(dir, 'child.pid'), 'utf8'));
  const pid = r.runner.lastRun(1, 'api')!.pid!;
  assert.ok(alive(child) && alive(pid));
  r.runner.stop(1, 'api');
  assert.equal((await r.wait('api', ['stopped', 'failed', 'ok'])).status, 'stopped');
  for (let i = 0; i < 50 && alive(child); i++) await new Promise((x) => setTimeout(x, 20));
  assert.equal(alive(child), false, 'the child went with the group');
  assert.equal(alive(pid), false);
});

test('a start without a ready pattern is ready once it has lived a moment, and one that never gets ready fails and is stopped', async (t) => {
  const r = rig(t, { quiet: [{ kind: 'start' }, 'sleep 30'], slow: [{ kind: 'start', ready: { log: 'never', timeoutSec: 1 } }, 'sleep 30'] });
  r.run('quiet');
  assert.equal((await r.wait('quiet', ['ready', 'failed'])).status, 'ready');
  r.run('slow');
  const slow = await r.wait('slow', ['failed', 'ready', 'stopped'], 8000);
  assert.equal(slow.status, 'failed');
  assert.match(r.log('slow'), /didn't become ready within 1 s/);
  r.runner.stop(1, 'quiet');
  assert.equal((await r.wait('quiet', ['stopped'])).status, 'stopped');
});

test('what a start needs is started first and awaited; a setup that outlives its timeout fails', async (t) => {
  const r = rig(t, {
    db: [{ kind: 'start', ready: { log: 'db up', timeoutSec: 10 } }, 'sleep 0.2; echo db up; sleep 30'],
    web: [{ kind: 'start', needs: ['db'] }, 'echo web; sleep 30'],
    setup: [{ kind: 'setup' }, 'sleep 30'],
  }, { runTimeoutMs: 200, killGraceMs: 200 });
  r.run('web');
  assert.equal((await r.wait('web', ['ready', 'failed'])).status, 'ready');
  assert.equal(r.runner.state(1, 'db').status, 'ready');
  await r.runner.stopAll(1);
  assert.equal(r.runner.state(1, 'web').status, 'stopped');
  assert.equal(r.runner.state(1, 'db').status, 'stopped');
  r.run('setup');
  const s = await r.wait('setup', ['failed', 'ok', 'stopped'], 5000);
  assert.equal(s.status, 'failed');
  assert.match(r.log('setup'), /took longer/);
});

test('a chain of three: each script\'s ready limit runs from its own start, not from when the first one was asked for', async (t) => {
  const r = rig(t, {
    db: [{ kind: 'start', ready: { log: 'db up', timeoutSec: 10 } }, 'sleep 0.3; echo db up; sleep 30'],
    api: [{ kind: 'start', needs: ['db'], ready: { log: 'api up', timeoutSec: 20 } }, 'echo api up; sleep 30'],
    web: [{ kind: 'start', needs: ['api'], ready: { log: 'web up', timeoutSec: 20 } }, 'echo web up; sleep 30'],
  }, { needSlackMs: 100, killGraceMs: 200 });
  // What the front end gives the API: the API's own limit after the database's, each with the slack (no clock in the test).
  const limit = (id: string) => (r.runner as unknown as { needTimeoutMs(set: ScriptSet, need: string): number }).needTimeoutMs(r.set, id);
  assert.equal(limit('db'), 10_100);
  assert.equal(limit('api'), 20_100 + 10_100);
  r.run('web');
  assert.equal((await r.wait('web', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(r.runner.state(1, 'api').status, 'ready');
  assert.equal(r.runner.state(1, 'db').status, 'ready');
});

test('a run left running on disk is marked stopped when the office starts again', async (t) => {
  const r = rig(t, { quiet: [{ kind: 'start' }, 'sleep 30'] });
  r.run('quiet');
  await r.wait('quiet', ['ready']);
  const fresh = new EnvRunner({ filesDir: r.filesDir, baseEnv: () => ({}), onChange: () => {} });
  fresh.recover();
  assert.equal(fresh.state(1, 'quiet').status, 'stopped');
  assert.ok(existsSync(path.join(r.filesDir, 'env', 'tasks', 'task-1', 'state.json')));
  r.runner.stopEverything();
});

test('a leftover app of the last office is ended on recover only when it is provably the run\'s own', async (t) => {
  const r = rig(t, { plain: [{ kind: 'start', ready: { log: 'up', timeoutSec: 5 } }, 'echo up; sleep 30; echo done'], exec: [{ kind: 'start', ready: { log: 'up', timeoutSec: 5 } }, 'echo up; exec sleep 30'] }, { killGraceMs: 300 });
  r.run('plain');
  r.run('exec');
  await r.wait('plain', ['ready']);
  await r.wait('exec', ['ready']);
  const pids = ['plain', 'exec'].map((s) => r.runner.lastRun(1, s)!.pid!);
  // Something else that has this task's pid on record, started long after what the record says.
  allocateSlot(r.filesDir, 2);
  const stranger = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => void process.kill(-stranger.pid!, 'SIGKILL'));
  updateTaskState(r.filesDir, 2, (s) => void (s.runs.app = { status: 'ready', pid: stranger.pid, spawnedAt: Date.now() - 600_000, file: '/nowhere/app.sh' }));
  const fresh = new EnvRunner({ filesDir: r.filesDir, baseEnv: () => ({}), onChange: () => {}, killGraceMs: 300 });
  fresh.recover();
  for (let i = 0; i < 60 && pids.some(alive); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.deepEqual(pids.map(alive), [false, false], 'both apps of the run are gone (one by its command line, one by its start time)');
  assert.equal(fresh.state(2, 'app').status, 'stopped', 'marked stopped');
  assert.equal(alive(stranger.pid!), true, 'a process that is not the run\'s own is left alone');
});

test('a start script that ends before it is ready has failed, whatever its exit code; one that ends after being ready on its own is stopped (exit 0) or failed', async (t) => {
  const r = rig(t, {
    quick: [{ kind: 'start', ready: { log: 'never', timeoutSec: 20 } }, 'echo hello; exit 0'],
    crash: [{ kind: 'start', ready: { log: 'up', timeoutSec: 20 } }, 'echo up; sleep 0.2; exit 3'],
    quiet: [{ kind: 'start', ready: { log: 'up', timeoutSec: 20 } }, 'echo up; sleep 0.2; exit 0'],
    dep: [{ kind: 'start', ready: { log: 'never', timeoutSec: 20 } }, 'exit 0'],
    web: [{ kind: 'start', needs: ['dep'], ready: { log: 'up', timeoutSec: 20 } }, 'echo up; sleep 30'],
  });
  r.run('quick');
  const quick = await r.wait('quick', ['ok', 'failed', 'stopped', 'ready']);
  assert.equal(quick.status, 'failed');
  assert.match(r.log('quick'), /ended before it was ready \(exit 0\)/);
  r.run('crash');
  assert.equal((await r.wait('crash', ['failed', 'stopped'])).status, 'failed');
  r.run('quiet');
  assert.equal((await r.wait('quiet', ['failed', 'stopped'])).status, 'stopped');
  // A dead dependency does not satisfy needs.
  r.run('web');
  assert.equal((await r.wait('web', ['failed', 'ready'])).status, 'failed');
  assert.match(r.log('web'), /dep didn't become ready \(failed\)/);
});

test('shutdown clears the queued setups, so a stopped run does not start the next one, and refuses new runs', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'echo "ran $OFFICE_WORKSPACE_DIR" >> "$OFFICE_ENV_DIR/marks"; sleep 30'] }, { killGraceMs: 200 });
  const dir = path.join(r.filesDir, 'env', 'tasks', 'task-1');
  const params = { OFFICE_ENV_DIR: dir };
  const first = r.run('setup', { ...params, OFFICE_WORKSPACE_DIR: 'a' }, r.work) as { runId: string };
  const second = r.run('setup', { ...params, OFFICE_WORKSPACE_DIR: 'b' }, path.join(r.root, 'other')) as { runId: string };
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual([r.runner.runInfo(1, second.runId)?.status, r.runner.runInfo(1, second.runId)?.queued], ['running', true], 'a queued run has its id and reads as running');
  for (let i = 0; i < 400 && !existsSync(path.join(dir, 'marks')); i++) await new Promise((ok) => setTimeout(ok, 20));
  r.runner.stopEverything();
  await r.wait('setup', ['stopped', 'failed'], 3000);
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(r.runner.runInfo(1, second.runId)?.status, 'stopped');
  assert.equal(r.runner.runInfo(1, first.runId)?.status, 'stopped');
  assert.equal(readFileSync(path.join(dir, 'marks'), 'utf8'), 'ran a\n', 'the queued setup never started');
  assert.equal(r.run('setup'), 'The office is shutting down');
});

test('every run has an id of its own: a later run of the script takes over its log, a queued run keeps its id when it starts', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'echo "hello $OFFICE_WORKSPACE_DIR"; sleep "$SLEEP"'] });
  const other = path.join(r.root, 'other');
  const a = r.run('setup', { OFFICE_WORKSPACE_DIR: 'a', SLEEP: '0.3' }) as { runId: string; script: string };
  const b = r.run('setup', { OFFICE_WORKSPACE_DIR: 'b', SLEEP: '0' }, other) as { runId: string };
  assert.equal(a.script, 'setup');
  assert.equal((r.run('setup', { OFFICE_WORKSPACE_DIR: 'a', SLEEP: '0.3' }) as { runId: string }).runId, a.runId, 'a run of the same worktree joins');
  await r.wait('setup', ['ok']);
  for (let i = 0; i < 100 && r.runner.runInfo(1, b.runId)?.status !== 'ok'; i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.equal(r.runner.runInfo(1, a.runId)?.status, 'ok');
  assert.equal(r.runner.runInfo(1, b.runId)?.status, 'ok', 'the queued run ran under the id it was given');
  assert.deepEqual([r.runner.runInfo(1, a.runId)?.superseded, r.runner.runInfo(1, b.runId)?.superseded], [true, false], 'a ran its log away, b owns it now');
  assert.equal(r.runner.latestRunId(1, 'setup', r.work), a.runId);
  assert.equal(r.runner.latestRunId(1, 'setup'), b.runId);
  assert.equal(r.runner.runInfo(1, 'nope'), undefined);
});

test('runs of another kind never merge by script id: an old cleanup and a new setup that share an id are two runs, the setup waiting for the cleanup', async (t) => {
  const r = rig(t, { x: [{ kind: 'cleanup' }, 'echo cleaning; sleep 0.2'] });
  const dir2 = path.join(r.root, 'scripts2');
  mkdirSync(dir2);
  writeFileSync(path.join(dir2, 'x.sh'), '#!/bin/sh\necho setting up\n');
  chmodSync(path.join(dir2, 'x.sh'), 0o755);
  const set2: ScriptSet = { manifest: { version: 1, scripts: [{ id: 'x', kind: 'setup', file: 'x.sh', label: 'x' }] }, dir: dir2 };
  let cleaning = '';
  const setup = r.runner.run({
    taskId: 1, script: 'x', set: set2, workspace: r.work, params: {},
    before: async () => {
      const c = r.runner.run({ taskId: 1, script: 'x', set: r.set, workspace: r.work, params: {} });
      if (typeof c === 'string') return c;
      cleaning = c.runId;
      return (await r.runner.waitRun(1, c.runId, 5000)).status === 'ok' ? undefined : 'the cleanup did not end ok';
    },
  }) as { runId: string };
  const got = await r.runner.waitRun(1, setup.runId, 5000);
  assert.equal(got.status, 'ok');
  assert.notEqual(cleaning, setup.runId);
  assert.equal(r.runner.runInfo(1, cleaning)?.status, 'ok');
  assert.match(r.log('x'), /setting up/);
  assert.doesNotMatch(r.log('x'), /cleaning/, 'the setup\'s log is its own');
});
