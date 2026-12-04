import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envKey, envParams, repoVar, taskWorkspace } from '../src/server/kanban/integrations/env/params.js';
import { allocateSlot, getInfo, hasTaskEnv, listTaskEnvIds, removeTaskEnv, setInfo, taskEnvDir } from '../src/server/kanban/integrations/env/store.js';
import type { FloorDef } from '../src/server/building.js';

const filesDir = () => mkdtempSync(path.join(os.tmpdir(), 'env-params-'));
const def = (): FloorDef => ({ id: 'app', name: 'app', dir: '/code/app', palette: 0, addedBy: 'x', addedAt: 1 }) as FloorDef;

test('the key is the ticket as a slug, or the task number', () => {
  assert.equal(envKey({ id: 535, ticket: 'UYT-1415' }), 'uyt_1415_535');
  assert.equal(envKey({ id: 535, ticket: 'gh:acme/web#7' }), 'gh_acme_web_7_535');
  assert.equal(envKey({ id: 535 }), '535');
  assert.notEqual(envKey({ id: 1, ticket: 'UYT-1' }), envKey({ id: 2, ticket: 'UYT-1' }));
  assert.equal(envKey({ id: 7, ticket: 'a'.repeat(40) }), `${'a'.repeat(20)}_7`);
  assert.equal(envKey({ id: 535, ticket: '--' }), '535');
  assert.equal(repoVar('my-api.v2'), 'MY_API_V2');
});

test('the variables of a single-repository and a multi-repository task', () => {
  const dir = filesDir();
  const one = envParams({ filesDir: dir, task: { id: 7, project: 'app', ticket: 'A-1', branch: 'feat', phase: 'implement' }, slot: 3, workspace: { dir: '/wt/app', repos: [{ id: 'app', dir: '/wt/app', mainDir: '/code/app' }] } });
  assert.equal(one.OFFICE_TASK_ID, '7');
  assert.equal(one.OFFICE_TASK_KEY, 'a_1_7');
  assert.equal(one.OFFICE_ENV_SLOT, '3');
  assert.equal(one.OFFICE_WORKSPACE_DIR, '/wt/app');
  assert.equal(one.OFFICE_REPO_APP_DIR, '/wt/app');
  assert.equal(one.OFFICE_CHECKOUT_APP_DIR, '/code/app');
  assert.equal(one.OFFICE_TASK_REPOS, 'app');
  assert.equal(one.OFFICE_TASK_PRS, '');
  assert.equal(one.OFFICE_ENV_DIR, taskEnvDir(dir, 7));
  assert.equal(one.OFFICE_ENV_INFO_FILE, path.join(taskEnvDir(dir, 7), 'info.json'));
  const two = envParams({ filesDir: dir, task: { id: 8, project: 'app', prs: [{ repoId: 'api', number: 12 }, { repoId: 'web', number: 3 }] }, slot: 1, workspace: { dir: '/wt', repos: [{ id: 'api', dir: '/wt/api', mainDir: '/c/api' }, { id: 'web-ui', dir: '/wt/web', mainDir: '/c/web' }] } });
  assert.equal(two.OFFICE_TASK_KEY, '8');
  assert.equal(two.OFFICE_TASK_TICKET, '');
  assert.equal(two.OFFICE_TASK_TICKETS, '');
  const many = envParams({ filesDir: dir, task: { id: 9, project: 'app', ticket: 'UYT-1', tickets: [{ key: 'UYT-1' }, { key: 'gh:o/r#2' }] }, slot: 1, workspace: { dir: '/wt', repos: [] } });
  assert.equal(many.OFFICE_TASK_TICKET, 'UYT-1');
  assert.equal(many.OFFICE_TASK_TICKETS, 'UYT-1,gh:o/r#2');
  assert.equal(many.OFFICE_TASK_KEY, 'uyt_1_9');
  assert.equal(two.OFFICE_TASK_REPOS, 'api,web-ui');
  assert.equal(two.OFFICE_TASK_PRS, 'api#12,web#3');
  assert.equal(two.OFFICE_REPO_WEB_UI_DIR, '/wt/web');
  assert.equal(two.OFFICE_CHECKOUT_API_DIR, '/c/api');
  rmSync(dir, { recursive: true, force: true });
});

