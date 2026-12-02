// The marks a run leaves on its task's environment (envstate.ts), as plain state changes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runChanged, runStarted, runStarting, type RunRecord } from '../src/server/kanban/integrations/env/envstate.js';
import type { TaskEnvState } from '../src/server/kanban/integrations/env/store.js';

const fresh = (): TaskEnvState => ({ slot: 1, prepared: [], runs: {} });
const run = (kind: 'setup' | 'start' | 'cleanup', status: RunRecord['state']['status'], more: Partial<RunRecord> = {}): RunRecord => ({
  script: { id: kind, kind },
  state: { status, hash: 'h1' },
  workspace: '/missing/a',
  setupIds: ['setup'],
  ...more,
});

test('a setup makes the environment dirty when it starts and prepared only when it has succeeded', () => {
  const s = fresh();
  runStarting(s, 'setup', '/missing/a', 'h1');
  assert.equal(s.dirty, 'h1');
  assert.deepEqual(s.prepared, []);
  runChanged(s, run('setup', 'failed'));
  assert.deepEqual(s.prepared, [], 'a failed setup prepares nothing');
  assert.equal(s.dirty, 'h1', 'what it made half-way may exist');
  runChanged(s, run('setup', 'ok'));
  assert.deepEqual(s.prepared, ['/missing/a']);
  assert.equal(s.preparedHash?.['/missing/a'], 'h1');
  // Run again: the mark of the earlier success goes until this one has succeeded.
  runStarting(s, 'setup', '/missing/a', 'h1');
  assert.deepEqual(s.prepared, []);
});

test('a cleanup takes the prepared marks away when it starts; only one that succeeds makes the environment clean', () => {
  const s = fresh();
  runStarting(s, 'setup', '/missing/a', 'h1');
  runChanged(s, run('setup', 'ok'));
  runStarting(s, 'cleanup', '/missing/a', 'h1');
  assert.deepEqual(s.prepared, []);
  assert.equal(s.dirty, 'h1');
  runChanged(s, run('cleanup', 'failed'));
  runChanged(s, run('cleanup', 'stopped'));
  assert.equal(s.dirty, 'h1');
  assert.equal(s.cleanupFailures, 2);
  runChanged(s, run('cleanup', 'ok'));
  assert.equal(s.dirty, undefined);
  assert.equal(s.cleanupFailures, undefined);
  assert.equal(s.runs.setup.cleaned, true, 'the setup reads idle; its run stays as evidence');
});

test('the environment\'s variables and folder are those of the process started last: a run that ends, or never started, claims nothing', () => {
  const s = fresh();
  runStarted(s, '/missing/a', { OFFICE_WORKSPACE_DIR: '/missing/a' });
  runChanged(s, run('start', 'ready'));
  // Another worktree is set up while the app of the first one still runs.
  runStarted(s, '/missing/b', { OFFICE_WORKSPACE_DIR: '/missing/b' });
  runChanged(s, run('setup', 'ok', { workspace: '/missing/b' }));
  // The old app is stopped: its end is recorded, the environment stays the last started one's.
  runChanged(s, run('start', 'stopped'));
  // A setup that was refused before its process started.
  runChanged(s, run('setup', 'failed', { workspace: '/missing/c' }));
  assert.equal(s.workspace, '/missing/b');
  assert.equal(s.params?.OFFICE_WORKSPACE_DIR, '/missing/b');
  assert.equal(s.runs.start.status, 'stopped');
  assert.equal(s.runs.setup.status, 'failed', 'the attempt is on record');
});
