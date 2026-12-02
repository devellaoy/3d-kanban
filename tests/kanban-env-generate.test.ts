import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { draftDirOf, generationFileOf } from '../src/server/kanban/integrations/env/generate.js';
import { projectScripts, readDraftSet, readProjectRecord } from '../src/server/kanban/integrations/env/store.js';
import { WHO } from './kanban-integrations-ctx.js';
import { envRig, type EnvRig } from './kanban-env-rig.js';

// These tests run sh scripts (or assert POSIX modes): they are not run on Windows (see kanban-env-node.test.ts for the Node scripts).
const skip = process.platform === 'win32';

const gen = (r: EnvRig) => r.plugin.generator;
const save = async (r: EnvRig, text: string, more: Record<string, string> = {}) => {
  r.ctx.settings.setProject('app', { environmentInstructions: text, ...more });
  await gen(r).onSettingsSaved('app', WHO);
};

/** Runs every script of a draft through the real runner as the generation task, like the test protocol. */
async function testProtocol(r: EnvRig, taskId: number, dir: string) {
  const task = r.ctx.repo.getTask(taskId)!;
  const set = readDraftSet(dir);
  assert.ok(typeof set !== 'string');
  const ws = { dir: r.wsDir('gen'), repos: [] };
  const { core } = r.plugin;
  const step = async (id: string, want: 'ok' | 'ready') => {
    assert.equal(typeof core.run(task, id, ws, set as never), 'object');
    await core.runner.waitFor(taskId, id, [want, 'failed'], 5000);
    assert.equal(core.runner.state(taskId, id).status, want);
    if (want === 'ready') {
      core.runner.stop(taskId, id);
      await core.runner.waitFor(taskId, id, ['stopped'], 5000);
    }
  };
  await step('setup', 'ok');
  await step('app', 'ready');
  await step('cleanup', 'ok');
}

test('a changed text makes one generation task; saving again does not make another and a newer text marks it stale', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Run it with npm start on port 3000');
  const rec = readProjectRecord(r.ctx.filesDir, 'app')!;
  const id = rec.genTaskId!;
  assert.ok(id);
  assert.deepEqual(r.ctx.started, [id]);
  const task = r.ctx.repo.getTask(id)!;
  assert.equal(task.type, 'implement');
  assert.equal(task.usePlan, false);
  assert.equal(task.useReview, false);
  assert.equal(task.flags?.descriptionLocked, true);
  assert.equal(task.createdByAccount, 'acc1');
  // The description only points at the prompt, which holds the instructions and lives in the task's own folder.
  const file = generationFileOf(r.ctx.filesDir, id);
  assert.ok(task.description.includes(`Read ${file} now`));
  assert.doesNotMatch(task.description, /npm start/);
  assert.ok(existsSync(file));
  const prompt = readFileSync(file, 'utf8');
  assert.match(prompt, /Run it with npm start on port 3000/);
  assert.ok(prompt.includes(draftDirOf(r.ctx.filesDir, id)));
  assert.match(prompt, /office-tasks env run --draft/);
  assert.equal(gen(r).status('app').status, 'generating');
  await save(r, 'Run it with npm start on port 3000');
  assert.deepEqual(r.ctx.started, [id], 'the same text again is no news');
  await save(r, 'Run it with npm start on port 3000 and yarn too');
  assert.deepEqual(r.ctx.started, [id], 'no second generation task while one is open');
  assert.equal(gen(r).status('app').status, 'stale');
  assert.ok(r.ctx.sent.some((s) => s.msg.t === 'kanban.envProject'));
  // The forced one refuses while one is open and names it.
  assert.match(String(await gen(r).generate('app', WHO)), new RegExp(`#${id}`));
  // A generation that ended without publishing is a failure, not "generating" for ever.
  r.ctx.repo.updateTask(id, { status: 'done' });
  assert.equal(gen(r).status('app').status, 'none', 'the newer text was never tried');
  await save(r, 'Run it with npm start on port 3000 and yarn too');
  assert.equal(r.ctx.started.length, 2);
  r.ctx.repo.deleteTask(r.ctx.started[1]);
  assert.equal(gen(r).status('app').status, 'failed');
});

