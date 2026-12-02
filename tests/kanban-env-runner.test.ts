import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EnvManifest, EnvScript } from '../src/shared/kanban/env.js';
import { EnvRunner } from '../src/server/kanban/integrations/env/runner.js';
import { allocateSlot, contentHash, readLog, readTaskState, type ScriptSet } from '../src/server/kanban/integrations/env/store.js';

/** A task environment with the given scripts (id -> [manifest entry, shell body]); the runner is stopped with the test. */
function rig(t: { after(fn: () => void): void }, scripts: Record<string, [Omit<EnvScript, 'id' | 'file' | 'label'>, string]>, opts: { runTimeoutMs?: number; killGraceMs?: number } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'env-runner-'));
  const filesDir = path.join(root, 'files');
  const dir = path.join(root, 'scripts');
  const work = path.join(root, 'work');
  mkdirSync(dir, { recursive: true });
  mkdirSync(work);
  mkdirSync(path.join(root, 'other')); // a second worktree, for the tests that run in two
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

test('a setup or an app whose folder is gone is not started; a cleanup still runs, in the task\'s environment folder', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'touch made-here'], app: [{ kind: 'start', ready: { log: 'up', timeoutSec: 30 } }, 'echo up; sleep 30'], cleanup: [{ kind: 'cleanup' }, 'pwd'] });
  const gone = path.join(r.root, 'no-such-worktree');
  for (const id of ['setup', 'app']) {
    r.run(id, {}, gone);
    assert.equal((await r.wait(id, ['ok', 'ready', 'failed'], 30_000)).status, 'failed', id);
    assert.match(r.log(id), /no-such-worktree isn't there: \w+ was not started/);
  }
  assert.equal(existsSync(path.join(r.filesDir, 'env', 'tasks', 'task-1', 'made-here')), false, 'nothing was made in the fallback folder');
  assert.equal(readTaskState(r.filesDir, 1)?.dirty, undefined, 'a setup that never started made nothing');
  r.run('cleanup', {}, gone);
  assert.equal((await r.wait('cleanup', ['ok', 'failed'], 30_000)).status, 'ok');
  assert.match(r.log('cleanup'), /task-1/);
});

test('a ready line at the start of one long piece of output counts', async (t) => {
  // One write of the ready line and far more than the tail keeps after it.
  const r = rig(t, { app: [{ kind: 'start', ready: { log: 'server is up', timeoutSec: 30 } }, `node -e "process.stdout.write('server is up\\n' + 'x'.repeat(60000) + '\\n'); setTimeout(() => {}, 30000)"`] });
  r.run('app');
  assert.equal((await r.wait('app', ['ready', 'failed'], 30_000)).status, 'ready');
});

test('a log that outgrows its cap keeps its byte offsets: a reader that follows it gets what is left and the last line', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, `node -e "for (let i = 0; i < 40; i++) console.log(String(i).padStart(3, '0') + 'x'.repeat(996)); console.log('the reason it failed'); process.exit(4)"`] }, { logCapBytes: 10_000 });
  r.run('setup');
  // A reader that had read the first bytes before the log was cut.
  const first = readLog(r.filesDir, 1, 'setup', 0, 10);
  assert.equal((await r.wait('setup', ['ok', 'failed'], 30_000)).status, 'failed');
  const total = 40 * 1000 + 'the reason it failed\n'.length;
  let from = Math.max(first.next, 10);
  let text = '';
  for (;;) {
    const got = readLog(r.filesDir, 1, 'setup', from, 4096);
    assert.ok(got.next >= from, 'offsets never go back');
    text += got.text;
    from = got.next;
    if (got.next >= got.size) break;
  }
  assert.ok(readLog(r.filesDir, 1, 'setup', 0).size >= total, 'the size is all the run printed, not the file\'s');
  assert.match(text, /the reason it failed/);
  assert.ok(text.length <= 10_000 + 200, 'only what is left is read');
  // A new run starts from byte 0 again.
  r.run('setup');
  await r.wait('setup', ['ok', 'failed'], 30_000);
});

test('a run ends when its output has: its last lines are in its own log before the end is told and before the next queued run starts', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'if [ "$LATE" = 1 ]; then (sleep 0.4; echo late-line) & fi; echo "first $LATE"; sleep "$SLEEP"'] });
  let atEnd = '';
  const a = r.runner.run({ taskId: 1, script: 'setup', set: r.set, workspace: r.work, params: { LATE: '1', SLEEP: '0' }, after: () => void (atEnd = r.log('setup')) });
  const b = r.run('setup', { LATE: '0', SLEEP: '0.8' }, path.join(r.root, 'other')) as { runId: string };
  assert.ok(typeof a !== 'string');
  assert.equal((await r.runner.waitRun(1, a.runId, 30_000)).status, 'ok');
  assert.match(atEnd, /first 1\nlate-line\n/, 'the first run\'s log was whole when it ended');
  assert.equal((await r.runner.waitRun(1, b.runId, 30_000)).status, 'ok');
  assert.equal(r.log('setup'), 'first 0\n', 'nothing of the first run in the second one\'s log');
});

