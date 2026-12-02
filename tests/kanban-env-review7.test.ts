import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { envPromptPart } from '../src/server/kanban/integrations/env/agentpart.js';
import { draftDirOf } from '../src/server/kanban/integrations/env/generate.js';
import { hasTaskEnv, publishScripts, readDraftSet, readProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { client, WHO } from './kanban-integrations-ctx.js';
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

test('an app that crashed after it was ready does not pass the publish gate', { skip }, async (t) => {
  const r = envRig(t);
  r.ctx.settings.setProject('app', { environmentInstructions: 'Use the scripts' });
  await r.plugin.generator.onSettingsSaved('app', WHO);
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const task = r.ctx.repo.getTask(id)!;
  const dir = draftDirOf(r.ctx.filesDir, id);
  r.draft(dir, { app: 'echo up; sleep 0.2; exit 7' });
  const set = readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
  const { core } = r.plugin;
  const ws = wsOf(r, 'gen');
  core.run(task, 'setup', ws, set);
  assert.equal((await core.runner.waitFor(id, 'setup', ['ok', 'failed'], 30_000)).status, 'ok');
  core.run(task, 'app', ws, set);
  await core.runner.waitFor(id, 'app', ['ready'], 30_000);
  assert.equal((await core.runner.waitFor(id, 'app', ['failed', 'stopped'], 30_000)).status, 'failed');
  core.run(task, 'cleanup', ws, set);
  assert.equal((await core.runner.waitFor(id, 'cleanup', ['ok', 'failed'], 30_000)).status, 'ok');
  const refused = r.plugin.generator.publish(id, 'app', dir);
  assert.ok(typeof refused === 'string' && /no passing test run/.test(refused) && /app \(/.test(refused), JSON.stringify(refused));
});

test('nothing starts for a task while its environment is being released, so no app outlives its slot', { skip }, async (t) => {
  const r = envRig(t, { killGraceMs: 1500 });
  // The app ignores SIGTERM (it goes at the kill), what it needs ends at once: a window in which the task has a script that has ended.
  r.publish({ dep: 'echo dep up; exec sleep 60', app: "trap '' TERM; echo up; while true; do sleep 0.1; done" });
  const task = r.task();
  const { core } = r.plugin;
  const ws = wsOf(r, 'a');
  core.run(task, 'app', ws);
  assert.equal((await core.runner.waitFor(task.id, 'app', ['ready', 'failed'], 15_000)).status, 'ready');
  const released = r.plugin.lifecycle.release(task.id);
  await until('dep stopped', () => core.runner.state(task.id, 'dep').status === 'stopped');
  assert.equal(core.runner.isReleasing(task.id), true, 'the release still waits for the app');
  const asked = core.run(task, 'dep', ws);
  assert.ok(typeof asked === 'string' && /being released/.test(asked), JSON.stringify(asked));
  await released;
  assert.equal(hasTaskEnv(r.ctx.filesDir, task.id), false);
  assert.equal(core.runner.isReleasing(task.id), false);
  // Afterwards the task can have an environment again.
  const again = core.run(task, 'setup', ws);
  assert.ok(typeof again !== 'string', String(again));
  await core.runner.waitRun(task.id, again.runId, 5000);
});

test('a folder project: a task without a workspace is set up in the project\'s folder, and a button runs there with no agent call before', { skip }, async (t) => {
  const r = envRig(t); // the rig's project folder is not a git checkout
  r.publish();
  const checkout = path.join(r.root, 'app');
  const auto = r.task({ wt: null });
  await r.plugin.lifecycle.reconcile(auto.id);
  await r.plugin.core.runner.waitFor(auto.id, 'setup', ['ok', 'failed'], 30_000);
  assert.deepEqual(r.seen(), [`setup:v1:${checkout}`]);
  // A button on a task nothing has run for yet.
  const fresh = r.task({ wt: null });
  assert.equal(r.plugin.core.view(fresh.id)?.runnable, true);
  const c = client(false);
  await r.plugin.ws!['kanban.env.run']!(c, { t: 'kanban.env.run', rid: '1', task: fresh.id, script: 'app' });
  assert.equal(c.got.at(-1)?.t, 'kanban.env');
  assert.equal((await r.plugin.core.runner.waitFor(fresh.id, 'app', ['ready', 'failed'], 30_000)).status, 'ready');
  assert.equal(r.seen().filter((s) => s === `setup:v1:${checkout}`).length, 2);
  // A task that is not being worked on has nowhere to run.
  const idle = r.task({ wt: null, status: 'todo' });
  assert.equal(r.plugin.core.view(idle.id)?.runnable, undefined);
});

test('an agent is told the scripts its task runs: its own snapshot while its environment may exist, by their own ids', { skip }, async (t) => {
  const r = envRig(t);
  const dir = path.join(r.root, 'named');
  const m = r.draft(dir);
  m.scripts.find((s) => s.kind === 'setup')!.id = 'prepare';
  writeFileSync(path.join(dir, 'env.json'), JSON.stringify(m));
  assert.ok(typeof publishScripts(r.ctx.filesDir, 'app', m, dir) !== 'string');
  const old = r.task();
  const s = r.plugin.core.run(old, 'prepare', wsOf(r, 'a'));
  assert.ok(typeof s !== 'string', String(s));
  assert.equal((await r.plugin.core.runner.waitRun(old.id, s.runId, 30_000)).status, 'ok');
  r.publish();
  const told = envPromptPart(r.ctx.filesDir, old);
  assert.match(told, /- prepare \(setup\)/);
  assert.match(told, /office-tasks env run prepare` joins/);
  const fresh = envPromptPart(r.ctx.filesDir, r.task());
  assert.match(fresh, /- setup \(setup\)/);
  assert.match(fresh, /office-tasks env run setup` joins/);
});
