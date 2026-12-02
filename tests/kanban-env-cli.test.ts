import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { UsageError, buildRequest, main as officeTasks, parseArgs } from '../bin/office-tasks.js';

const ENV = { AGENT_OFFICE_HOOK_URL: 'http://127.0.0.1:4455/', AGENT_OFFICE_WORKER_ID: 'w1', AGENT_OFFICE_HOOK_TOKEN: 'tok' };

test('env: the arguments become a request body', () => {
  assert.deepEqual(parseArgs(['env', 'list']), { cmd: 'env', op: 'list', body: { op: 'list' } });
  assert.deepEqual(parseArgs(['env', 'run', 'api']), { cmd: 'env', op: 'run', body: { op: 'run', script: 'api' }, wait: 100 });
  const draft = parseArgs(['env', 'run', '--draft', 'drafts/a', 'setup', '--wait', '30']);
  assert.deepEqual(draft, { cmd: 'env', op: 'run', body: { op: 'run', script: 'setup', draft: path.resolve('drafts/a') }, wait: 30 });
  assert.deepEqual(parseArgs(['env', 'run', 'setup', '--force']).body, { op: 'run', script: 'setup', force: true });
  assert.deepEqual(parseArgs(['env', 'run', 'api', '--in', 'pr-7']).body, { op: 'run', script: 'api', in: path.resolve('pr-7') });
  assert.throws(() => parseArgs(['env', 'stop', 'api', '--in', 'pr-7']), UsageError);
  assert.deepEqual(parseArgs(['env', 'wait', 'api', '--wait=5']).wait, 5);
  assert.deepEqual(parseArgs(['env', 'logs', 'api', '--from', '120']).body, { op: 'logs', script: 'api', from: 120 });
  assert.deepEqual(parseArgs(['env', 'status']).body, { op: 'status' });
  assert.deepEqual(parseArgs(['env', 'status', 'api']).body, { op: 'status', script: 'api' });
  assert.deepEqual(parseArgs(['env', 'info-set', 'Admin', 'a@b / pw', '--secret']).body, { op: 'info-set', label: 'Admin', value: 'a@b / pw', secret: true });
  assert.deepEqual(parseArgs(['env', 'info-set', 'Pw', '--', '-dash']).body, { op: 'info-set', label: 'Pw', value: '-dash' });
  assert.deepEqual(parseArgs(['env', 'publish', 'out/draft']).body, { op: 'publish', dir: path.resolve('out/draft') });
  for (const bad of [['env'], ['env', 'nope'], ['env', 'run'], ['env', 'run', 'a', 'b'], ['env', 'list', 'x'], ['env', 'run', 'a', '--wait', 'x'], ['env', 'stop', 'a', '--draft', 'd'], ['env', 'stop', 'a', '--force'], ['env', 'info-set', 'only-label']]) {
    assert.throws(() => parseArgs(bad), UsageError, bad.join(' '));
  }
});

test('env: the request goes to /office/tasks/env as a POST with the worker\'s token', () => {
  const r = buildRequest('env', { body: { op: 'list' } }, ENV);
  assert.equal(r.method, 'POST');
  assert.equal(r.url, 'http://127.0.0.1:4455/office/tasks/env?worker=w1');
  assert.equal(r.headers.authorization, 'Bearer tok');
  assert.equal(r.body, '{"op":"list"}');
  assert.equal(r.timeout, 15_000);
});

