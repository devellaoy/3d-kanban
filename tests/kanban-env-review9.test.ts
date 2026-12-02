import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { contentHash, isPrepared, projectScripts, publishScripts, readDraftSet } from '../src/server/kanban/integrations/env/store.js';
import { main as officeTasks } from '../bin/office-tasks.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const draftSet = (dir: string) => readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;

test('the key the environment was made with stays when the task\'s ticket changes: the app and the final cleanup get it', { skip }, async (t) => {
  const r = envRig(t);
  r.publish({ setup: `echo "key-setup:$OFFICE_TASK_KEY" >> ${r.marks}`, app: `echo "key-app:$OFFICE_TASK_KEY" >> ${r.marks}; echo up; exec sleep 60`, cleanup: `echo "key-cleanup:$OFFICE_TASK_KEY" >> ${r.marks}` });
  const task = r.task();
  r.ctx.repo.updateTask(task.id, { ticket: 'UYT-1' });
  const { core } = r.plugin;
  const s = core.run(r.ctx.repo.getTask(task.id)!, 'setup', wsOf(r, 'a'));
  assert.ok(typeof s !== 'string');
  assert.equal((await core.runner.waitRun(task.id, s.runId, 30_000)).status, 'ok');
  r.ctx.repo.updateTask(task.id, { ticket: 'OTHER-99' });
  core.run(r.ctx.repo.getTask(task.id)!, 'app', wsOf(r, 'a'));
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(core.view(task.id)?.key, `uyt_1_${task.id}`);
  r.ctx.repo.updateTask(task.id, { status: 'done' });
  await r.plugin.lifecycle.reconcile(task.id);
  const key = `uyt_1_${task.id}`;
  assert.deepEqual(r.seen().filter((x) => x.startsWith('key-')), [`key-setup:${key}`, `key-app:${key}`, `key-cleanup:${key}`]);
});

test('a worktree made again at the same path is not prepared any more, a repository\'s worktree of several neither', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  const { core } = r.plugin;
  const api = path.join(r.root, 'api-wt');
  mkdirSync(api, { recursive: true });
  mkdirSync(r.wsDir('a'), { recursive: true });
  const ws = { dir: r.wsDir('a'), repos: [{ id: 'app', dir: r.wsDir('a'), mainDir: path.join(r.root, 'app') }, { id: 'api', dir: api, mainDir: path.join(r.root, 'api') }] };
  const setup = async () => {
    const s = core.run(task, 'setup', ws, undefined, true);
    assert.ok(typeof s !== 'string', String(s));
    assert.equal((await core.runner.waitRun(task.id, s.runId, 30_000)).status, 'ok');
    assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), true);
  };
  /** Removes the folder and makes it again at the same path, as a worktree that is rebuilt (the name in between keeps the new one from getting the old one's inode and time). */
  const remake = (dir: string) => {
    rmSync(dir, { recursive: true });
    mkdirSync(`${dir}.between`);
    mkdirSync(dir);
    rmSync(`${dir}.between`, { recursive: true });
  };
  await setup();
  remake(api);
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), false, 'the other repository\'s worktree was made again');
  await setup();
  remake(ws.dir);
  assert.equal(isPrepared(r.ctx.filesDir, task.id, ws.dir), false, 'the primary worktree was made again');
  assert.deepEqual(core.view(task.id)?.prepared, []);
  // An app does not skip the setup now.
  core.run(task, 'app', ws);
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(r.seen().filter((x) => x.startsWith('setup:')).length, 3);
});

test('what is published is the copy that was checked, not what the draft folder holds by then', { skip }, (t) => {
  const r = envRig(t);
  const dir = path.join(r.root, 'draft');
  const manifest = r.draft(dir, { tag: 'tested' });
  const tested = contentHash(draftSet(dir));
  // The draft changes while the check runs: the copy that was hashed is what goes in.
  const done = publishScripts(r.ctx.filesDir, 'app', manifest, dir, (hash) => {
    writeFileSync(path.join(dir, 'setup.sh'), '#!/bin/sh\necho untested\n');
    return hash === tested ? undefined : 'changed';
  });
  assert.deepEqual(done, { hash: tested });
  const live = projectScripts(r.ctx.filesDir, 'app')!;
  assert.equal(contentHash(live), tested);
  assert.match(readFileSync(path.join(live.dir, 'setup.sh'), 'utf8'), /setup:tested/);
  // A draft that changed before the copy is refused by its hash, and the published scripts stay.
  assert.equal(publishScripts(r.ctx.filesDir, 'app', manifest, dir, (hash) => (hash === tested ? undefined : 'changed')), 'changed');
  assert.equal(contentHash(projectScripts(r.ctx.filesDir, 'app')!), tested);
});

test('env run prints the end of a failed run\'s log however much it printed', async () => {
  const log = `${'x'.repeat(99)}\n`.repeat(1500) + 'the reason it failed\n'; // about 150 kB
  const CHUNK = 65_536;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { op: string; from?: number };
    let answer: unknown = { ok: true };
    if (body.op === 'run') answer = { ok: true, state: { status: 'running' }, runId: 'r1' };
    if (body.op === 'status') answer = { ok: true, state: { status: 'failed', exitCode: 1 } };
    if (body.op === 'logs') {
      const from = body.from ?? 0;
      const text = log.slice(from, from + CHUNK);
      answer = { ok: true, text, next: from + text.length, size: log.length };
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  const out: string[] = [];
  const code = await officeTasks(['env', 'run', 'setup'], { env: { AGENT_OFFICE_HOOK_URL: 'http://127.0.0.1:4455/', AGENT_OFFICE_WORKER_ID: 'w1', AGENT_OFFICE_HOOK_TOKEN: 'tok' }, fetch: fetchImpl, out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`), sleep: async () => {} });
  assert.equal(code, 1);
  assert.deepEqual(out.slice(-2), ['the reason it failed', 'setup: failed (exit 1)']);
  assert.equal(out.filter((l) => l.startsWith('xxx')).length, 1500);
});
