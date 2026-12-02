import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { allocateSlot, hasTaskEnv, readDraftSet, readTaskState, writeProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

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
  test(`closing a task while a corrected draft's renamed cleanup runs waits for it and runs no second cleanup (${name})`, { skip }, async (t) => {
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

test('a cleanup of other content under the same id is not joined: the request is refused with how to try again, and runs its own once the first has ended', { skip }, async (t) => {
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