test('publishing needs passing draft runs on the same content', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Use the scripts', { testingInstructions: 'Run npm i and npm start, then test', generalInstructions: 'Be careful' });
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const dir = draftDirOf(r.ctx.filesDir, id);
  r.draft(dir);
  const refused = gen(r).publish(id, 'app', dir);
  assert.equal(typeof refused, 'string');
  for (const s of ['setup', 'app', 'cleanup']) assert.match(refused as string, new RegExp(s));
  await testProtocol(r, id, dir);
  // Any change of any file counts all the earlier runs for nothing.
  writeFileSync(path.join(dir, 'setup.sh'), '#!/bin/sh\necho changed\n');
  assert.match(String(gen(r).publish(id, 'app', dir)), /setup/);
  r.draft(dir, { tag: 'v2' });
  await testProtocol(r, id, dir);
  // The draft environment must have been cleaned last: a setup after the last cleanup is refused.
  const task = r.ctx.repo.getTask(id)!;
  const set = readDraftSet(dir) as Exclude<ReturnType<typeof readDraftSet>, string>;
  assert.equal(typeof r.plugin.core.run(task, 'setup', { dir: r.wsDir('gen'), repos: [] }, set), 'object');
  await r.plugin.core.runner.waitFor(id, 'setup', ['ok'], 5000);
  assert.match(String(gen(r).publish(id, 'app', dir)), /cleanup run must end after/);
  r.plugin.core.run(task, 'cleanup', { dir: r.wsDir('gen'), repos: [] }, set);
  await r.plugin.core.runner.waitFor(id, 'cleanup', ['ok'], 5000);
  // Another task can't publish.
  const other = r.task();
  assert.match(String(gen(r).publish(other.id, 'app', dir)), /Only the generation task/);
  writeFileSync(path.join(dir, 'instructions.json'), JSON.stringify({ testing: 'Use office-tasks env run app, then test', general: 'Be careful', repos: { app: 'About app', nope: 'x' } }));
  const done = gen(r).publish(id, 'app', dir);
  assert.ok(typeof done === 'object');
  assert.equal(done.scripts, 3);
  assert.equal(done.proposal, true);
  assert.match(done.notes.join(' '), /nope/);
  assert.equal(projectScripts(r.ctx.filesDir, 'app')?.manifest.scripts.length, 3);
  const st = gen(r).status('app');
  assert.equal(st.status, 'ready');
  assert.equal(st.hasProposal, true);
  assert.deepEqual(st.scripts.map((s) => s.id), ['setup', 'app', 'cleanup']);
  // The suggestion is stored; the settings are untouched.
  const p = gen(r).proposal('app');
  assert.deepEqual(p.proposal, { testing: 'Use office-tasks env run app, then test', repos: { app: 'About app' } });
  assert.deepEqual(p.current, { testing: 'Run npm i and npm start, then test', repos: { app: '' } });
  assert.equal(r.ctx.settings.project('app').testingInstructions, 'Run npm i and npm start, then test');
  assert.equal(r.ctx.settings.project('app').generalInstructions, 'Be careful');
  gen(r).dismissProposal('app');
  assert.equal(gen(r).status('app').hasProposal, false);
  // The text changes afterwards: the scripts are out of date, not gone.
  r.ctx.repo.updateTask(id, { status: 'done' });
  r.ctx.settings.setProject('app', { environmentInstructions: 'Use the scripts, differently' });
  assert.equal(gen(r).status('app').status, 'stale');
});

test('an emptied text takes the scripts away', { skip }, async (t) => {
  const r = envRig(t);
  r.publish();
  await save(r, 'x');
  r.publish();
  assert.ok(projectScripts(r.ctx.filesDir, 'app'));
  await save(r, '');
  assert.equal(projectScripts(r.ctx.filesDir, 'app'), undefined);
  assert.equal(gen(r).status('app').status, 'none');
  assert.equal(r.ctx.started.length, 1, 'emptying makes no task');
});

