// The environment scripts in the browser, without the DOM (src/client/kanban/envmodel.ts): the status line of
// a project's scripts, when Regenerate can be pressed, the suggestion's fields and what Apply sends, and for
// the task's Environment tab whether it shows, an app's address and what a run's state reads as.

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupFailedTitle, dismissClosesWindows, envStatusLine, envTabShown, envUrl, leftoverRows, maskOf, proposalApply, proposalFields, regenerateBlock, runActions, runLabel, shortDir, type ProposalKey } from '../src/client/kanban/envmodel.js';
import { tabFor, TASK_TABS, visibleTabs } from '../src/client/kanban/model.js';
import { parseKanbanClientMsg } from '../src/shared/kanban/protocol.js';
import type { ProjectEnvStatus } from '../src/shared/kanban/env.js';
import type { ProjectRepo } from '../src/shared/kanban/types.js';

const status = (s: Partial<ProjectEnvStatus>): ProjectEnvStatus => ({ status: 'none', scripts: [], hasProposal: false, leftovers: [], ...s });
const scripts = [{ id: 'setup', label: 'Set up', kind: 'setup' as const }, { id: 'cleanup', label: 'Clean up', kind: 'cleanup' as const }];

test('the status line says where the project’s scripts stand', () => {
  assert.deepEqual(envStatusLine(status({})), { tone: 'none', label: 'No scripts', text: 'Save a text here and the office makes them.' });
  const gen = envStatusLine(status({ status: 'generating', genTaskId: 12 }));
  assert.deepEqual([gen.tone, gen.label, gen.taskId], ['busy', 'Generating', 12]);
  const ready = envStatusLine(status({ status: 'ready', genTaskId: 12, scripts }), '02/12/2026, 14:00');
  assert.deepEqual(ready, { tone: 'ok', label: 'Ready', text: '2 scripts, made 02/12/2026, 14:00.' }, 'a ready line names no task');
  assert.equal(envStatusLine(status({ status: 'ready', scripts: scripts.slice(0, 1) })).text, '1 script.');
  const stale = envStatusLine(status({ status: 'stale', scripts }));
  assert.deepEqual([stale.tone, stale.label], ['warn', 'Out of date']);
  assert.match(stale.text, /old scripts/);
  assert.doesNotMatch(envStatusLine(status({ status: 'stale' })).text, /old scripts/, 'nothing was made yet');
  const failed = envStatusLine(status({ status: 'failed', genTaskId: 7 }));
  assert.deepEqual([failed.tone, failed.label, failed.taskId], ['bad', 'Failed', 7]);
});