/** A script of a fake office: status answers one state per call, the log grows with them. */
function office(states: { status: string; exitCode?: number }[], logs: string[]) {
  const calls: Record<string, unknown>[] = [];
  let n = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { op: string; from?: number };
    calls.push(body);
    let answer: unknown = { ok: true };
    if (body.op === 'run') answer = { ok: true, state: { status: 'running' } };
    if (body.op === 'status') answer = { ok: true, state: states[Math.min(n++, states.length - 1)] };
    if (body.op === 'logs') {
      const text = logs.slice(0, n).join('');
      const from = body.from ?? 0;
      answer = { ok: true, text: text.slice(from), next: text.length, size: text.length };
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const run = async (argv: string[], o: ReturnType<typeof office>) => {
  const out: string[] = [];
  const sleeps: number[] = [];
  const code = await officeTasks(argv, { env: ENV, fetch: o.fetchImpl, out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`), sleep: async (ms: number) => void sleeps.push(ms) });
  return { code, out, sleeps };
};

test('env run: polls with short requests, prints the log as it grows and exits 0 when it is ok', async () => {
  const o = office([{ status: 'running' }, { status: 'running' }, { status: 'ok', exitCode: 0 }], ['one\ntw', 'o\n', 'three\n']);
  const r = await run(['env', 'run', 'setup'], o);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out.filter((l) => !l.startsWith('setup:')), ['one', 'two', 'three']);
  assert.equal(r.out.at(-1), 'setup: ok');
  assert.deepEqual(r.sleeps, [2000, 2000]);
  assert.deepEqual(o.calls.map((c) => c.op), ['run', 'status', 'logs', 'status', 'logs', 'status', 'logs']);
});

test('env run: failed is exit 1, ready is exit 0, still running when the wait is up is exit 3', async () => {
  assert.equal((await run(['env', 'run', 'api'], office([{ status: 'ready' }], ['up\n']))).code, 0);
  const failed = await run(['env', 'run', 'api'], office([{ status: 'running' }, { status: 'failed', exitCode: 3 }], ['boom\n']));
  assert.equal(failed.code, 1);
  assert.equal(failed.out.at(-1), 'api: failed (exit 3)');
  const slow = await run(['env', 'run', 'api', '--wait', '4'], office([{ status: 'running' }], ['']));
  assert.equal(slow.code, 3);
  assert.deepEqual(slow.sleeps, [2000, 2000]);
  assert.equal(slow.out.at(-1), 'api: still running: office-tasks env wait api');
  const waited = await run(['env', 'wait', 'api', '--wait', '0'], office([{ status: 'running' }], ['']));
  assert.equal(waited.code, 3);
  assert.equal((await run(['env', 'wait', 'api'], office([{ status: 'ok' }], ['']))).code, 0);
  assert.equal((await run(['env', 'wait', 'api'], office([{ status: 'stopped' }], ['']))).code, 1);
});

test('env: the plain commands print what the office says', async () => {
  const list = { ok: true, task: 7, project: 'app', workspace: '/wt/a', slot: 2, key: 'k', scripts: [{ id: 'setup', kind: 'setup', label: 'Set up', status: 'ok' }, { id: 'api', kind: 'start', label: 'API', status: 'ready', needs: ['db'], url: 'http://x' }], params: { OFFICE_ENV_SLOT: '2' }, info: [{ label: 'Login', value: 'a' }] };
  const fetchImpl = (async () => new Response(JSON.stringify(list), { status: 200 })) as unknown as typeof fetch;
  const out: string[] = [];
  assert.equal(await officeTasks(['env', 'list'], { env: ENV, fetch: fetchImpl, out: (s: string) => out.push(s), err: () => {} }), 0);
  assert.match(out[0], /Task #7 · project app · slot 2/);
  assert.match(out[0], /api \(start\) API: ready · needs db · http:\/\/x/);
  assert.match(out[0], /OFFICE_ENV_SLOT=2/);
  const bad = (async () => new Response(JSON.stringify({ error: 'Not published: setup has no passing run' }), { status: 409 })) as unknown as typeof fetch;
  const err: string[] = [];
  assert.equal(await officeTasks(['env', 'publish', '/tmp/d'], { env: ENV, fetch: bad, out: () => {}, err: (s: string) => err.push(s) }), 1);
  assert.match(err[0], /Not published/);
});

test('env run prints the note the office adds', async () => {
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body)) as { op: string };
    const answer = op === 'run' ? { ok: true, state: { status: 'ok' }, note: 'already set up; use --force to run it again' } : op === 'status' ? { ok: true, state: { status: 'ok' } } : { ok: true, text: '', next: 0, size: 0 };
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await run(['env', 'run', 'setup'], { calls: [], fetchImpl });
  assert.equal(r.code, 0);
  assert.ok(r.out.includes('already set up; use --force to run it again'));
});

test('env run ends at once on the office\'s own final answer, without following another worktree\'s state', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body)) as { op: string };
    calls.push(op);
    const answer = op === 'run' ? { ok: true, state: { status: 'ok' }, final: true, note: 'already set up; use --force to run it again' } : { ok: true, state: { status: 'failed', exitCode: 1 }, text: '', next: 0, size: 0 };
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await run(['env', 'run', 'setup'], { calls: [], fetchImpl });
  assert.equal(r.code, 0);
  assert.deepEqual(calls, ['run']);
});

test('env run follows the run it started by its id, with the script id the office says it started; env wait without one pins the latest run', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { op: string; runId?: string };
    bodies.push(body);
    const answer = body.op === 'run' ? { ok: true, script: 'setup2', runId: 'r1', state: { status: 'running' } }
      : body.op === 'status' ? { ok: true, runId: 'r9', state: { status: body.runId === 'r1' ? 'failed' : 'ok', exitCode: 2 } }
      : { ok: true, text: '', next: 0, size: 0, ...(body.runId === 'r1' ? { superseded: true } : {}) };
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await run(['env', 'run', 'setup'], { calls: [], fetchImpl });
  assert.equal(r.code, 1, 'the failure of run r1 is not hidden behind a later success');
  assert.ok(r.out.includes('setup2: running') && r.out.at(-1) === 'setup2: failed (exit 2)');
  assert.ok(r.out.some((l) => /replaced by a later run/.test(l)));
  assert.deepEqual(bodies.filter((b) => b.op !== 'run').map((b) => [b.op, b.script, b.runId]), [['status', 'setup2', 'r1'], ['logs', 'setup2', 'r1']]);
  bodies.length = 0;
  assert.equal((await run(['env', 'wait', 'api'], { calls: [], fetchImpl })).code, 0);
  assert.deepEqual(bodies.map((b) => [b.op, b.runId]), [['status', undefined], ['status', 'r9'], ['logs', 'r9']]);
  assert.deepEqual(parseArgs(['env', 'wait', 'api', '--run', 'r5']).body, { op: 'wait', script: 'api', runId: 'r5' });
  assert.deepEqual(parseArgs(['env', 'status', 'api', '--run', 'r5']).body, { op: 'status', script: 'api', runId: 'r5' });
  assert.throws(() => parseArgs(['env', 'run', 'api', '--run', 'r5']), UsageError);
});
