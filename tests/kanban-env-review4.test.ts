import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { allocateSlot, hasTaskEnv, readDraftSet, readTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

const wsOf = (r: EnvRig, wt: string) => ({ dir: r.wsDir(wt), repos: [] });
const until = async (what: string, fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((ok) => setTimeout(ok, 20));
  }
};
const draftSet = (dir: string) => readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
/** A draft whose cleanup has another script id (the file stays cleanup.sh). */
function renamedDraft(r: EnvRig, dir: string, id: string, opts: Parameters<EnvRig['draft']>[1]) {
  const m = r.draft(dir, opts);
  m.scripts.find((s) => s.kind === 'cleanup')!.id = id;
  writeFileSync(path.join(dir, 'env.json'), JSON.stringify(m));
  return draftSet(dir);
}

for (const [name, earlierFailure, newExit] of [['after an earlier failed cleanup', true, 0], ['without an earlier failure', false, 0], ['when the renamed cleanup fails', true, 2]] as const) {
  test(`closing a task while a corrected draft's renamed cleanup runs waits for it and runs no second cleanup (${name})`, async (t) => {
    const r = envRig(t);
    r.publish();
    const task = r.task();
    writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
    const { core } = r.plugin;
    const gate = path.join(r.root, 'gate');
    const a = (r.draft(path.join(r.root, 'da'), { tag: 'A', cleanupExit: earlierFailure ? 2 : 0 }), draftSet(path.join(r.root, 'da')));
    core.run(task, 'setup', wsOf(r, 'gen'), a);
    await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
    if (earlierFailure) {
      core.run(task, 'cleanup', wsOf(r, 'gen'), a);
      assert.equal((await core.runner.waitFor(task.id, 'cleanup', ['failed', 'ok'], 5000)).status, 'failed');
    }
    const b = renamedDraft(r, path.join(r.root, 'db'), 'teardown', { tag: 'B', cleanupExit: newExit, cleanup: `while [ ! -f ${gate} ]; do sleep 0.05; done` });
    const started = core.run(task, 'teardown', wsOf(r, 'gen'), b);
    assert.ok(typeof started !== 'string', String(started));
    await until('B cleanup', () => r.seen().some((s) => s.startsWith('cleanup:B')));
    const cleanupsA = r.seen().filter((s) => s.startsWith('cleanup:A')).length;
    r.ctx.repo.updateTask(task.id, { status: 'done' });
    const closing = r.plugin.lifecycle.reconcile(task.id);
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'the closing waits for the running cleanup');
    writeFileSync(gate, '');
    await closing;
    assert.equal(r.seen().filter((s) => s.startsWith('cleanup:A')).length, cleanupsA, 'the old cleanup did not start next to the new one');
    assert.equal(r.seen().filter((s) => s.startsWith('cleanup:B')).length, 1, 'one cleanup of the new version');
    if (newExit === 0) {
      assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false, 'the folder is removed');
      const other = r.task();
      allocateSlot(r.ctx.filesDir, other.id);
      assert.equal(readTaskState(r.ctx.filesDir, other.id)?.slot, 1, 'the slot is free');
    } else {
      assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), true, 'kept');
      assert.deepEqual(r.plugin.generator.status('app').leftovers.map((l) => l.taskId), [task.id]);
    }
  });
}

