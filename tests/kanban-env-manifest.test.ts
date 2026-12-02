import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEnvManifest } from '../src/shared/kanban/env.js';
import { parseKanbanClientMsg } from '../src/shared/kanban/protocol.js';

const sc = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({ id, kind, file: `${id}.sh`, label: id, ...(kind === 'start' ? { ready: { log: 'up', timeoutSec: 5 } } : {}), ...extra });
const base = () => ({ version: 1, scripts: [sc('setup', 'setup'), sc('api', 'start', { ready: { log: 'listening', timeoutSec: 60 }, url: 'http://localhost:${PORT}' }), sc('web', 'start', { needs: ['api'] }), sc('cleanup', 'cleanup')] });
const refused = (m: unknown, why: RegExp) => {
  const r = parseEnvManifest(m);
  assert.equal(typeof r, 'string', JSON.stringify(m));
  assert.match(r as string, why);
};

test('a good manifest is accepted as it is', () => {
  const r = parseEnvManifest(base());
  assert.equal(typeof r, 'object');
  assert.equal((r as { scripts: unknown[] }).scripts.length, 4);
});

test('the manifest is strict about versions, kinds, ids and files', () => {
  refused({ ...base(), version: 2 }, /version/);
  refused('x', /object/);
  refused({ version: 1, scripts: [sc('setup', 'setup')] }, /exactly one cleanup/);
  refused({ version: 1, scripts: [sc('setup', 'setup'), sc('b', 'setup'), sc('cleanup', 'cleanup')] }, /exactly one setup/);
  const withScript = (s: unknown) => ({ version: 1, scripts: [sc('setup', 'setup'), s, sc('cleanup', 'cleanup')] });
  refused(withScript(sc('Bad', 'start')), /id must match/);
  refused(withScript(sc('setup', 'start')), /used twice/);
  refused(withScript(sc('a', 'run')), /kind/);
  for (const file of ['../x.sh', 'a/b.sh', '.hidden', 'a\\b.sh', '']) refused(withScript({ ...sc('a', 'start'), file }), /bare file name/);
  refused(withScript(sc('a', 'start', { label: 'x'.repeat(81) })), /label/);
  refused(withScript(sc('a', 'start', { ready: { log: '(', timeoutSec: 5 } })), /regular expression/);
  refused(withScript(sc('a', 'start', { ready: { log: 'x', timeoutSec: 1801 } })), /timeoutSec/);
  refused(withScript(sc('a', 'start', { ready: { log: 'x', timeoutSec: 0 } })), /timeoutSec/);
  refused(withScript({ ...sc('a', 'start'), ready: undefined }), /needs ready/);
  refused(withScript(sc('a', 'start', { needs: ['ghost'] })), /isn't a start script/);
  refused(withScript(sc('a', 'start', { needs: ['setup'] })), /isn't a start script/);
});

test('needs may not go in a circle, and there are at most 20 scripts', () => {
  refused({ version: 1, scripts: [sc('setup', 'setup'), sc('a', 'start', { needs: ['b'] }), sc('b', 'start', { needs: ['a'] }), sc('cleanup', 'cleanup')] }, /circle/);
  const many = Array.from({ length: 19 }, (_, i) => sc(`s${i}`, 'start'));
  assert.equal(typeof parseEnvManifest({ version: 1, scripts: [sc('setup', 'setup'), ...many.slice(0, 18), sc('cleanup', 'cleanup')] }), 'object');
  refused({ version: 1, scripts: [sc('setup', 'setup'), ...many, sc('cleanup', 'cleanup')] }, /At most 20/);
});

test('the env messages parse through the kanban gate', () => {
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.get', task: 4, rid: 'r' }), { t: 'kanban.env.get', task: 4, rid: 'r' });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.run', task: 4, script: 'api' }), { t: 'kanban.env.run', task: 4, script: 'api' });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.stop', task: 4, script: 'api' }), { t: 'kanban.env.stop', task: 4, script: 'api' });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.log', task: 4, script: 'api', from: 10 }), { t: 'kanban.env.log', task: 4, script: 'api', from: 10 });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.generate', project: 'app' }), { t: 'kanban.env.generate', project: 'app' });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.release', task: 4 }), { t: 'kanban.env.release', task: 4 });
  assert.deepEqual(parseKanbanClientMsg({ t: 'kanban.env.cleanup', task: 4, script: 'x' }), { t: 'kanban.env.cleanup', task: 4 });
  for (const t of ['kanban.env.project.get', 'kanban.env.proposal.get', 'kanban.env.proposal.dismiss']) assert.deepEqual(parseKanbanClientMsg({ t, project: 'app' }), { t, project: 'app' });
  for (const bad of [{ t: 'kanban.env.get', task: 'x' }, { t: 'kanban.env.run', task: 4, script: '../x' }, { t: 'kanban.env.log', task: 4, script: 'a', from: -1 }, { t: 'kanban.env.generate', project: 'No Good' }]) {
    assert.equal(typeof parseKanbanClientMsg(bad), 'string', JSON.stringify(bad));
  }
});