test('what a start needs must run from the same folders: an API of another worktree is named, not taken for the one asked for', async (t) => {
  const r = rig(t, {
    api: [{ kind: 'start', ready: { log: 'api up', timeoutSec: 30 } }, 'echo "api up from $OFFICE_REPO_API_DIR"; sleep 30'],
    web: [{ kind: 'start', needs: ['api'], ready: { log: 'web up', timeoutSec: 30 } }, 'echo web up; sleep 30'],
  }, { killGraceMs: 200 });
  const target = { OFFICE_REPO_API_DIR: path.join(r.root, 'api-target') };
  const pr = { OFFICE_REPO_API_DIR: path.join(r.root, 'api-pr') };
  r.run('web', target);
  assert.equal((await r.wait('web', ['ready', 'failed'], 30_000)).status, 'ready');
  r.runner.stop(1, 'web');
  await r.wait('web', ['stopped', 'failed'], 30_000);
  // The front end of the pull request, while the target branch's API is still up.
  r.run('web', pr);
  assert.equal((await r.wait('web', ['ready', 'failed'], 30_000)).status, 'failed');
  assert.match(r.log('web'), /api is running from other folders \(.*api-target\): stop it \(office-tasks env stop api\) and run web again/);
  r.runner.stop(1, 'api');
  await r.wait('api', ['stopped', 'failed'], 30_000);
  r.run('web', pr);
  assert.equal((await r.wait('web', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.match(r.log('api'), /api up from .*api-pr/);
});

test('setups of one workspace folder with different repository worktrees are two runs, one after the other', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'echo "set up $OFFICE_REPO_APP_DIR" >> "$OFFICE_ENV_DIR/marks"; sleep 0.3'] });
  const OFFICE_ENV_DIR = path.join(r.filesDir, 'env', 'tasks', 'task-1');
  const a = r.run('setup', { OFFICE_ENV_DIR, OFFICE_REPO_APP_DIR: path.join(r.root, 'app-target') }) as { runId: string };
  const b = r.run('setup', { OFFICE_ENV_DIR, OFFICE_REPO_APP_DIR: path.join(r.root, 'app-pr') }) as { runId: string };
  assert.notEqual(b.runId, a.runId, 'not joined: the other worktree would never be set up');
  assert.equal((r.run('setup', { OFFICE_ENV_DIR, OFFICE_REPO_APP_DIR: path.join(r.root, 'app-pr') }) as { runId: string }).runId, b.runId, 'the same folders asking again keep their place');
  assert.equal((await r.runner.waitRun(1, a.runId, 30_000)).status, 'ok');
  assert.equal((await r.runner.waitRun(1, b.runId, 30_000)).status, 'ok');
  assert.deepEqual(readFileSync(path.join(OFFICE_ENV_DIR, 'marks'), 'utf8').trim().split('\n').map((l) => path.basename(l)), ['app-target', 'app-pr']);
});

test('a run asked for while the script is being stopped is refused with what to do, not joined', async (t) => {
  const r = rig(t, { app: [{ kind: 'start', ready: { log: 'up', timeoutSec: 30 } }, "trap '' TERM; echo up; while true; do sleep 0.1; done"] }, { killGraceMs: 1500 });
  r.run('app');
  assert.equal((await r.wait('app', ['ready', 'failed'], 30_000)).status, 'ready');
  r.runner.stop(1, 'app');
  const again = r.run('app');
  assert.ok(typeof again === 'string' && /app is being stopped: wait for it to end \(office-tasks env wait app\) and run it again/.test(again), JSON.stringify(again));
  await r.wait('app', ['stopped', 'failed'], 30_000);
  assert.ok(typeof r.run('app') !== 'string');
  assert.equal((await r.wait('app', ['ready', 'failed'], 30_000)).status, 'ready');
});

test('a script that could not be started leaves the environment\'s variables and folder as the last started run left them', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, 'true'], broken: [{ kind: 'setup' }, 'true'] });
  r.run('setup', { OFFICE_WORKSPACE_DIR: 'a' });
  assert.equal((await r.wait('setup', ['ok', 'failed'], 30_000)).status, 'ok');
  // A script file that cannot be executed: spawn gives a process object all the same, and says so later.
  chmodSync(path.join(r.set.dir, 'broken.sh'), 0o644);
  const b = r.run('broken', { OFFICE_WORKSPACE_DIR: 'b' }, path.join(r.root, 'other')) as { runId: string };
  assert.equal((await r.runner.waitRun(1, b.runId, 30_000)).status, 'failed');
  assert.match(r.log('broken'), /couldn't start broken\.sh/);
  const st = readTaskState(r.filesDir, 1)!;
  assert.equal(st.params?.OFFICE_WORKSPACE_DIR, 'a');
  assert.equal(st.workspace, r.work);
});

test('the environment folder is the owner\'s alone and info.json is private from the start, also when a setup writes straight into it', async (t) => {
  const r = rig(t, { setup: [{ kind: 'setup' }, `umask 022; echo '{"items":[{"label":"Admin","value":"pw"}]}' > "$OFFICE_ENV_INFO_FILE"`] });
  const dir = path.join(r.filesDir, 'env', 'tasks', 'task-1');
  const info = path.join(dir, 'info.json');
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(info).mode & 0o777, 0o600);
  r.run('setup', { OFFICE_ENV_INFO_FILE: info });
  assert.equal((await r.wait('setup', ['ok', 'failed'], 30_000)).status, 'ok');
  assert.match(readFileSync(info, 'utf8'), /Admin/);
  assert.equal(statSync(info).mode & 0o777, 0o600);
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

test('recover marks the last office\'s runs stopped and sends no signal to the pids on record', async (t) => {
  const r = rig(t, { app: [{ kind: 'start', ready: { log: 'up', timeoutSec: 30 } }, 'echo up; sleep 30; echo done'] }, { killGraceMs: 300 });
  r.run('app');
  await r.wait('app', ['ready'], 30_000);
  const pid = r.runner.lastRun(1, 'app')!.pid!;
  const fresh = new EnvRunner({ filesDir: r.filesDir, baseEnv: () => ({}), onChange: () => {}, killGraceMs: 100 });
  fresh.recover();
  assert.equal(fresh.state(1, 'app').status, 'stopped', 'marked stopped');
  await new Promise((ok) => setTimeout(ok, 400));
  assert.equal(alive(pid), true, 'the process the record names is left alone: its pid may be anything by now');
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