test('repositories whose ids only differ by -main keep their folders apart: worktree and main checkout have names that never meet', () => {
  const dir = filesDir();
  const repos = [{ id: 'api', dir: '/wt/api', mainDir: '/c/api' }, { id: 'api-main', dir: '/wt/api-main', mainDir: '/c/api-main' }, { id: 'main', dir: '/wt/main', mainDir: '/c/main' }];
  const p = envParams({ filesDir: dir, task: { id: 7, project: 'app' }, slot: 1, workspace: { dir: '/wt', repos } });
  assert.deepEqual(
    [p.OFFICE_REPO_API_DIR, p.OFFICE_CHECKOUT_API_DIR, p.OFFICE_REPO_API_MAIN_DIR, p.OFFICE_CHECKOUT_API_MAIN_DIR, p.OFFICE_REPO_MAIN_DIR, p.OFFICE_CHECKOUT_MAIN_DIR],
    ['/wt/api', '/c/api', '/wt/api-main', '/c/api-main', '/wt/main', '/c/main'],
  );
  // Ids that differ only in how many dashes they have.
  const two = envParams({ filesDir: dir, task: { id: 7, project: 'app' }, slot: 1, workspace: { dir: '/wt', repos: [{ id: 'api-main', dir: '/wt/one', mainDir: '/c/one' }, { id: 'api--main', dir: '/wt/two', mainDir: '/c/two' }] } });
  assert.deepEqual([two.OFFICE_REPO_API_MAIN_DIR, two.OFFICE_CHECKOUT_API_MAIN_DIR, two.OFFICE_REPO_API__MAIN_DIR, two.OFFICE_CHECKOUT_API__MAIN_DIR], ['/wt/one', '/c/one', '/wt/two', '/c/two']);
  rmSync(dir, { recursive: true, force: true });
});

test('a task without a workspace works in the checkouts', () => {
  const w = taskWorkspace(def(), { repoIds: null, workspace: undefined });
  assert.equal(w.dir, '/code/app');
  assert.deepEqual(w.repos.map((r) => [r.dir, r.mainDir]), [['/code/app', '/code/app']]);
});

test('slots: the smallest free one, kept until the environment is removed and then free again', () => {
  const dir = filesDir();
  assert.equal(allocateSlot(dir, 10), 1);
  assert.equal(allocateSlot(dir, 11), 2);
  assert.equal(allocateSlot(dir, 12), 3);
  assert.equal(allocateSlot(dir, 11), 2, 'stable once allocated');
  removeTaskEnv(dir, 11);
  assert.equal(hasTaskEnv(dir, 11), false);
  assert.equal(allocateSlot(dir, 13), 2, 'the freed one is the smallest');
  assert.equal(allocateSlot(dir, 10), 1);
  assert.deepEqual(listTaskEnvIds(dir).sort(), [10, 12, 13]);
  rmSync(dir, { recursive: true, force: true });
});

test('info items are keyed by label and capped', () => {
  const dir = filesDir();
  assert.match(setInfo(dir, 5, { label: 'a', value: 'b' }) as string, /no environment/);
  allocateSlot(dir, 5);
  setInfo(dir, 5, { label: 'user', value: 'admin' });
  setInfo(dir, 5, { label: 'pw', value: 'x', secret: true });
  setInfo(dir, 5, { label: 'user', value: 'root' });
  assert.deepEqual(getInfo(dir, 5), [{ label: 'user', value: 'root' }, { label: 'pw', value: 'x', secret: true }]);
  assert.match(setInfo(dir, 5, { label: 'v', value: 'x'.repeat(2001) }) as string, /at most/);
  rmSync(dir, { recursive: true, force: true });
});