test('Regenerate waits for an admin, a saved text and the end of a running generation', () => {
  assert.equal(regenerateBlock(status({ status: 'ready' }), 'npm install', true), '');
  assert.equal(regenerateBlock(status({ status: 'failed' }), 'npm install', true), '');
  assert.match(regenerateBlock(status({ status: 'ready' }), 'npm install', false), /admins/);
  assert.match(regenerateBlock(status({ status: 'generating', genTaskId: 4 }), 'npm install', true), /#4/);
  assert.match(regenerateBlock(status({}), '  \n', true), /save them first/);
  assert.notEqual(regenerateBlock(null, 'npm install', true), '');
});

const repos: ProjectRepo[] = [
  { id: 'web', name: 'Web', kind: 'git', dir: '/code/web', primary: true, instructions: 'Old web text', detectedRemote: 'acme/web' },
  { id: 'api', name: 'API', kind: 'git', dir: '/code/api', primary: false, remote: 'acme/api', baseBranch: 'develop' },
];

test('a suggestion’s fields come in the page’s order with the text each would replace', () => {
  assert.deepEqual(proposalFields(null, {}, repos), []);
  const fields = proposalFields({ repos: { api: 'New api text', gone: 'x' }, prReview: 'Short review', general: '' }, { general: 'Long general', prReview: 'Long review', repos: { api: '' } }, repos);
  assert.deepEqual(fields.map((f) => f.key), ['general', 'prReview', 'repo:api', 'repo:gone']);
  assert.deepEqual(fields.map((f) => f.label), ['General instructions', 'Pull-request review', 'Repository API', 'Repository gone']);
  assert.deepEqual(fields[0], { key: 'general', label: 'General instructions', current: 'Long general', suggested: '' }, 'an emptied text is a suggestion too');
  assert.equal(fields[2].current, '');
});

test('Apply saves only the picked fields, and a repository’s text with the project’s whole list', () => {
  const fields = proposalFields({ general: 'G2', testing: 'T2', repos: { web: 'Web 2', api: '' } }, { general: 'G1', testing: 'T1', repos: { web: 'Old web text', api: '' } }, repos);
  const all = proposalApply(fields, new Set(fields.map((f) => f.key)), repos);
  assert.deepEqual(all.settings, { generalInstructions: 'G2', testingInstructions: 'T2' });
  assert.deepEqual(all.repos, [
    { id: 'web', name: 'Web', kind: 'git', dir: '/code/web', primary: true, instructions: 'Web 2' },
    { id: 'api', name: 'API', kind: 'git', dir: '/code/api', primary: false, remote: 'acme/api', baseBranch: 'develop' },
  ]);
  for (const msg of [{ t: 'kanban.project.settings.set', project: 'web', settings: all.settings }, { t: 'kanban.project.repos.set', project: 'web', repos: all.repos }]) assert.equal(typeof parseKanbanClientMsg({ ...msg, rid: 'k1' }), 'object', 'the office takes the message');

  const some = proposalApply(fields, new Set<ProposalKey>(['testing']), repos);
  assert.deepEqual(some, { settings: { testingInstructions: 'T2' } }, 'no repository picked: the list isn’t sent');
  assert.deepEqual(proposalApply(fields, new Set(), repos), {}, 'nothing picked: nothing saved');
  const onlyRepo = proposalApply(fields, new Set<ProposalKey>(['repo:api']), repos);
  assert.equal(onlyRepo.settings, undefined);
  assert.equal(onlyRepo.repos?.[0].instructions, 'Old web text', 'the other repository keeps its text');
});

test('the Environment tab shows only for a task whose project has scripts or that has an environment', () => {
  assert.equal(envTabShown(null), false);
  assert.equal(envTabShown({ scripts: [], info: [], slot: 0 }), false);
  assert.equal(envTabShown({ scripts: [{ id: 'setup', kind: 'setup', file: 's.sh', label: 'Set up', run: { status: 'idle' } }], info: [], slot: 0 }), true);
  assert.equal(envTabShown({ scripts: [], info: [{ label: 'Login', value: 'test' }], slot: 0 }), true);
  assert.ok(TASK_TABS.includes('env'));
  assert.ok(!visibleTabs(false).includes('env'), 'hidden unless the view says the task has one');
  assert.ok(!visibleTabs(true, false).includes('env'));
  assert.deepEqual(visibleTabs(false, true, true).filter((t) => t === 'images' || t === 'env' || t === 'prs'), ['images', 'env', 'prs']);
  assert.equal(tabFor('env', false), 'env', 'a link may ask for it before the office has answered');
});

test('an app’s address gets its variables, and is no link when one is missing or it isn’t a web address', () => {
  const params = { OFFICE_ENV_SLOT: '3', PORT_WEB: '3300' };
  assert.equal(envUrl('http://localhost:${PORT_WEB}/app?slot=${OFFICE_ENV_SLOT}', params), 'http://localhost:3300/app?slot=3');
  assert.equal(envUrl('http://localhost:3000', {}), 'http://localhost:3000');
  assert.equal(envUrl('http://localhost:${PORT_API}', params), '');
  assert.equal(envUrl('javascript:alert(${OFFICE_ENV_SLOT})', params), '');
  assert.equal(envUrl(undefined, params), '');
});

test('a run’s state reads as a pill, and its row offers Run or Stop', () => {
  assert.deepEqual(runLabel('setup', { status: 'idle' }), { text: 'Not run', tone: 'none' });
  assert.deepEqual(runLabel('setup', { status: 'running' }), { text: 'Running', tone: 'busy' });
  assert.deepEqual(runLabel('start', { status: 'running' }), { text: 'Starting', tone: 'busy' });
  assert.deepEqual(runLabel('start', { status: 'ready' }), { text: 'Ready', tone: 'ok' });
  assert.deepEqual(runLabel('setup', { status: 'ok', exitCode: 0 }), { text: 'Done', tone: 'ok' });
  assert.deepEqual(runLabel('setup', { status: 'failed', exitCode: 3 }), { text: 'Failed (exit 3)', tone: 'bad' });
  assert.deepEqual(runLabel('start', { status: 'failed' }), { text: 'Failed', tone: 'bad' });
  assert.deepEqual(runLabel('start', { status: 'stopped' }), { text: 'Stopped', tone: 'none' });

  assert.deepEqual(runActions('start', { status: 'ready' }), { run: false, stop: true });
  assert.deepEqual(runActions('start', { status: 'running' }), { run: false, stop: true });
  assert.deepEqual(runActions('start', { status: 'stopped' }), { run: true, stop: false });
  assert.deepEqual(runActions('setup', { status: 'running' }), { run: false, stop: false }, 'only an app is stopped');
  assert.deepEqual(runActions('cleanup', { status: 'failed' }), { run: true, stop: false });
  assert.deepEqual(runActions('start', { status: 'ready' }, true), { run: false, stop: true });
  assert.equal(runActions('setup', { status: 'ok' }, true).run, false, 'nothing else starts while the cleanup runs');
  assert.equal(runActions('cleanup', { status: 'failed' }, true).run, true);
});

test('a failed cleanup says how often it failed, and the kept environments list as rows with Retry and, for admins, Release', () => {
  assert.equal(cleanupFailedTitle({ exitCode: 4 }, 0), 'The cleanup failed (exit 4)');
  assert.equal(cleanupFailedTitle({ exitCode: 4 }, 1), 'The cleanup failed (exit 4)');
  assert.equal(cleanupFailedTitle({ exitCode: 4 }, 3), 'The cleanup failed 3 times (exit 4)');
  assert.equal(cleanupFailedTitle({}, 2), 'The cleanup failed twice');

  assert.deepEqual(leftoverRows(null, true), []);
  assert.deepEqual(leftoverRows(status({ scripts }), true), []);
  const rows = leftoverRows(status({ scripts, leftovers: [{ taskId: 4, failures: 1, removed: false }, { taskId: 9, failures: 3, removed: true }] }), false);
  assert.deepEqual(rows, [
    { taskId: 4, name: 'Task #4', link: true, said: 'Cleanup failed once', release: false },
    { taskId: 9, name: 'Removed task #9', link: false, said: 'Cleanup failed 3 times', release: false },
  ]);
  const admin = leftoverRows(status({ leftovers: [{ taskId: 4, failures: 2, removed: false }] }), true);
  assert.equal(admin[0].release, true, 'the rows don\'t depend on the project having a cleanup script: Retry is the task\'s own');
  assert.equal(typeof parseKanbanClientMsg({ t: 'kanban.env.release', task: 4, rid: 'k1' }), 'object');
});

test('a folder is named by its last two parts, and a secret is masked without giving its length away', () => {
  assert.equal(shortDir('/Users/me/code/web.worktrees/sprocket-12ab/'), 'web.worktrees/sprocket-12ab');
  assert.equal(shortDir('web'), 'web');
  assert.equal(shortDir(undefined), '');
  assert.equal(maskOf('x').length, 6);
  assert.equal(maskOf('a-very-long-secret-value-indeed').length, 12);
});

test('closing the release or cleanup question by its ✕ or Esc also closes the windows behind it in the 3D office only', () => {
  assert.equal(dismissClosesWindows(true), true, 'in the office: back to mouse-look at once');
  assert.equal(dismissClosesWindows(false), false, 'on the kanban page the task or the settings stay');
});