test('the current instruction texts reach the generator whole, as files the prompt points at', { skip }, async (t) => {
  const r = envRig(t);
  const long = `${'General rule. '.repeat(1200)}END`;
  await save(r, 'Run it with npm start', { generalInstructions: long });
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const prompt = readFileSync(generationFileOf(r.ctx.filesDir, id), 'utf8');
  const file = path.join(path.dirname(generationFileOf(r.ctx.filesDir, id)), 'env-current', 'general.md');
  assert.ok(prompt.includes(file));
  assert.ok(readFileSync(file, 'utf8').trim() === long.trim() && long.length > 6000, 'the whole text, more than the old clip');
  assert.ok(readFileSync(file, 'utf8').trim().endsWith('END'), 'nothing is cut off');
  assert.equal(readProjectRecord(r.ctx.filesDir, 'app')!.status, undefined, 'no stored status that can go stale');
});

test('the generation task ending without a publish tells the browsers', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Run it with npm start');
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  r.ctx.sent.length = 0;
  r.ctx.repo.updateTask(id, { status: 'archived' });
  await r.plugin.taskSeen!(id, false);
  const pushed = r.ctx.sent.filter((s) => s.msg.t === 'kanban.envProject');
  assert.equal(pushed.length, 1);
  assert.equal((pushed[0].msg as { status: { status: string } }).status.status, 'failed');
});

test('emptying the text revokes the open generation task; the next text gets a task of its own and old scripts never read as ready for it', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Text A');
  const a = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const dirA = draftDirOf(r.ctx.filesDir, a);
  r.draft(dirA, { tag: 'a' });
  await testProtocol(r, a, dirA);
  await save(r, '');
  assert.equal(gen(r).status('app').status, 'none');
  assert.match(String(gen(r).publish(a, 'app', dirA)), /removed .*Stop here/);
  assert.equal(projectScripts(r.ctx.filesDir, 'app'), undefined, 'nothing was published');
  // Saving B is news: a new task is made though A's task is still open, and A can't publish into B's place.
  await save(r, 'Text B');
  const b = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  assert.notEqual(b, a);
  assert.equal(gen(r).status('app').status, 'generating');
  assert.match(String(gen(r).publish(a, 'app', dirA)), /Only the generation task/);
});

test('a task publishes the source hash it was created for: scripts made for text A read stale under text B, never ready', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Text A');
  const a = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const dirA = draftDirOf(r.ctx.filesDir, a);
  r.draft(dirA, { tag: 'a' });
  await testProtocol(r, a, dirA);
  // The text changes while the task is open (it stays the only one), then the task publishes.
  r.ctx.settings.setProject('app', { environmentInstructions: 'Text B' });
  assert.equal(typeof gen(r).publish(a, 'app', dirA), 'object');
  assert.equal(readProjectRecord(r.ctx.filesDir, 'app')!.sourceHash, readProjectRecord(r.ctx.filesDir, 'app')!.genSource);
  assert.equal(gen(r).status('app').status, 'stale');
});

test('fixing a cleanup that failed lets the whole test protocol complete: the fixed draft\'s cleanup is tried on the old environment, then its setup, start, cleanup and a publish', { skip }, async (t) => {
  const r = envRig(t);
  await save(r, 'Use the scripts');
  const id = readProjectRecord(r.ctx.filesDir, 'app')!.genTaskId!;
  const dir = draftDirOf(r.ctx.filesDir, id);
  const task = r.ctx.repo.getTask(id)!;
  const ws = { dir: r.wsDir('gen'), repos: [] };
  const { core } = r.plugin;
  const set = () => readDraftSet(dir) as never;
  const run = async (script: string, want: string) => {
    assert.equal(typeof core.run(task, script, ws, set()), 'object', script);
    await core.runner.waitFor(id, script, [want, 'failed'], 5000);
    assert.equal(core.runner.state(id, script).status, want, script);
  };
  r.draft(dir, { tag: 'a', cleanupExit: 2 });
  await run('setup', 'ok');
  await run('cleanup', 'failed');
  r.draft(dir, { tag: 'b' });
  await run('cleanup', 'ok');
  await run('setup', 'ok');
  await run('app', 'ready');
  core.runner.stop(id, 'app');
  await core.runner.waitFor(id, 'app', ['stopped'], 5000);
  await run('cleanup', 'ok');
  assert.equal(typeof gen(r).publish(id, 'app', dir), 'object');
});