test('a request for a changed version of a script that runs is refused with how to stop the old one, and goes through after the stop', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const { core } = r.plugin;
  const mk = (tag: string, o: Parameters<EnvRig['draft']>[1] = {}) => {
    const dir = path.join(r.root, `d${tag}`);
    r.draft(dir, { tag, app: `echo "app:${tag}" >> ${r.marks}; echo up; exec sleep 60`, ...o });
    return draftSet(dir);
  };
  const a = mk('A');
  const b = mk('B');
  assert.ok(typeof core.run(task, 'app', wsOf(r, 'gen'), a) !== 'string');
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready'], 20_000)).status, 'ready');
  const refused = core.run(task, 'app', wsOf(r, 'gen'), b);
  assert.equal(typeof refused, 'string', 'no join of the other version');
  assert.match(refused as string, /env stop app/);
  assert.match(refused as string, /version/);
  assert.ok(typeof core.run(task, 'app', wsOf(r, 'gen'), a) !== 'string', 'the same version still joins');
  core.runner.stop(task.id, 'app');
  await core.runner.waitFor(task.id, 'app', ['stopped', 'failed'], 20_000);
  const ok = core.run(task, 'app', wsOf(r, 'gen'), b);
  assert.ok(typeof ok !== 'string', String(ok));
  assert.equal((await core.runner.waitRun(task.id, ok.runId, 20_000)).status, 'ready');
  const seen = r.seen();
  assert.ok(seen.some((s) => s.startsWith('cleanup:A')), 'A was cleaned up by the switch');
  assert.ok(seen.some((s) => s.startsWith('setup:B')), 'B was set up');
  assert.ok(seen.includes('app:B'), 'B runs');
  assert.equal(seen.filter((s) => s === 'app:A').length, 1);
});

test('a setup of a changed version is refused while another version of the setup runs', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const { core } = r.plugin;
  const gate = path.join(r.root, 'gate');
  r.draft(path.join(r.root, 'da'), { tag: 'A', setup: `while [ ! -f ${gate} ]; do sleep 0.05; done` });
  r.draft(path.join(r.root, 'db'), { tag: 'B' });
  const a = core.run(task, 'setup', wsOf(r, 'gen'), draftSet(path.join(r.root, 'da')));
  assert.ok(typeof a !== 'string');
  await until('A setup', () => r.seen().some((s) => s.startsWith('setup:A')));
  const refused = core.run(task, 'setup', wsOf(r, 'gen'), draftSet(path.join(r.root, 'db')));
  assert.equal(typeof refused, 'string');
  assert.match(refused as string, /env stop setup/);
  writeFileSync(gate, '');
  assert.equal((await core.runner.waitRun(task.id, a.runId, 5000)).status, 'ok');
});

test('a cleanup of other content under the same id is not joined: the request is refused with how to try again, and runs its own once the first has ended', async (t) => {
  const r = envRig(t);
  r.publish();
  const task = r.task();
  writeProjectRecord(r.ctx.filesDir, 'app', { sourceHash: 'x', genTaskId: task.id, updatedAt: 1 });
  const { core } = r.plugin;
  const gate = path.join(r.root, 'gate');
  const a = (r.draft(path.join(r.root, 'da'), { tag: 'A', cleanup: `while [ ! -f ${gate} ]; do sleep 0.05; done` }), draftSet(path.join(r.root, 'da')));
  core.run(task, 'setup', wsOf(r, 'gen'), a);
  await core.runner.waitFor(task.id, 'setup', ['ok'], 5000);
  const first = core.run(task, 'cleanup', wsOf(r, 'gen'), a);
  assert.ok(typeof first !== 'string', String(first));
  await until('A cleanup', () => r.seen().some((s) => s.startsWith('cleanup:A')));
  // The same content asked again joins the run.
  const again = core.run(task, 'cleanup', wsOf(r, 'gen'), a);
  assert.ok(typeof again !== 'string' && again.runId === first.runId, 'the same version joins');
  const b = (r.draft(path.join(r.root, 'db'), { tag: 'B' }), draftSet(path.join(r.root, 'db')));
  const refused = core.run(task, 'cleanup', wsOf(r, 'gen'), b);
  assert.ok(typeof refused === 'string' && /Another version of the cleanup is running/.test(refused) && /env wait cleanup/.test(refused), String(refused));
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup:B')).length, 0);
  writeFileSync(gate, '');
  await until('A cleanup ended', () => core.runner.state(task.id, 'cleanup').status !== 'running');
  const own = core.run(task, 'cleanup', wsOf(r, 'gen'), b);
  assert.ok(typeof own !== 'string' && own.runId !== first.runId, String(own));
  await until('B cleanup', () => r.seen().some((s) => s.startsWith('cleanup:B')));
  await until('B cleanup ended', () => core.runner.state(task.id, 'cleanup').status !== 'running');
  assert.equal(r.seen().filter((s) => s.startsWith('cleanup:B')).length, 1);
});
