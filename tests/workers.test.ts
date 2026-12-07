import test from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, appendFileSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Ledger } from '../src/server/usage.js';
import { CARRY_ON_PROMPT, WorkerManager, type WorkerEvents } from '../src/server/workers.js';
import { askedQuestion, heardQuestion } from '../src/server/kanban/engine/signals.js';
import type { Worker, WorkerObservation } from '../src/server/workers/types.js';
import { checkAnswered, hookHeard } from '../src/server/workers/answered.js';
import { claudeAsking, claudeBlocked } from '../src/server/providers/claude.js';
import { asking, fakeClaude } from './support/claude-version.js';
import { flushScreens, newTerm } from '../src/server/workers/terminal.js';
import { Worktrees } from '../src/server/worktrees.js';
import type { AgentProvider, WorkerInfo, WorkerStatus } from '../src/shared/protocol.js';
import type { PromptSource } from '../src/server/prompts.js';
import { PROMPTS } from '../src/shared/prompts.js';
import { stationBrief } from '../src/server/stations.js';

type Invocation = {
  kind: string;
  args: string[];
  stdin?: string;
  env: {
    workerId?: string;
    hookToken?: string;
    hookUrl?: string;
    opencodeConfig?: string;
    grokHome?: string;
    grokAuth?: string;
    xdgConfig?: string;
    xdgData?: string;
    xdgState?: string;
    path?: string;
  };
};

type Fixture = {
  root: string;
  data: string;
  log: string;
  claude: string;
  opencode: string;
  codex: string;
  grok: string;
  muse: string;
  custom: string;
  read(): Invocation[];
  close(): void;
};

/** Keep provider CLIs in this test fixture from seeing a user's config or credentials. */
function isolateProviderEnvironment(f: Fixture, t: { after(fn: () => void): void }) {
  const previous = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    GROK_HOME: process.env.GROK_HOME,
    FAKE_AGENT_EXIT_DIR: process.env.FAKE_AGENT_EXIT_DIR,
  };
  const home = path.join(f.root, 'home');
  const config = path.join(f.root, 'config');
  const data = path.join(f.root, 'xdg-data');
  const state = path.join(f.root, 'xdg-state');
  const cache = path.join(f.root, 'xdg-cache');
  process.env.PATH = `${path.dirname(f.claude)}${path.delimiter}${previous.PATH ?? ''}`;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = config;
  process.env.XDG_DATA_HOME = data;
  process.env.XDG_STATE_HOME = state;
  process.env.XDG_CACHE_HOME = cache;
  process.env.CLAUDE_CONFIG_DIR = path.join(config, 'claude');
  process.env.OPENCODE_CONFIG_DIR = path.join(config, 'opencode');
  process.env.CODEX_HOME = path.join(config, 'codex');
  process.env.GROK_HOME = path.join(home, '.grok');
  process.env.FAKE_AGENT_EXIT_DIR = path.join(f.root, 'leave');
  // Delete by variable name only. Do not read or log any credential value.
  for (const key of Object.keys(process.env)) {
    // These are the office hook variables used by the in-process OpenCode
    // plugin test; they are synthetic protocol values, not provider secrets.
    if (key.startsWith('AGENT_OFFICE_')) continue;
    if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD|CREDENTIAL|TOKEN)/i.test(key)) delete process.env[key];
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const fakeAgent = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const log = process.env.FAKE_AGENT_LOG;
const kind = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const record = (extra = {}) => fs.appendFileSync(log, JSON.stringify({
  kind,
  args,
  ...extra,
  env: {
    workerId: process.env.AGENT_OFFICE_WORKER_ID,
    hookToken: process.env.AGENT_OFFICE_HOOK_TOKEN,
    hookUrl: process.env.AGENT_OFFICE_HOOK_URL,
    opencodeConfig: process.env.OPENCODE_CONFIG_CONTENT,
    grokHome: process.env.GROK_HOME,
    grokAuth: process.env.GROK_AUTH_PATH,
    xdgConfig: process.env.XDG_CONFIG_HOME,
    xdgData: process.env.XDG_DATA_HOME,
    xdgState: process.env.XDG_STATE_HOME,
    path: process.env.PATH,
  },
}) + '\\n');
record();

// The task namer invokes Claude as a non-interactive JSON command. Keep that
// invocation deterministic and separate from the worker's real PTY process.
if (args.includes('--output-format')) {
  process.stdout.write(JSON.stringify({ structured_output: { name: 'Fake Task', summary: 'Recording a deterministic test task' } }));
  process.exit(0);
}

process.stdout.write('fake-agent-ready\\r\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => record({ stdin: chunk }));
process.stdin.resume();
const delay = Number(process.env.FAKE_AGENT_EXIT_MS || 0);
if (delay > 0) setTimeout(() => process.exit(0), delay).unref();
// Or on the test's word: a file named after the worker (see leave) ends it, when the test is ready for that.
const leaveFile = process.env.FAKE_AGENT_EXIT_DIR && path.join(process.env.FAKE_AGENT_EXIT_DIR, String(process.env.AGENT_OFFICE_WORKER_ID));
if (leaveFile) setInterval(() => { try { fs.unlinkSync(leaveFile); process.exit(0); } catch {} }, 10).unref();
`;

function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-office-workers-'));
  const data = path.join(root, 'data');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'invocations.jsonl');
  const claude = path.join(bin, 'claude');
  const opencode = path.join(bin, 'opencode');
  const custom = path.join(bin, 'custom-agent');
  const codex = path.join(bin, 'codex');
  const grok = path.join(bin, 'grok');
  const muse = path.join(bin, 'muse');
  mkdirSync(data, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(root, 'leave'), { recursive: true });
  writeFileSync(claude, fakeAgent, { mode: 0o700 });
  writeFileSync(opencode, fakeAgent, { mode: 0o700 });
  writeFileSync(custom, fakeAgent, { mode: 0o700 });
  writeFileSync(codex, fakeAgent, { mode: 0o700 });
  writeFileSync(grok, fakeAgent, { mode: 0o700 });
  writeFileSync(muse, fakeAgent, { mode: 0o700 });
  chmodSync(claude, 0o700);
  chmodSync(opencode, 0o700);
  chmodSync(custom, 0o700);
  chmodSync(grok, 0o700);
  chmodSync(muse, 0o700);
  writeFileSync(log, '');
  return {
    root,
    data,
    log,
    claude,
    opencode,
    codex,
    grok,
    muse,
    custom,
    read() {
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Invocation);
    },
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function events(updates: WorkerInfo[]): WorkerEvents {
  return {
    update: (info) => updates.push(info),
    remove() {},
    data() {},
    screen() {},
    toast() {},
  };
}

function ledger(data: string): Ledger {
  return new Ledger(data, { pauseHiring: false }, () => {}, () => {});
}

function manager(f: Fixture, cmd: string, updates: WorkerInfo[], args = ['--from-test']) {
  return new WorkerManager(f.root, f.data, cmd, args, { url: 'http://127.0.0.1:1', token: '' }, events(updates), ledger(f.data));
}

async function waitFor<T>(read: () => T, predicate: (value: T) => boolean, timeout = 4000): Promise<T> {
  const end = Date.now() + timeout;
  let value = read();
  while (!predicate(value) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    value = read();
  }
  assert.ok(predicate(value), 'timed out waiting for fake agent state');
  return value;
}

/** Has the fake agent of worker `id` end its process now (its status then reads `exited`), instead of after a time the test would have to sit through. */
function leave(f: Fixture, id: string) {
  writeFileSync(path.join(f.root, 'leave', id), '');
}

function hasPrompt(invocation: Invocation, prompt: string): boolean {
  return invocation.args.includes(prompt) || invocation.stdin?.includes(prompt) === true;
}

test('Claude workers use the configured executable, pass prompts and resume ids, and stay hook-operational', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_EXIT_MS = '180';
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.claude, updates);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'initial Claude prompt');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;
  const first = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'claude' && r.args.includes('--settings')));
  const firstWorker = first.find((r) => r.kind === 'claude' && r.args.includes('--settings'))!;
  assert.ok(firstWorker.args.includes('--from-test'));
  assert.ok(hasPrompt(firstWorker, 'initial Claude prompt'));
  assert.equal(firstWorker.env.workerId, worker.id);
  assert.ok(firstWorker.env.hookToken);

  assert.equal(workers.handleHook(worker.id, firstWorker.env.hookToken!, 'SessionStart', { session_id: 'claude-session-1' }), true);
  assert.equal(workers.get(worker.id)?.status, 'idle');
  await waitFor(() => workers.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(workers.resume(worker.id), undefined);
  const resumed = await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'claude' && r.args.includes('--settings')).length >= 2);
  const secondWorker = resumed.filter((r) => r.kind === 'claude' && r.args.includes('--settings'))[1];
  assert.ok(secondWorker.args.includes('--resume'));
  assert.ok(secondWorker.args.includes('claude-session-1'));
  assert.equal(secondWorker.args.includes('initial Claude prompt'), false);

  // The Claude hook remains accepted after a resume and updates the activity state.
  assert.equal(workers.handleHook(worker.id, firstWorker.env.hookToken!, 'UserPromptSubmit', { prompt: 'follow-up' }), true);
  assert.equal(workers.get(worker.id)?.activity, 'follow-up');

  // Selecting the alternate provider uses its binary with a clean argument set.
  const alternate = workers.spawn('desk-4', 'test', 'alternate provider prompt', false, 'agent', 'opencode');
  assert.equal(typeof alternate, 'object');
  if (typeof alternate !== 'string') {
    const alternateRecords = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'opencode'));
    const alternateInvocation = alternateRecords.find((r) => r.kind === 'opencode')!;
    assert.equal(alternateInvocation.args.includes('--from-test'), false);
    assert.equal(alternateInvocation.args.includes('--settings'), false);
    assert.ok(hasPrompt(alternateInvocation, 'alternate provider prompt'));
    await workers.kill(alternate.id);
  }
  // Only a hire that says so is a person's: the kanban's, the queue's and an agent's hires aren't.
  assert.equal(worker.byPerson, undefined);
  const byPerson = workers.spawn('desk-5', 'Boss', 'a person hired me', false, 'agent', 'opencode', undefined, undefined, undefined, undefined, [], undefined, { byPerson: true });
  assert.equal(typeof byPerson === 'string' ? byPerson : byPerson.byPerson, true);
  if (typeof byPerson !== 'string') await workers.kill(byPerson.id);
});

test('OpenCode workers use OpenCode-only hooks/config, never invoke Claude naming, and restore provider sessions', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.opencode, updates);
  t.after(() => workers.shutdown());
  assert.equal(workers.defaultProvider, 'opencode');
  const worker = workers.spawn('desk-2', 'test', 'initial OpenCode prompt');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;

  const first = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'opencode'));
  const firstWorker = first.find((r) => r.kind === 'opencode')!;
  assert.ok(firstWorker.args.includes('--from-test'));
  assert.ok(hasPrompt(firstWorker, 'initial OpenCode prompt'));
  const initialTask = workers.get(worker.id)?.task;
  assert.ok(initialTask);
  assert.equal(firstWorker.args.includes('--settings'), false);
  assert.equal(firstWorker.env.workerId, worker.id);
  assert.ok(firstWorker.env.hookToken);
  assert.ok(firstWorker.env.opencodeConfig?.includes('agent-office-opencode'));
  // The office's MCP server, which OpenCode runs with the worker's environment.
  const mcp = JSON.parse(firstWorker.env.opencodeConfig!).mcp?.['agent-office'];
  assert.deepEqual(mcp?.command?.slice(-1), ['mcp']);
  assert.ok(mcp?.command?.[1].endsWith(path.join('bin', 'office-workers.js')));
  assert.equal(first.filter((r) => r.kind === 'claude').length, 0, 'OpenCode must not launch the Claude task namer');

  const transcript = path.join(f.root, 'must-not-be-read.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { id: 'x', model: 'opus', usage: { input_tokens: 9000, output_tokens: 1000 } } }) + '\n');
  assert.equal(workers.handleOpenCodeHook(worker.id, 'wrong-token', { type: 'session', sessionId: 'oc-1', status: 'starting' }), false);
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'session', sessionId: 'oc-1', status: 'starting', transcript_path: transcript }), true);
  assert.equal(workers.get(worker.id)?.status, 'idle');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'prompt', sessionId: 'oc-1', status: 'working', prompt: 'do the thing' }), true);
  assert.equal(workers.get(worker.id)?.status, 'working');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'permission', sessionId: 'oc-1', status: 'needs_input', detail: 'write file' }), true);
  assert.equal(workers.get(worker.id)?.status, 'needs_input');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'error', sessionId: 'oc-1', status: 'done', detail: 'provider unavailable' }), true);
  assert.equal(workers.get(worker.id)?.status, 'needs_input');
  assert.equal(workers.get(worker.id)?.activity, 'provider unavailable');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'prompt', sessionId: 'oc-1', status: 'working', prompt: 'retry the thing' }), true);
  assert.equal(workers.get(worker.id)?.status, 'working');
  // A fresh root session is accepted at the start of a new OpenCode turn.
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'session', sessionId: 'oc-child', status: 'starting' }), true);
  assert.equal(workers.get(worker.id)?.sessionId, 'oc-child');
  assert.equal(workers.get(worker.id)?.task, undefined, 'a new OpenCode session starts a new task card');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'prompt', sessionId: 'oc-child', status: 'working', prompt: 'replace the previous task with this one' }), true);
  assert.notDeepEqual(workers.get(worker.id)?.task, initialTask);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(workers.get(worker.id)?.usage, undefined, 'OpenCode must not run Claude transcript usage parsing');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'session', sessionId: 'oc-child', status: 'done' }), true);

  leave(f, worker.id);
  await waitFor(() => workers.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(workers.resume(worker.id), undefined);
  const resumed = await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'opencode').length >= 2);
  const secondWorker = resumed.filter((r) => r.kind === 'opencode')[1];
  assert.ok(secondWorker.args.includes('--session') || secondWorker.args.includes('-s'));
  assert.ok(secondWorker.args.includes('oc-child'));
  assert.equal(secondWorker.args.includes('initial OpenCode prompt'), false);
  assert.ok(secondWorker.env.hookToken);
  assert.notEqual(secondWorker.env.hookToken, firstWorker.env.hookToken, 'resuming OpenCode rotates its hook token');
  assert.equal(workers.handleOpenCodeHook(worker.id, firstWorker.env.hookToken!, { type: 'prompt', sessionId: 'oc-child', status: 'working', prompt: 'stale token' }), false);
  assert.equal(workers.handleOpenCodeHook(worker.id, secondWorker.env.hookToken!, { type: 'prompt', sessionId: 'oc-child', status: 'working', prompt: 'fresh token' }), true);

  workers.shutdown();
  const restoredUpdates: WorkerInfo[] = [];
  const restored = manager(f, f.opencode, restoredUpdates);
  t.after(() => restored.shutdown());
  // Wakes the workers from before the restart (see WorkerManager.start).
  await restored.start();
  assert.equal(restored.get(worker.id)?.provider, 'opencode');
  assert.equal(restored.get(worker.id)?.prompt, 'initial OpenCode prompt');
  assert.equal(restored.get(worker.id)?.sessionId, 'oc-child');
  await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'opencode').length >= 3);
  const restoredInvocation = f.read().filter((r) => r.kind === 'opencode')[2];
  assert.ok(restoredInvocation.args.includes('--session') || restoredInvocation.args.includes('-s'));
  assert.ok(restoredInvocation.args.includes('oc-child'));
  assert.ok(restored.get(worker.id)?.status === 'idle' || restored.get(worker.id)?.status === 'exited' || restored.get(worker.id)?.status === 'done');
  assert.equal(f.read().filter((r) => r.kind === 'claude').length, 0, 'OpenCode must never invoke Claude task naming');
});

test('OpenCode model overrides configured model flags on first launch and is omitted on resume', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_EXIT_MS = '180';
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.opencode, updates, ['--model', 'old/model', '--keep', 'yes', '-m', 'older/model']);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'modelled prompt', false, 'agent', 'opencode', 'openai/gpt-5/nested');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;
  const first = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'opencode'));
  const firstInvocation = first.find((r) => r.kind === 'opencode')!;
  assert.deepEqual(firstInvocation.args, ['--keep', 'yes', '--model', 'openai/gpt-5/nested', '--prompt', 'modelled prompt']);
  assert.equal(workers.get(worker.id)?.model, 'openai/gpt-5/nested');

  assert.equal(workers.handleOpenCodeHook(worker.id, firstInvocation.env.hookToken!, { type: 'session', sessionId: 'oc-model', status: 'starting' }), true);
  await waitFor(() => workers.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(workers.resume(worker.id), undefined);
  const all = await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'opencode').length >= 2);
  const resumed = all.filter((r) => r.kind === 'opencode')[1];
  assert.ok(resumed.args.includes('--session'));
  assert.ok(resumed.args.includes('oc-model'));
  assert.equal(resumed.args.includes('--model'), false);
  assert.equal(resumed.args.includes('openai/gpt-5/nested'), false);
});

test('OpenCode keeps configured model flags when no explicit model is selected, then strips them on resume', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_EXIT_MS = '180';
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.opencode, updates, ['--model', 'configured/model', '--keep', 'yes']);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'configured prompt');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;
  const first = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'opencode'));
  const firstInvocation = first.find((r) => r.kind === 'opencode')!;
  assert.ok(firstInvocation.args.includes('--model'));
  assert.ok(firstInvocation.args.includes('configured/model'));
  assert.equal(workers.handleOpenCodeHook(worker.id, firstInvocation.env.hookToken!, { type: 'session', sessionId: 'oc-configured', status: 'starting' }), true);
  await waitFor(() => workers.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(workers.resume(worker.id), undefined);
  const all = await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'opencode').length >= 2);
  const resumed = all.filter((r) => r.kind === 'opencode')[1];
  assert.ok(resumed.args.includes('--session'));
  assert.equal(resumed.args.includes('--model'), false);
  assert.equal(resumed.args.includes('configured/model'), false);
  assert.ok(resumed.args.includes('--keep'));
});

test('workers reject models for providers that cannot select one and malformed model ids', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  assert.match(workers.spawn('desk-1', 'test', 'bad', false, 'agent', 'claude', 'openai/gpt-5') as string, /model/i);
  assert.match(workers.spawn('desk-2', 'test', 'bad', false, 'agent', 'opencode', 'gpt-5') as string, /model|format|provider/i);
  assert.match(workers.spawn('desk-3', 'test', 'bad', false, 'agent', 'opencode', 'openai/gpt 5') as string, /model|format|whitespace/i);
  assert.match(workers.spawn('desk-4', 'test', 'bad', false, 'agent', 'grok', 'openai/gpt-5') as string, /model/i);
  assert.match(workers.spawn('desk-5', 'test', 'bad', false, 'agent', 'muse', 'openai/gpt-5') as string, /model/i);
  assert.match(workers.spawn('desk-6', 'test', 'bad', false, 'shell', undefined, 'openai/gpt-5') as string, /shell|model/i);
});

test('workers reject reasoning effort for providers without one and unknown levels', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  assert.match(workers.spawn('desk-1', 'test', 'bad', false, 'agent', 'claude', undefined, 'overdrive' as any) as string, /effort/i);
  assert.match(workers.spawn('desk-2', 'test', 'bad', false, 'agent', 'opencode', undefined, 'high' as any) as string, /effort|Claude/i);
  assert.match(workers.spawn('desk-3', 'test', 'bad', false, 'shell', undefined, undefined, 'high' as any) as string, /shell|effort/i);
});

test('an explicit Claude model/effort overrides --agent-args and persists across resume', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_EXIT_MS = '180';
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.claude, updates, ['--model', 'opus']);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'haiku task', false, 'agent', 'claude', 'haiku', 'high');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;
  assert.equal(workers.get(worker.id)?.model, 'haiku');
  assert.equal(workers.get(worker.id)?.effort, 'high');
  const first = await waitFor(() => f.read(), (records) => records.some((r) => r.kind === 'claude' && !r.args.includes('--output-format')));
  const firstInvocation = first.find((r) => r.kind === 'claude' && !r.args.includes('--output-format'))!;
  // The per-worker choice is appended after --agent-args, so it wins even though "opus" also appears.
  assert.deepEqual(firstInvocation.args.slice(firstInvocation.args.indexOf('--model')), ['--model', 'opus', '--model', 'haiku', '--effort', 'high', '--', 'haiku task']);

  assert.equal(workers.handleHook(worker.id, firstInvocation.env.hookToken!, 'SessionStart', { session_id: 'claude-model-1' }), true);
  await waitFor(() => workers.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(workers.resume(worker.id), undefined);
  const resumed = await waitFor(() => f.read(), (records) => records.filter((r) => r.kind === 'claude' && !r.args.includes('--output-format')).length >= 2);
  const secondInvocation = resumed.filter((r) => r.kind === 'claude' && !r.args.includes('--output-format'))[1];
  assert.ok(secondInvocation.args.includes('--model'));
  assert.ok(secondInvocation.args.includes('haiku'));
  assert.ok(secondInvocation.args.includes('--effort'));
  assert.ok(secondInvocation.args.includes('high'));
  assert.ok(secondInvocation.args.includes('--resume'));

  workers.shutdown();
  const restoredUpdates: WorkerInfo[] = [];
  const restored = manager(f, f.claude, restoredUpdates, ['--model', 'opus']);
  t.after(() => restored.shutdown());
  await restored.start();
  assert.equal(restored.get(worker.id)?.model, 'haiku');
  assert.equal(restored.get(worker.id)?.effort, 'high');
});

test('a worker hired on Fable launches with --model fable and keeps it across a restart', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });

  const workers = manager(f, f.claude, [], ['--model', 'opus']);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'fable task', false, 'agent', 'claude', 'fable');
  assert.equal(typeof worker, 'object');
  if (typeof worker === 'string') return;
  const records = await waitFor(() => f.read(), (rs) => rs.some((r) => r.kind === 'claude' && !r.args.includes('--output-format')));
  const launch = records.find((r) => r.kind === 'claude' && !r.args.includes('--output-format'))!;
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--model')), ['--model', 'opus', '--model', 'fable', '--', 'fable task']);

  workers.shutdown();
  const restored = manager(f, f.claude, [], ['--model', 'opus']);
  t.after(() => restored.shutdown());
  await restored.start();
  assert.equal(restored.get(worker.id)?.model, 'fable');
});

test('provider and hook boundaries reject invalid combinations', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const updates: WorkerInfo[] = [];
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  const workers = manager(f, f.claude, updates);
  t.after(() => {
    workers.shutdown();
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
  });
  const invalidProvider = workers.spawn('desk-3', 'test', undefined, false, 'agent', 'custom' as AgentProvider);
  assert.equal(typeof invalidProvider, 'string');
  assert.match(invalidProvider as string, /configured|provider|executable/i);
  const claude = workers.spawn('desk-3', 'test', 'claude task');
  assert.equal(typeof claude, 'object');
  if (typeof claude === 'string') return;
  assert.equal(workers.handleOpenCodeHook(claude.id, 'any-token', { type: 'session', sessionId: 'wrong', status: 'starting' }), false);

  // A custom wrapper still speaks the Claude hook protocol; only OpenCode is
  // excluded from that path.
  const customFixture = fixture();
  const customUpdates: WorkerInfo[] = [];
  const customPreviousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = customFixture.log;
  const customWorkers = manager(customFixture, customFixture.custom, customUpdates);
  t.after(() => {
    customWorkers.shutdown();
    if (customPreviousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = customPreviousLog;
    customFixture.close();
  });
  assert.equal(customWorkers.defaultProvider, 'custom');
  const custom = customWorkers.spawn('desk-4', 'test', 'custom wrapper task');
  assert.equal(typeof custom, 'object');
  if (typeof custom !== 'string') {
    const invocation = await waitFor(() => customFixture.read(), (records) => records.some((r) => r.kind === 'custom-agent'));
    const token = invocation.find((r) => r.kind === 'custom-agent')?.env.hookToken;
    assert.ok(token);
    assert.equal(customWorkers.handleHook(custom.id, token!, 'SessionStart', { session_id: 'custom-session' }), true);
  }
});

test('OpenCode usage snapshots replace totals, persist across restart, and never change status or Claude budget', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const book = ledger(f.data);
  const workers = new WorkerManager(f.root, f.data, f.opencode, [], { url: 'http://127.0.0.1:1', token: '' }, events([]), book);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const invocations = await waitFor(f.read, x => x.some(r => r.kind === 'opencode'));
  const token = invocations.find(r => r.kind === 'opencode')!.env.hookToken!;
  workers.handleOpenCodeHook(worker.id, token, { type: 'session', sessionId: 'usage-root', status: 'starting' });
  workers.handleOpenCodeHook(worker.id, token, { type: 'permission', sessionId: 'usage-root', status: 'needs_input' });
  const usage = { input: 20, output: 8, reasoning: 4, cacheRead: 6, cacheWrite: 2, cost: 0.003, calls: 1, costKnown: true };
  const report = { type: 'usage', sessionId: 'usage-root', usage };
  assert.equal(workers.handleOpenCodeHook(worker.id, token, report), true);
  assert.equal(workers.handleOpenCodeHook(worker.id, token, report), true);
  assert.deepEqual(workers.get(worker.id)?.usage, usage);
  assert.equal(workers.get(worker.id)?.status, 'needs_input');
  assert.equal(book.state().total.calls, 0);
  assert.equal(book.state().total.cost, 0);
  for (const bad of [{ ...usage, input: -1 }, { ...usage, cost: Infinity }, { ...usage, calls: '1' }]) {
    assert.equal(workers.handleOpenCodeHook(worker.id, token, { ...report, usage: bad }), false);
  }
  assert.equal(workers.handleOpenCodeHook(worker.id, 'wrong', report), false);
  assert.equal(workers.handleOpenCodeHook(worker.id, token, { ...report, sessionId: 'unrelated' }), false);
  workers.shutdown();
  const restored = manager(f, f.opencode, [], []);
  t.after(() => restored.shutdown());
  // Wakes the workers from before the restart (see WorkerManager.start).
  await restored.start();
  assert.deepEqual(restored.get(worker.id)?.usage, usage);
  const calls = await waitFor(f.read, x => x.filter(r => r.kind === 'opencode' && !r.stdin).length >= 2);
  const nextToken = calls.filter(r => r.kind === 'opencode' && !r.stdin).at(-1)!.env.hookToken!;
  restored.handleOpenCodeHook(worker.id, nextToken, { type: 'session', sessionId: 'next-root', status: 'starting' });
  assert.equal(restored.get(worker.id)?.usage, undefined);
});


test('Codex workers preserve native approvals, follow authenticated root hooks, and resume their provider session', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const book = ledger(f.data);
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--claude-only'], { url: 'http://127.0.0.1:1', token: '' }, events([]), book);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', '- fix the login', false, 'agent', 'codex');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, x => x.some(r => r.kind === 'codex'));
  const first = calls.find(r => r.kind === 'codex')!;
  const token = first.env.hookToken!;
  assert.equal(worker.status, 'starting');
  assert.ok(first.args.includes('--no-alt-screen'));
  // The office's MCP server, with the office's variables passed on to it, which Codex doesn't do unasked.
  assert.ok(first.args.some((a) => a.startsWith('mcp_servers.agent-office.args=') && a.includes('office-workers.js')));
  assert.ok(first.args.includes('mcp_servers.agent-office.env_vars=["AGENT_OFFICE_HOOK_URL","AGENT_OFFICE_WORKER_ID","AGENT_OFFICE_HOOK_TOKEN","AGENT_OFFICE_TASKS"]'));
  assert.deepEqual(first.args.slice(-2), ['--', '- fix the login']);
  assert.equal(first.args.some(a => /bypass|--yolo|--claude-only|--settings/.test(a)), false);
  assert.equal(first.args.filter(a => a.startsWith('hooks.')).length, 7);
  assert.equal(calls.some(r => r.kind === 'claude'), false);
  const hook = (event: string, extra = {}) => workers.handleCodexHook(worker.id, token, event, { session_id: 'codex-root', ...extra });
  assert.equal(workers.handleCodexHook(worker.id, 'wrong', 'SessionStart', { session_id: 'codex-root' }), false);
  assert.equal(hook('SessionStart', { source: 'startup' }), true);
  assert.equal(worker.status, 'idle');
  assert.equal(hook('UserPromptSubmit', { prompt: 'Implement the actual task' }), true);
  assert.equal(worker.status, 'working');
  assert.equal(hook('PreToolUse', { tool_name: 'exec_command', tool_use_id: 'call-permission' }), true);
  assert.equal(hook('PreToolUse', { tool_name: 'read_file', tool_use_id: 'call-other' }), true);
  assert.equal(hook('PermissionRequest', { tool_name: 'exec_command' }), true);
  assert.equal(hook('PostToolUse', { tool_name: 'read_file', tool_use_id: 'call-other' }), true);
  assert.equal(worker.status, 'needs_input');
  assert.equal(worker.status, 'needs_input');
  assert.equal(hook('Stop', { agent_id: 'child' }), false);
  assert.equal(worker.status, 'needs_input');
  assert.equal(hook('PostToolUse', { tool_name: 'exec_command', tool_use_id: 'call-permission' }), true);
  assert.equal(worker.status, 'working');
  assert.equal(hook('Stop'), true);
  assert.equal(worker.status, 'done');
  assert.equal(workers.handleHook(worker.id, token, 'Stop', { session_id: 'claude' }), false);
  assert.equal(workers.handleOpenCodeHook(worker.id, token, { type: 'session', sessionId: 'oc', status: 'starting' }), false);
  assert.equal(worker.sessionId, 'codex-root');
  assert.equal(worker.usage, undefined);
  assert.equal(book.state().total.calls, 0);
  workers.shutdown();
  const restored = manager(f, f.claude, [], []);
  t.after(() => restored.shutdown());
  // Wakes the workers from before the restart (see WorkerManager.start).
  await restored.start();
  const nextCalls = await waitFor(f.read, x => x.filter(r => r.kind === 'codex' && !r.stdin).length >= 2);
  const next = nextCalls.filter(r => r.kind === 'codex' && !r.stdin).at(-1)!;
  assert.deepEqual(next.args.slice(-2), ['resume', 'codex-root']);
  assert.notEqual(next.env.hookToken, token);
  assert.equal(restored.get(worker.id)?.provider, 'codex');
  assert.equal(restored.handleCodexHook(worker.id, token, 'Stop', { session_id: 'codex-root' }), false);
  assert.equal(restored.handleCodexHook(worker.id, next.env.hookToken!, 'SessionStart', { session_id: 'codex-root', source: 'resume' }), true);
  assert.equal(restored.get(worker.id)?.status, 'idle');
});


test('a Codex question hook as the bridge sends it reaches the observers with its bounded input, for the kanban to keep', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--claude-only'], { url: 'http://127.0.0.1:1', token: '' }, events([]), ledger(f.data));
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', '- fix the login', false, 'agent', 'codex');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, x => x.some(r => r.kind === 'codex'));
  const token = calls.find(r => r.kind === 'codex')!.env.hookToken!;
  const heard: WorkerObservation[] = [];
  workers.addObserver((o) => { if (o.event === 'hook') heard.push(o); });
  const hook = (event: string, extra = {}) => workers.handleCodexHook(worker.id, token, event, { session_id: 'codex-root', ...extra });
  assert.equal(hook('SessionStart', { source: 'startup' }), true);
  assert.equal(hook('UserPromptSubmit', { prompt: 'Implement' }), true);
  assert.equal(hook('PreToolUse', { tool_name: 'request_user_input', tool_use_id: 'ask-1', tool_input: { questions: [{ question: 'Which colour?', options: [{ label: 'red', description: 'warm' }, { label: 'blue' }] }] } }), true);
  const o = heard.find((h) => h.hookEvent === 'PreToolUse')!;
  assert.ok(o);
  const live = {};
  assert.equal(heardQuestion(live, o), true);
  assert.equal(askedQuestion(live), 'Which colour?\n- red: warm\n- blue');
  assert.equal(worker.status, 'needs_input');
});

test('Grok workers isolate GROK_HOME, follow authenticated hooks, and resume their session', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const book = ledger(f.data);
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--claude-only'], { url: 'http://127.0.0.1:1', token: '' }, events([]), book);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', '- fix the login', false, 'agent', 'grok', 'grok-4.6', 'high');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, x => x.some(r => r.kind === 'grok'));
  const first = calls.find(r => r.kind === 'grok')!;
  const token = first.env.hookToken!;
  assert.equal(worker.status, 'starting');
  assert.equal(worker.model, 'grok-4.6');
  assert.equal(worker.effort, 'high');
  assert.ok(first.args.includes('--no-alt-screen'));
  assert.ok(first.args.includes('--trust'));
  assert.ok(first.args.includes('--session-id'));
  assert.ok(first.args.includes('--model'));
  assert.ok(first.args.includes('grok-4.6'));
  assert.ok(first.args.includes('--effort'));
  assert.ok(first.args.includes('high'));
  assert.deepEqual(first.args.slice(-2), ['--', '- fix the login']);
  assert.equal(first.args.includes('--claude-only'), false);
  assert.equal(first.env.grokHome, path.join(f.data, 'grok-home'));
  assert.equal(calls.some(r => r.kind === 'claude'), false);
  const sessionId = worker.sessionId!;
  assert.match(sessionId, /^[0-9a-f-]{36}$/i);
  const hook = (event: string, extra = {}) => workers.handleGrokHook(worker.id, token, event, { sessionId, ...extra });
  assert.equal(workers.handleGrokHook(worker.id, 'wrong', 'SessionStart', { sessionId }), false);
  assert.equal(hook('SessionStart', { source: 'startup' }), true);
  assert.equal(worker.status, 'idle');
  assert.equal(hook('UserPromptSubmit', { prompt: 'Implement the actual task' }), true);
  assert.equal(worker.status, 'working');
  assert.equal(hook('PreToolUse', { toolName: 'run_terminal_command' }), true);
  assert.equal(hook('Notification', { notificationType: 'permission_prompt' }), true);
  assert.equal(worker.status, 'needs_input');
  assert.equal(hook('Stop', { subagentType: 'explore' }), false);
  assert.equal(worker.status, 'needs_input');
  assert.equal(hook('Stop'), true);
  assert.equal(worker.status, 'done');
  assert.equal(workers.handleHook(worker.id, token, 'Stop', { session_id: 'claude' }), false);
  assert.equal(workers.handleCodexHook(worker.id, token, 'Stop', { session_id: sessionId }), false);
  assert.equal(worker.usage, undefined);
  assert.equal(book.state().total.calls, 0);
  workers.shutdown();
  const restored = manager(f, f.claude, [], []);
  t.after(() => restored.shutdown());
  await restored.start();
  const nextCalls = await waitFor(f.read, x => x.filter(r => r.kind === 'grok' && !r.stdin).length >= 2);
  const next = nextCalls.filter(r => r.kind === 'grok' && !r.stdin).at(-1)!;
  assert.ok(next.args.includes('--resume'));
  assert.ok(next.args.includes(sessionId));
  assert.equal(next.args.includes('--session-id'), false);
  assert.equal(next.args.includes('--model'), false);
  assert.notEqual(next.env.hookToken, token);
  assert.equal(restored.get(worker.id)?.provider, 'grok');
  assert.equal(restored.get(worker.id)?.model, 'grok-4.6');
  assert.equal(restored.get(worker.id)?.effort, 'high');
  assert.equal(restored.handleGrokHook(worker.id, token, 'Stop', { sessionId }), false);
  assert.equal(restored.handleGrokHook(worker.id, next.env.hookToken!, 'SessionStart', { sessionId, source: 'resume' }), true);
  assert.equal(restored.get(worker.id)?.status, 'idle');
});


test('Muse workers isolate XDG, follow authenticated hooks, resume by uuid, and paste a follow-up prompt', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog;
    delete process.env.FAKE_AGENT_EXIT_MS;
    f.close();
  });
  const book = ledger(f.data);
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--claude-only'], { url: 'http://127.0.0.1:1', token: '' }, events([]), book);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', '- fix the login', false, 'agent', 'muse', 'muse-spark-1.3-contributor', 'high');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, x => x.some(r => r.kind === 'muse'));
  const first = calls.find(r => r.kind === 'muse')!;
  const token = first.env.hookToken!;
  assert.equal(worker.status, 'starting');
  assert.equal(worker.model, 'muse-spark-1.3-contributor');
  assert.equal(worker.effort, 'high');
  assert.equal(worker.sessionId, undefined);
  assert.ok(first.args.includes('--trust-workspace'));
  assert.ok(first.args.includes('--model'));
  assert.ok(first.args.includes('muse-spark-1.3-contributor'));
  assert.ok(first.args.includes('--reasoning-effort'));
  assert.ok(first.args.includes('high'));
  assert.deepEqual(first.args.slice(-2), ['--', '- fix the login']);
  assert.equal(first.args.includes('resume'), false);
  assert.equal(first.args.includes('--yolo'), false);
  assert.equal(first.args.includes('--claude-only'), false);
  assert.equal(first.env.xdgConfig, path.join(f.data, 'muse-home', 'config'));
  assert.equal(first.env.xdgData, path.join(f.data, 'muse-home', 'share'));
  assert.equal(first.env.xdgState, path.join(f.data, 'muse-home', 'state'));
  assert.equal(calls.some(r => r.kind === 'claude'), false);
  const sessionId = 'muse-root';
  const hook = (event: string, extra = {}) => workers.handleMuseHook(worker.id, token, event, { session_id: sessionId, ...extra });
  assert.equal(workers.handleMuseHook(worker.id, 'wrong', 'SessionStart', { session_id: sessionId }), false);
  assert.equal(hook('SessionStart', { source: 'startup' }), true);
  assert.equal(worker.status, 'idle');
  assert.equal(worker.sessionId, sessionId);
  assert.equal(hook('UserPromptSubmit', { prompt: 'Implement the actual task' }), true);
  assert.equal(worker.status, 'working');
  assert.equal(hook('PreToolUse', { tool_name: 'run_terminal_command' }), true);
  assert.equal(hook('PermissionRequest', { tool_name: 'shell' }), true);
  assert.equal(worker.status, 'needs_input');
  assert.equal(hook('PostToolUseFailure', { tool_name: 'shell' }), true);
  assert.equal(worker.status, 'working');
  assert.equal(hook('Stop', { subagent_type: 'explore' }), false);
  assert.equal(worker.status, 'working');
  assert.equal(hook('Stop'), true);
  assert.equal(worker.status, 'done');
  assert.equal(workers.handleHook(worker.id, token, 'Stop', { session_id: 'claude' }), false);
  assert.equal(workers.handleGrokHook(worker.id, token, 'Stop', { sessionId }), false);
  assert.equal(worker.usage, undefined);
  assert.equal(book.state().total.calls, 0);
  workers.shutdown();
  const restored = manager(f, f.claude, [], []);
  t.after(() => restored.shutdown());
  await restored.start();
  const nextCalls = await waitFor(f.read, x => x.filter(r => r.kind === 'muse' && !r.stdin).length >= 2);
  const next = nextCalls.filter(r => r.kind === 'muse' && !r.stdin).at(-1)!;
  assert.ok(next.args.includes('--trust-workspace'));
  assert.ok(next.args.includes('resume'));
  assert.ok(next.args.includes(sessionId));
  assert.equal(next.args.includes('--model'), false);
  assert.equal(next.args.includes('- fix the login'), false);
  assert.notEqual(next.env.hookToken, token);
  assert.equal(restored.get(worker.id)?.provider, 'muse');
  assert.equal(restored.get(worker.id)?.model, 'muse-spark-1.3-contributor');
  assert.equal(restored.get(worker.id)?.effort, 'high');
  assert.equal(restored.handleMuseHook(worker.id, token, 'Stop', { session_id: sessionId }), false);
  assert.equal(restored.handleMuseHook(worker.id, next.env.hookToken!, 'SessionStart', { session_id: sessionId, source: 'resume' }), true);
  assert.equal(restored.get(worker.id)?.status, 'idle');
  leave(f, worker.id);
  await waitFor(() => restored.get(worker.id)?.status, (status) => status === 'exited');
  assert.equal(restored.resume(worker.id, 'follow-up from the queue'), undefined);
  const pastedLaunch = await waitFor(f.read, x => x.filter(r => r.kind === 'muse' && !r.stdin).length >= 3);
  const launched = pastedLaunch.filter(r => r.kind === 'muse' && !r.stdin).at(-1)!;
  assert.ok(launched.args.includes('resume'));
  assert.ok(launched.args.includes(sessionId));
  assert.equal(launched.args.includes('follow-up from the queue'), false);
  assert.equal(restored.handleMuseHook(worker.id, launched.env.hookToken!, 'SessionStart', { session_id: sessionId, source: 'resume' }), true);
  await waitFor(f.read, x => x.some(r => r.kind === 'muse' && r.stdin?.includes('follow-up from the queue') === true));
});


test('Codex token snapshots survive restart, preserve permissions, and stay outside Claude spend', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  process.env.CODEX_HOME = 'relative-codex-home';
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const book = ledger(f.data);
  const workers = new WorkerManager(f.root, f.data, f.codex, [], { url: 'http://127.0.0.1:1', token: '' }, events([]), book);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, x => x.some(r => r.kind === 'codex'));
  const token = calls.find(r => r.kind === 'codex')!.env.hookToken!;
  const dir = path.join(f.root, process.env.CODEX_HOME!, 'sessions', '2026', '09', '26');
  mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, 'rollout-fixture-metrics-root.jsonl');
  const metric = (input: number) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: {
    input_tokens: input, cached_input_tokens: 20, output_tokens: 30, reasoning_output_tokens: 10, total_tokens: input + 30,
  } } } }) + '\n';
  writeFileSync(transcript, JSON.stringify({ type: 'session_meta', payload: { id: 'metrics-root' } }) + '\n' + metric(120));
  assert.equal(workers.handleCodexHook(worker.id, 'wrong', 'SessionStart', { session_id: 'metrics-root', transcript_path: transcript }), false);
  assert.equal(worker.usage, undefined);
  workers.handleCodexHook(worker.id, token, 'SessionStart', { session_id: 'metrics-root', transcript_path: transcript });
  workers.handleCodexHook(worker.id, token, 'PermissionRequest', { session_id: 'metrics-root', tool_name: 'Bash' });
  await waitFor(() => worker.usage, u => u?.input === 100);
  assert.equal(worker.status, 'needs_input');
  assert.equal(worker.usage?.output, 20);
  assert.equal(worker.usage?.reasoning, 10);
  assert.equal(worker.usage?.cacheRead, 20);
  assert.equal(worker.usage?.costKnown, false);
  assert.equal(worker.usage?.callsKnown, false);
  assert.equal('codexTranscript' in worker, false);
  appendFileSync(transcript, metric(120) + metric(240));
  workers.handleCodexHook(worker.id, token, 'Stop', { session_id: 'metrics-root' });
  await waitFor(() => worker.usage, u => u?.input === 220);
  assert.equal(book.state().total.calls, 0);
  assert.equal(book.state().total.cost, 0);
  workers.shutdown();
  const restored = manager(f, f.codex, [], []);
  t.after(() => restored.shutdown());
  // Wakes the workers from before the restart (see WorkerManager.start).
  await restored.start();
  assert.deepEqual(restored.get(worker.id)?.usage, worker.usage);
  const nextCalls = await waitFor(f.read, x => x.filter(r => r.kind === 'codex' && !r.stdin).length >= 2);
  const next = nextCalls.filter(r => r.kind === 'codex' && !r.stdin).at(-1)!;
  appendFileSync(transcript, metric(300));
  restored.handleCodexHook(worker.id, next.env.hookToken!, 'SessionStart', { session_id: 'metrics-root', transcript_path: transcript });
  await waitFor(() => restored.get(worker.id)?.usage, u => u?.input === 280);
  restored.handleCodexHook(worker.id, next.env.hookToken!, 'SessionStart', { session_id: 'new-root', source: 'clear' });
  assert.equal(restored.get(worker.id)?.usage, undefined);
});

test('a board agent is hired with its brief on the first prompt, then prompted, woken and asked to prove who it is', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const workers = manager(f, f.claude, updates);
  t.after(() => workers.shutdown());
  // Each start of the agent, not what it reads from its terminal afterwards.
  const launches = () => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings') && r.stdin === undefined);

  assert.match(workers.station('desk-1', 'test', 'file an issue') as string, /no agent/i);
  assert.match(workers.station('station-issues', 'test', '   ') as string, /empty/i);
  assert.match(workers.spawn('station-issues', 'test', undefined, false, 'shell') as string, /shell/i);

  // Nobody there yet: it's hired, told what it's for, with the request after that.
  const hired = workers.station('station-issues', 'Ada', 'File an issue about the dog');
  assert.equal(typeof hired, 'object');
  if (typeof hired === 'string') return;
  assert.equal(hired.hired, true);
  assert.equal(hired.info.name, 'Issues agent');
  assert.equal(hired.info.deskId, 'station-issues');
  assert.equal(hired.info.activity, 'File an issue about the dog');
  const [first] = await waitFor(launches, (l) => l.length === 1);
  const initial = first.args.at(-1)!;
  assert.match(initial, /Issues agent/);
  assert.match(initial, /office-queue add/);
  // Only the queue agent loses its file-editing tools.
  assert.equal(first.args.includes('--disallowedTools'), false);
  assert.ok(initial.endsWith('File an issue about the dog'));
  const id = hired.info.id;

  // The same agent takes the next request in its session.
  const again = workers.station('station-issues', 'Grace', 'Label it as a bug');
  assert.deepEqual(typeof again === 'object' && [again.hired, again.info.id], [false, id]);
  await waitFor(() => f.read(), (records) => records.some((r) => r.stdin?.includes('Label it as a bug')));

  // Waiting on an answer, a prompt would answer the question, so it's refused.
  assert.equal(workers.handleHook(id, first.env.hookToken!, 'SessionStart', { session_id: 'issues-session' }), true);
  assert.equal(workers.handleHook(id, first.env.hookToken!, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'gh issue create' } }), true);
  assert.equal(workers.get(id)?.status, 'needs_input');
  assert.match(workers.station('station-issues', 'Ada', 'hello?') as string, /waiting on an answer/i);

  // Its own token proves who it is; anyone else's doesn't.
  assert.equal(workers.authenticate(id, first.env.hookToken!)?.id, id);
  assert.equal(workers.authenticate(id, 'not-its-token'), undefined);
  assert.equal(workers.authenticate(id, ''), undefined);

  // Asleep, a request wakes it up carrying on its session, without the brief again.
  leave(f, id);
  await waitFor(() => workers.get(id)?.status, (s) => s === 'exited');
  assert.equal(workers.authenticate(id, first.env.hookToken!), undefined);
  const woken = workers.station('station-issues', 'Ada', 'Close the duplicates');
  assert.deepEqual(typeof woken === 'object' && [woken.hired, woken.info.id], [false, id]);
  const [, second] = await waitFor(launches, (l) => l.length === 2);
  assert.ok(second.args.includes('--resume') && second.args.includes('issues-session'));
  assert.equal(second.args.at(-1), 'Close the duplicates');
});

test('a worker nobody picked a model for starts on the office default, and a board agent is told its rewritten brief', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const prompts: PromptSource = {
    text: (id) => (id === 'station.issues' ? 'You triage issues. The request:' : PROMPTS[id].text),
    agent: () => ({ provider: 'claude', model: 'sonnet', effort: 'low' }),
  };
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--from-test'], { url: 'http://127.0.0.1:1', token: '' }, events([]), ledger(f.data), undefined, prompts);
  t.after(() => workers.shutdown());
  const launches = (id: string) => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings') && r.stdin === undefined && r.env.workerId === id);
  const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

  const hired = workers.station('station-issues', 'Ada', 'File one about the dog');
  assert.equal(typeof hired, 'object');
  if (typeof hired === 'string') return;
  assert.deepEqual([hired.info.provider, hired.info.model, hired.info.effort], ['claude', 'sonnet', 'low']);
  const [first] = await waitFor(() => launches(hired.info.id), (l) => l.length === 1);
  assert.equal(first.args.at(-1), 'You triage issues. The request:\n\nFile one about the dog');
  assert.deepEqual([flag(first.args, '--model'), flag(first.args, '--effort')], ['sonnet', 'low']);

  // Picked at the desk, the pick wins, down to "the provider's own model".
  const desk = workers.spawn('desk-1', 'Ada', 'Fix it', false, 'agent', 'claude');
  assert.equal(typeof desk, 'object');
  if (typeof desk === 'string') return;
  assert.deepEqual([desk.provider, desk.model, desk.effort], ['claude', undefined, undefined]);
  const [own] = await waitFor(() => launches(desk.id), (l) => l.length === 1);
  assert.equal(own.args.includes('--model'), false);
});

test('the queue agent is launched without file-editing tools, and board agents get office-queue on their PATH', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const workers = manager(f, f.claude, updates);
  t.after(() => workers.shutdown());
  const launches = (id: string) => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings') && r.stdin === undefined && r.env.workerId === id);
  const bin = path.join(f.data, 'bin');
  const onPath = (r: Invocation) => (r.env.path ?? '').split(path.delimiter)[0] === bin;
  const denied = (args: string[]) => {
    const i = args.indexOf('--disallowedTools');
    return i < 0 ? undefined : args[i + 1].split(',');
  };

  // The command is there, and runs the shipped script with the office's own node.
  accessSync(path.join(bin, 'office-queue'), constants.X_OK);
  assert.match(execFileSync(path.join(bin, 'office-queue'), ['--help'], { encoding: 'utf8' }), /office-queue add --title/);

  const hired = workers.station('station-queue', 'Ada', 'Fix the typo in the README');
  assert.equal(typeof hired, 'object');
  if (typeof hired === 'string') return;
  const id = hired.info.id;
  const [first] = await waitFor(() => launches(id), (l) => l.length === 1);
  assert.deepEqual(denied(first.args), ['Edit', 'Write', 'NotebookEdit']);
  assert.ok(first.args.indexOf('--disallowedTools') < first.args.indexOf('--'), 'the tools come before the prompt');
  assert.ok(first.args.at(-1)!.endsWith('Fix the typo in the README'));
  assert.ok(onPath(first), 'office-queue is first on its PATH');

  // Woken up carrying on its session, it's still without them.
  assert.equal(workers.handleHook(id, first.env.hookToken!, 'SessionStart', { session_id: 'queue-session' }), true);
  leave(f, id);
  await waitFor(() => workers.get(id)?.status, (s) => s === 'exited');
  workers.station('station-queue', 'Grace', 'Also bump the version');
  const [, second] = await waitFor(() => launches(id), (l) => l.length === 2);
  assert.ok(second.args.includes('--resume') && second.args.includes('queue-session'));
  assert.deepEqual(denied(second.args), ['Edit', 'Write', 'NotebookEdit']);
  assert.equal(second.args.at(-1), 'Also bump the version');
  assert.ok(onPath(second));

  // The other board agents keep their tools; they, and a desk worker, get the commands all the same.
  const pulls = workers.station('station-pulls', 'Ada', 'Sum up the open PRs');
  const desk = workers.spawn('desk-2', 'Ada', 'Fix login');
  assert.ok(typeof pulls === 'object' && typeof desk === 'object');
  if (typeof pulls !== 'object' || typeof desk !== 'object') return;
  const [pullsLaunch] = await waitFor(() => launches(pulls.info.id), (l) => l.length === 1);
  const [deskLaunch] = await waitFor(() => launches(desk.id), (l) => l.length === 1);
  assert.equal(denied(pullsLaunch.args), undefined);
  assert.ok(onPath(pullsLaunch));
  assert.equal(denied(deskLaunch.args), undefined);
  assert.ok(onPath(deskLaunch), 'office-workers is first on a desk worker\'s PATH');
});

test("every Claude worker gets the office's MCP server, and office-workers on its PATH", async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());

  const bin = path.join(f.data, 'bin');
  accessSync(path.join(bin, 'office-workers'), constants.X_OK);
  assert.match(execFileSync(path.join(bin, 'office-workers'), ['--help'], { encoding: 'utf8' }), /office-workers home --merged/);
  // Claude Code's --mcp-config: the shipped script, run as an MCP server by the office's own node.
  const config = path.join(f.data, 'agent-office-mcp.json');
  const server = JSON.parse(readFileSync(config, 'utf8')).mcpServers['agent-office'];
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args.slice(1), ['mcp']);
  assert.ok(server.args[0].endsWith(path.join('bin', 'office-workers.js')));
  // Looking is allowed without asking; hiring and sending home aren't.
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.data, 'claude-hooks.json'), 'utf8')).permissions, { allow: ['mcp__agent-office__list_workers'] });

  const desk = workers.spawn('desk-2', 'Ada', 'Fix login');
  assert.equal(typeof desk, 'object');
  if (typeof desk !== 'object') return;
  const [launch] = await waitFor(() => f.read().filter((r) => r.kind === 'claude' && r.stdin === undefined && r.env.workerId === desk.id), (l) => l.length === 1);
  // Before --settings, which ends the list of configs --mcp-config takes.
  const at = launch.args.indexOf('--mcp-config');
  assert.ok(at >= 0);
  assert.equal(launch.args[at + 1], config);
  assert.equal(launch.args[at + 2], '--settings');
  assert.equal((launch.env.path ?? '').split(path.delimiter)[0], bin);
});

test('a Claude worker acts out its latest tool call, and puts its head in its hands when its tests keep failing', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_EXIT_MS = '5000';
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'make the tests pass');
  if (typeof worker === 'string') return assert.fail(worker);
  const [launch] = await waitFor(() => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings')), (l) => l.length === 1);
  const settings = JSON.parse(readFileSync(launch.args[launch.args.indexOf('--settings') + 1], 'utf8'));
  assert.ok(settings.hooks.PostToolUseFailure, 'failed tool calls are reported');

  const token = launch.env.hookToken!;
  const hook = (event: string, payload: object) => assert.equal(workers.handleHook(worker.id, token, event, { session_id: 'acting', ...payload }), true);
  const action = () => workers.get(worker.id)?.action;
  const npmTest = { tool_name: 'Bash', tool_input: { command: 'npm test 2>&1 | tail -5' } };
  hook('SessionStart', {});
  hook('UserPromptSubmit', { prompt: 'make the tests pass' });
  assert.equal(action(), undefined);
  hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'src/a.ts' } });
  assert.equal(action(), 'read');
  hook('PreToolUse', npmTest);
  assert.equal(action(), 'test');
  // Failed once (by exit code): still watching. An interrupt isn't a failure.
  hook('PostToolUseFailure', { ...npmTest, error: 'Exit code 1\n# fail 2', is_interrupt: false });
  hook('PostToolUseFailure', { ...npmTest, error: 'Interrupted', is_interrupt: true });
  assert.equal(action(), 'test');
  hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } });
  assert.equal(action(), 'edit');
  // Failed again, by the summary it printed through the pipe: head in hands, until its next tool call.
  hook('PreToolUse', npmTest);
  hook('PostToolUse', { ...npmTest, tool_response: { stdout: '# tests 5\n# pass 3\n# fail 2', stderr: '' } });
  assert.equal(action(), 'failing');
  hook('PreToolUse', npmTest);
  assert.equal(action(), 'test');
  // A pass ends the streak: one more failure isn't "again and again".
  hook('PostToolUse', { ...npmTest, tool_response: { stdout: '# tests 5\n# pass 5\n# fail 0', stderr: '' } });
  hook('PreToolUse', npmTest);
  hook('PostToolUseFailure', { ...npmTest, error: 'Exit code 1' });
  assert.equal(action(), 'test');
  // A failing command that isn't a test run doesn't count.
  hook('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: 'git push' }, error: 'Exit code 1' });
  assert.equal(action(), 'test');
  hook('Stop', {});
  assert.equal(workers.get(worker.id)?.status, 'done');
  assert.equal(action(), undefined);
});

test('a worker is stamped with when it started waiting on someone, afresh each time', async (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => { if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG; else process.env.FAKE_AGENT_LOG = oldLog; f.close(); });
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'fix the login');
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const calls = await waitFor(f.read, (x) => x.some((r) => r.kind === 'claude' && r.args.includes('--settings')));
  const token = calls.find((r) => r.kind === 'claude' && r.args.includes('--settings'))!.env.hookToken!;
  const hook = (event: string, extra = {}) => workers.handleHook(worker.id, token, event, { session_id: 'waiting', ...extra });
  hook('SessionStart');
  hook('UserPromptSubmit', { prompt: 'fix the login' });
  assert.equal(worker.status, 'working');
  assert.equal(worker.waitingSince, undefined);
  const before = Date.now();
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  assert.equal(worker.status, 'needs_input');
  const asked = worker.waitingSince!;
  assert.ok(asked >= before && asked <= Date.now());
  await new Promise((resolve) => setTimeout(resolve, 5));
  hook('PostToolUse', { tool_name: 'Bash' });
  hook('Stop');
  assert.equal(worker.status, 'done');
  assert.ok(worker.waitingSince! > asked, 'finishing is a new wait');
});

/** Each Claude worker launch so far (not the task namer's calls), oldest first. */
const launches = (f: Fixture) => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings'));
/** What a launch was told to do: the prompt after `--`, if any. */
const promptOf = (r: Invocation) => (r.args.includes('--') ? r.args[r.args.indexOf('--') + 1] : undefined);

function carryOnFixture(t: { after(fn: () => void): void }) {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  const oldLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (oldLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = oldLog;
    f.close();
  });
  return f;
}

/** Hires a Claude worker and puts its session in `state`: mid-turn ('working', 'needs_input') or finished ('done'). */
async function hireInState(f: Fixture, workers: WorkerManager, deskId: string, session: string, state: 'working' | 'needs_input' | 'done') {
  const before = launches(f).length;
  const worker = workers.spawn(deskId, 'test', `task for ${session}`);
  assert.notEqual(typeof worker, 'string');
  if (typeof worker === 'string') throw new Error(worker);
  const token = (await waitFor(() => launches(f), (x) => x.length > before)).at(-1)!.env.hookToken!;
  const hook = (event: string, extra = {}) => assert.equal(workers.handleHook(worker.id, token, event, { session_id: session, ...extra }), true);
  hook('SessionStart');
  hook('UserPromptSubmit', { prompt: `task for ${session}` });
  if (state === 'needs_input') hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  if (state === 'done') hook('Stop');
  assert.equal(workers.get(worker.id)?.status, state);
  return worker;
}

test('a restart that takes a mid-turn worker down resumes it with continue; a finished one just wakes up', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  // Never started, so its terminals run in-process and go down with it.
  await hireInState(f, before, 'desk-1', 'mid-turn', 'working');
  await hireInState(f, before, 'desk-2', 'asking', 'needs_input');
  await hireInState(f, before, 'desk-3', 'finished', 'done');
  before.shutdown(true);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const after = manager(f, f.claude, []);
  // Two workers carry on here: the gap between them is not what this tests (the next test is).
  after.carryOnStaggerMs = 50;
  t.after(() => after.shutdown());
  await after.start();
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 6)).slice(3);
  const of = (session: string) => resumed.find((r) => r.args.includes(session))!;
  for (const session of ['mid-turn', 'asking']) {
    assert.ok(of(session).args.includes('--resume'));
    assert.equal(promptOf(of(session)), CARRY_ON_PROMPT);
  }
  assert.ok(of('finished').args.includes('--resume'));
  assert.equal(promptOf(of('finished')), undefined);
});

test('a worker whose terminal outlives the office is picked back up mid-turn, not relaunched or told to continue', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  await before.start();
  const worker = await hireInState(f, before, 'desk-1', 'kept', 'working');
  before.shutdown(true);

  const after = manager(f, f.claude, []);
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.get(worker.id)?.status, 'working');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(launches(f).length, 1);
});

test('a worker whose terminal was in the host when an older office went down carries on if the host is gone', async (t) => {
  const f = carryOnFixture(t);
  // workers.json as the office before midTurn left it: only the host terminal's status says it was mid-turn.
  const saved = (id: string, deskId: string, sessionId: string, status: string) => ({
    id,
    kind: 'agent',
    provider: 'claude',
    deskId,
    name: id,
    sessionId,
    hookToken: `${id}-token`,
    pty: { id: `${id}-pty`, status, acked: true },
  });
  writeFileSync(path.join(f.data, 'workers.json'), JSON.stringify([saved('upgraded', 'desk-1', 'was-working', 'working'), saved('idle', 'desk-2', 'was-done', 'done')]));
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  await workers.start();
  const resumed = await waitFor(() => launches(f), (x) => x.length >= 2);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('was-working'))!), CARRY_ON_PROMPT);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('was-done'))!), undefined);
});

/** What workers.json says of each worker now. */
const savedWorkers = (f: Fixture) => JSON.parse(readFileSync(path.join(f.data, 'workers.json'), 'utf8')) as { id: string; midTurn: boolean; cutOff?: string }[];

test('stopping the office on purpose (Ctrl+C) still carries a mid-turn worker on when it starts again, and keeps what it was doing', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  // Its terminals run in the host, which ends them without telling the office they exited.
  await before.start();
  const worker = await hireInState(f, before, 'desk-1', 'stopped', 'working');
  const resting = await hireInState(f, before, 'desk-2', 'rested', 'done');
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // The exit events that came after the kill did not turn the saved status into `exited`.
  const saved = savedWorkers(f);
  assert.deepEqual(saved.find((w) => w.id === worker.id), { ...saved.find((w) => w.id === worker.id)!, midTurn: true, cutOff: 'working' });
  assert.deepEqual([saved.find((w) => w.id === resting.id)!.midTurn, saved.find((w) => w.id === resting.id)!.cutOff], [false, 'done']);

  const after = manager(f, f.claude, []);
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.cutOffStatus(worker.id), 'working');
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 4)).slice(2);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('stopped'))!), CARRY_ON_PROMPT);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('rested'))!), undefined);
});

test('with carrying on turned off a mid-turn worker wakes without a prompt', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  await before.start();
  await hireInState(f, before, 'desk-1', 'stopped', 'working');
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const after = manager(f, f.claude, []);
  after.carryOn = () => false;
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.carryOn(), false);
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 2))[1];
  assert.ok(resumed.args.includes('stopped'));
  assert.equal(promptOf(resumed), undefined);
});

test("a task's worker is not told to continue by the office: the kanban engine resumes it", async (t) => {
  const f = carryOnFixture(t);
  writeFileSync(path.join(f.data, 'workers.json'), JSON.stringify([
    { id: 'task-worker', kind: 'agent', provider: 'claude', deskId: 'desk-1', name: 'Task', sessionId: 'task-session', hookToken: 'tok', kanban: { taskId: 7, role: 'implementer' }, midTurn: true, cutOff: 'working' },
  ]));
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  await workers.start();
  assert.equal(workers.cutOffStatus('task-worker'), 'working');
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 1))[0];
  assert.ok(resumed.args.includes('task-session'));
  assert.equal(promptOf(resumed), undefined);
  assert.ok(workers.restartedAt('task-worker'));
});

test('workers that carry on start one after another, not all at once', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  await before.start();
  await hireInState(f, before, 'desk-1', 'first', 'working');
  await hireInState(f, before, 'desk-2', 'second', 'working');
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const after = manager(f, f.claude, []);
  after.carryOnStaggerMs = 700;
  t.after(() => after.shutdown());
  await after.start();
  await waitFor(() => launches(f), (x) => x.length >= 3);
  const began = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(launches(f).length, 3, 'the second waits for its turn');
  await waitFor(() => launches(f), (x) => x.length >= 4);
  assert.ok(Date.now() - began >= 300);
});

test('a worktree worker that makes its own branch is followed there: O finds the PR it opened, and sending it home tidies both branches', async (t) => {
  const f = carryOnFixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(f.root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.root, 'a.txt'), 'a');
  git(f.root, 'add', 'a.txt');
  git(f.root, 'commit', '-qm', 'init');
  // GitHub has one open pull request, from the branch the worker is about to make.
  writeFileSync(path.join(path.dirname(f.claude), 'gh'), `#!/bin/sh\ncase "$*" in *"--head fix-x "*) echo '[{"number":242,"url":"https://github.com/o/r/pull/242"}]';; *) echo '[]';; esac\n`, { mode: 0o700 });
  const updates: WorkerInfo[] = [];
  const workers = manager(f, f.claude, updates);
  t.after(() => workers.shutdown());
  const worker = workers.spawn('desk-1', 'test', 'fix x on a new branch and open a PR', true);
  assert.notEqual(typeof worker, 'string'); if (typeof worker === 'string') return;
  const office = worker.worktree!.branch;
  assert.match(office, /^office\//);
  const token = (await waitFor(() => launches(f), (x) => x.length > 0))[0].env.hookToken!;
  const hook = (event: string, extra = {}) => assert.equal(workers.handleHook(worker.id, token, event, { session_id: 'own-branch', ...extra }), true);
  hook('SessionStart');
  hook('UserPromptSubmit', { prompt: 'fix x on a new branch and open a PR' });
  // What the task (or the repo's CLAUDE.md) told it to do: a branch of its own, a commit, a PR from there.
  const cwd = path.join(f.root, worker.worktree!.path);
  git(cwd, 'checkout', '-qb', 'fix-x');
  writeFileSync(path.join(cwd, 'x.txt'), 'x');
  git(cwd, 'add', 'x.txt');
  git(cwd, 'commit', '-qm', 'fix x');
  hook('Stop');
  const info = await waitFor(() => workers.get(worker.id)!, (w) => w.worktree?.branch === 'fix-x');
  assert.equal(info.worktree!.made, office);
  assert.equal(updates.at(-1)?.worktree?.branch, 'fix-x');
  // Saved, for a restarted office and for `agent-office prune`.
  const saved = JSON.parse(readFileSync(path.join(f.data, 'workers.json'), 'utf8')) as WorkerInfo[];
  assert.deepEqual(saved.find((w) => w.id === worker.id)?.worktree, info.worktree);
  // O at the desk: the PR it opened, not "has no commits on office/… yet".
  const pr = await workers.openPr(worker.id, 'Cody');
  assert.deepEqual(pr, { prs: [{ number: 242, url: 'https://github.com/o/r/pull/242', existed: true, dirty: false }], failed: [] });
  assert.deepEqual(workers.get(worker.id)?.pr, { number: 242, url: 'https://github.com/o/r/pull/242' });
  // Sent home: the worktree goes, with its branch and the office's (which holds nothing fix-x lacks).
  const home = await workers.kill(worker.id, 'all');
  assert.equal(home.error, undefined);
  assert.equal(home.note, `Deleted ${worker.name}'s worktree and branch fix-x`);
  assert.equal(git(f.root, 'branch', '--list', 'fix-x', office), '');
  assert.ok(!existsSync(cwd));
  // One that checked out a branch from before it was hired leaves that branch be.
  execFileSync('git', ['branch', 'release'], { cwd: f.root, env: { ...process.env, GIT_COMMITTER_DATE: '@1000000000 +0000' } });
  const other = workers.spawn('desk-2', 'test', 'look at the release branch', true);
  assert.notEqual(typeof other, 'string'); if (typeof other === 'string') return;
  git(path.join(f.root, other.worktree!.path), 'checkout', '-q', 'release');
  const left = await workers.kill(other.id, 'all');
  assert.equal(left.note, `Deleted ${other.name}'s worktree and branch ${other.worktree!.branch}`);
  assert.equal(git(f.root, 'branch', '--list', '--format=%(refname:short)', 'release', other.worktree!.branch), 'release');
});

test("the office's branch keeps a worker's commits once it has moved on: the dialog warns, and sending it home never deletes them", async (t) => {
  const f = carryOnFixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(f.root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.root, 'a.txt'), 'a');
  git(f.root, 'add', 'a.txt');
  git(f.root, 'commit', '-qm', 'init');
  execFileSync('git', ['branch', 'release'], { cwd: f.root, env: { ...process.env, GIT_COMMITTER_DATE: '@1000000000 +0000' } });
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  /** A worker that commits on the office's branch, then goes to another one. */
  const hire = (desk: string, ...checkout: string[]) => {
    const w = workers.spawn(desk, 'test', 'commit, then switch branches', true);
    if (typeof w === 'string') throw new Error(w);
    const cwd = path.join(f.root, w.worktree!.path);
    writeFileSync(path.join(cwd, `${desk}.txt`), desk);
    git(cwd, 'add', `${desk}.txt`);
    git(cwd, 'commit', '-qm', `work at ${desk}`);
    git(cwd, 'checkout', '-q', ...checkout);
    return { w, cwd, office: w.worktree!.branch };
  };
  const tip = (branch: string) => git(f.root, 'log', '-1', '--format=%s', branch);
  // Onto release, which was there before it: the commit is only on the office's branch.
  const a = hire('desk-1', 'release');
  assert.deepEqual(await workers.inspectWorktree(a.w.id), { exists: true, dirty: 0, ahead: 1, unpushed: 1 });
  assert.equal(workers.get(a.w.id)?.worktree?.made, a.office);
  // Deleting the worktree and branch anyway: release isn't the office's, and the office's has the commit.
  const sent = await workers.kill(a.w.id, 'all');
  assert.equal(sent.error, undefined);
  assert.equal(sent.note, `Deleted ${a.w.name}'s worktree and kept branch ${a.office} — it has 1 unpushed commit`);
  assert.ok(!existsSync(a.cwd));
  assert.equal(tip(a.office), 'work at desk-1');
  assert.equal(tip('release'), 'init');
  // Sent home with no choice (the queue recycling its desk, leave-on-merge): nothing goes.
  const b = hire('desk-2', 'release');
  assert.equal((await workers.kill(b.w.id)).note, `Kept ${b.w.name}'s worktree and branch release — it has 1 unpushed commit`);
  assert.ok(existsSync(b.cwd));
  assert.equal(tip(b.office), 'work at desk-2');
  // A branch of its own, cut from main without that commit: it goes, the office's stays.
  const c = hire('desk-3', '-b', 'fix-z', 'main');
  const own = await workers.kill(c.w.id, 'all');
  assert.equal(own.note, `Deleted ${c.w.name}'s worktree and branch fix-z, and kept branch ${c.office} — it has 1 unpushed commit`);
  assert.equal(git(f.root, 'branch', '--list', 'fix-z'), '');
  assert.equal(tip(c.office), 'work at desk-3');
});

test("a worker that renames the office's branch goes home with it; one that deletes it leaves the branch it's on", async (t) => {
  const f = carryOnFixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(f.root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.root, 'a.txt'), 'a');
  git(f.root, 'add', 'a.txt');
  git(f.root, 'commit', '-qm', 'init');
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const hire = (desk: string) => {
    const w = workers.spawn(desk, 'test', 'fix x and name the branch after it', true);
    if (typeof w === 'string') throw new Error(w);
    return { w, cwd: path.join(f.root, w.worktree!.path), office: w.worktree!.branch };
  };
  const a = hire('desk-1');
  const token = (await waitFor(() => launches(f), (x) => x.length > 0))[0].env.hookToken!;
  const hook = (event: string, extra = {}) => assert.equal(workers.handleHook(a.w.id, token, event, { session_id: 'renamed', ...extra }), true);
  hook('SessionStart');
  hook('UserPromptSubmit', { prompt: 'fix x and name the branch after it' });
  writeFileSync(path.join(a.cwd, 'x.txt'), 'x');
  git(a.cwd, 'add', 'x.txt');
  git(a.cwd, 'commit', '-qm', 'fix x');
  git(a.cwd, 'branch', '-m', 'fix-x');
  hook('Stop');
  // Followed there, with nothing to remember: office/… is gone, fix-x is it.
  const info = await waitFor(() => workers.get(a.w.id)!, (w) => w.worktree?.branch === 'fix-x');
  assert.equal(info.worktree!.made, undefined);
  const sent = await workers.kill(a.w.id, 'all');
  assert.equal(sent.error, undefined);
  assert.equal(sent.note, `Deleted ${a.w.name}'s worktree and branch fix-x`);
  assert.equal(git(f.root, 'branch', '--list', 'fix-x', a.office), '');
  assert.ok(!existsSync(a.cwd));
  // Renamed with nothing unpushed (its PR merged, say) and sent home before it came to rest: all of it goes.
  const b = hire('desk-2');
  git(b.cwd, 'branch', '-m', 'fix-y');
  assert.deepEqual(await workers.kill(b.w.id), { note: `Deleted ${b.w.name}'s worktree and branch fix-y` });
  assert.equal(git(f.root, 'branch', '--list', 'fix-y', b.office), '');
  // The office's branch deleted instead: git can't say whether the one it's on is its own, so it stays.
  const c = hire('desk-3');
  git(c.cwd, 'checkout', '-qb', 'fix-w');
  git(c.cwd, 'branch', '-D', c.office);
  assert.deepEqual(await workers.kill(c.w.id, 'all'), { note: `Deleted ${c.w.name}'s worktree and kept branch fix-w` });
  assert.equal(git(f.root, 'branch', '--list', '--format=%(refname:short)', 'fix-w', c.office), 'fix-w');
  assert.ok(!existsSync(c.cwd));
});

test("only a branch the worker made is its own to delete, and the office's stays when it has commits that one doesn't", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'office-made-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('commit', '-qm', 'init');
  // A branch that was there long before any worker (its reflog says it was made in 2001).
  execFileSync('git', ['branch', 'release'], { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: '@1000000000 +0000' } });
  const trees = new Worktrees(dir);
  const made = trees.create('mochi-1234');
  assert.notEqual(typeof made, 'string'); if (typeof made === 'string') return;
  const cwd = path.join(dir, made.path);
  const gitIn = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  // A commit on the office's branch, then a fresh branch from main that doesn't have it.
  writeFileSync(path.join(cwd, 'o.txt'), 'o');
  gitIn('add', 'o.txt');
  gitIn('commit', '-qm', 'on the office branch');
  gitIn('checkout', '-qb', 'fix-y', 'main');
  assert.equal(await trees.branchOf(made), 'fix-y');
  assert.equal(await trees.madeSince('fix-y', made.branch), true);
  assert.equal(await trees.madeSince('release', made.branch), false);
  assert.equal(await trees.madeSince('main', made.branch), false);
  assert.equal(await trees.remove({ ...made, branch: 'fix-y', made: made.branch }, 'all'), undefined);
  assert.equal(git('branch', '--list', 'fix-y'), '');
  assert.equal(git('branch', '--list', made.branch).replace(/^\*?\s+/, ''), made.branch);
});

test("a worker whose worktree was deleted outside the office waits, marked lost, instead of failing to start; rebuilding puts it back and it carries on", async (t) => {
  const f = carryOnFixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(f.root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.root, 'a.txt'), 'a');
  git(f.root, 'add', 'a.txt');
  git(f.root, 'commit', '-qm', 'init');
  const officeWith = (updates: WorkerInfo[], toasts: string[]) =>
    new WorkerManager(f.root, f.data, f.claude, ['--from-test'], { url: 'http://127.0.0.1:1', token: '' }, { ...events(updates), toast: (text) => toasts.push(text) }, ledger(f.data));
  const before = officeWith([], []);
  const hire = async (deskId: string, session: string) => {
    const n = launches(f).length;
    const w = before.spawn(deskId, 'test', `task for ${session}`, true);
    assert.notEqual(typeof w, 'string');
    if (typeof w === 'string') throw new Error(w);
    const token = (await waitFor(() => launches(f), (x) => x.length > n)).at(-1)!.env.hookToken!;
    assert.equal(before.handleHook(w.id, token, 'SessionStart', { session_id: session }), true);
    return w;
  };
  const kept = await hire('desk-1', 'kept-branch');
  const gone = await hire('desk-2', 'gone-branch');
  // Kept did some work on its branch; gone's branch goes with its folder.
  const keptDir = path.join(f.root, kept.worktree!.path);
  writeFileSync(path.join(keptDir, 'work.txt'), 'work');
  git(keptDir, 'add', 'work.txt');
  git(keptDir, 'commit', '-qm', 'work');
  before.shutdown(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Deleted while the office was down, by hand.
  rmSync(keptDir, { recursive: true, force: true });
  rmSync(path.join(f.root, gone.worktree!.path), { recursive: true, force: true });
  git(f.root, 'worktree', 'prune');
  git(f.root, 'branch', '-D', gone.worktree!.branch);

  const updates: WorkerInfo[] = [];
  const toasts: string[] = [];
  const after = officeWith(updates, toasts);
  t.after(() => after.shutdown());
  const launched = launches(f).length;
  await after.start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Nobody started, nobody was told "could not start": both wait at their desks, marked lost.
  assert.equal(launches(f).length, launched);
  assert.deepEqual(toasts, []);
  assert.deepEqual(after.get(kept.id)?.lost, { branch: 'here' });
  assert.deepEqual(after.get(gone.id)?.lost, { branch: 'gone' });
  assert.equal(after.get(kept.id)?.status, 'offline');
  assert.match(after.resume(kept.id) ?? '', /worktree .* was deleted outside agent-office/);
  assert.equal(launches(f).length, launched);

  // Put back on its own branch, work and all, and it carries on its conversation.
  assert.deepEqual(await after.rebuild(kept.id), { rebuilt: true, note: undefined });
  assert.equal(git(keptDir, 'rev-parse', '--abbrev-ref', 'HEAD'), kept.worktree!.branch);
  assert.ok(existsSync(path.join(keptDir, 'work.txt')));
  assert.equal(after.get(kept.id)?.lost, undefined);
  const resumed = await waitFor(() => launches(f).slice(launched), (x) => x.length > 0);
  assert.ok(resumed[0].args.includes('--resume') && resumed[0].args.includes('kept-branch'));

  // Its branch gone too: made again from where it started.
  const again = await after.rebuild(gone.id);
  assert.equal(again.rebuilt, true);
  assert.match(again.note ?? '', /was deleted too/);
  assert.equal(git(path.join(f.root, gone.worktree!.path), 'rev-parse', 'HEAD'), gone.worktree!.base);
  assert.equal(after.get(gone.id)?.lost, undefined);
  assert.deepEqual(toasts, []);
});

test('a new agent’s first prompt ends with the language rule; a resume, a shell and a kanban task do not get it again', async (t) => {
  const f = fixture();
  const updates: WorkerInfo[] = [];
  isolateProviderEnvironment(f, t);
  const previousExit = process.env.FAKE_AGENT_EXIT_MS;
  const previousLog = process.env.FAKE_AGENT_LOG;
  process.env.FAKE_AGENT_LOG = f.log;
  t.after(() => {
    if (previousExit === undefined) delete process.env.FAKE_AGENT_EXIT_MS;
    else process.env.FAKE_AGENT_EXIT_MS = previousExit;
    if (previousLog === undefined) delete process.env.FAKE_AGENT_LOG;
    else process.env.FAKE_AGENT_LOG = previousLog;
    f.close();
  });
  const RULE = 'Talk to the user in Finnish.\nWrite everything that leaves the office in English.';
  let rule = '';
  const prompts: PromptSource = { text: (id) => PROMPTS[id].text, agent: () => undefined, language: () => rule };
  const workers = new WorkerManager(f.root, f.data, f.claude, ['--from-test'], { url: 'http://127.0.0.1:1', token: '' }, events(updates), ledger(f.data), undefined, prompts);
  t.after(() => workers.shutdown());
  const launches = (id: string) => f.read().filter((r) => r.kind === 'claude' && r.args.includes('--settings') && r.stdin === undefined && r.env.workerId === id);

  // Without a language the prompt is exactly what it was.
  const plain0 = workers.spawn('desk-1', 'Ada', 'Fix the dog');
  assert.equal(typeof plain0, 'object');
  if (typeof plain0 === 'string') return;
  const [first0] = await waitFor(() => launches(plain0.id), (l) => l.length === 1);
  assert.equal(first0.args.at(-1), 'Fix the dog');
  workers.kill(plain0.id);

  rule = RULE;
  // A plain worker: the rule after the prompt, and not in what the sign shows.
  const plain = workers.spawn('desk-2', 'Ada', 'Fix the cat');
  assert.equal(typeof plain, 'object');
  if (typeof plain === 'string') return;
  const [first] = await waitFor(() => launches(plain.id), (l) => l.length === 1);
  assert.equal(first.args.at(-1), `Fix the cat\n\n${RULE}`);
  assert.equal(plain.activity, 'Fix the cat');
  // The provider reports its whole launch prompt back as the first prompt: the rule is not the work.
  assert.equal(workers.handleHook(plain.id, first.env.hookToken!, 'SessionStart', { session_id: 'plain-session' }), true);
  assert.equal(workers.handleHook(plain.id, first.env.hookToken!, 'UserPromptSubmit', { prompt: first.args.at(-1) }), true);
  assert.equal(workers.get(plain.id)?.activity, 'Fix the cat');
  assert.ok(!JSON.stringify(workers.get(plain.id)?.task ?? '').includes('Finnish'));
  // Carrying on its session: the rule is already in it.
  leave(f, plain.id);
  await waitFor(() => workers.get(plain.id)?.status, (s) => s === 'exited');
  assert.equal(workers.resume(plain.id, 'And the bird'), undefined);
  const [, again] = await waitFor(() => launches(plain.id), (l) => l.length === 2);
  assert.ok(again.args.includes('--resume'));
  assert.equal(again.args.at(-1), 'And the bird');

  // A worker that never reported a session starts over on its next prompt: the rule again, kept off its activity too.
  const fish = workers.spawn('desk-5', 'Ada', 'Fix the fish');
  assert.equal(typeof fish, 'object');
  if (typeof fish === 'string') return;
  const [fish1] = await waitFor(() => launches(fish.id), (l) => l.length === 1);
  assert.equal(workers.handleHook(fish.id, fish1.env.hookToken!, 'UserPromptSubmit', { prompt: fish1.args.at(-1) }), true);
  leave(f, fish.id);
  await waitFor(() => workers.get(fish.id)?.status, (s) => s === 'exited');
  assert.equal(workers.resume(fish.id, 'And the bird'), undefined);
  const [, fish2] = await waitFor(() => launches(fish.id), (l) => l.length === 2);
  assert.equal(fish2.args.at(-1), `And the bird\n\n${RULE}`);
  assert.equal(workers.handleHook(fish.id, fish2.env.hookToken!, 'UserPromptSubmit', { prompt: fish2.args.at(-1) }), true);
  assert.equal(workers.get(fish.id)?.activity, 'And the bird');

  // A board agent: the brief, the request, then the rule.
  const hired = workers.station('station-issues', 'Ada', 'File one about the dog');
  assert.equal(typeof hired, 'object');
  if (typeof hired === 'string') return;
  const [board] = await waitFor(() => launches(hired.info.id), (l) => l.length === 1);
  assert.ok(board.args.at(-1)!.startsWith(stationBrief('issues', prompts)));
  assert.ok(board.args.at(-1)!.endsWith(`File one about the dog\n\n${RULE}`));
  // Woken with no session to carry on (it never reported one): it starts over, brief and rule again.
  leave(f, hired.info.id);
  await waitFor(() => workers.get(hired.info.id)?.status, (s) => s === 'exited');
  const woken = workers.station('station-issues', 'Ada', 'Close the duplicates');
  assert.equal(typeof woken === 'object' && woken.hired, false);
  const [, over] = await waitFor(() => launches(hired.info.id), (l) => l.length === 2);
  assert.ok(over.args.at(-1)!.startsWith(stationBrief('issues', prompts)));
  assert.ok(over.args.at(-1)!.endsWith(`Close the duplicates\n\n${RULE}`));

  // A kanban task's prompts carry the rule themselves, and a shell has no prompt.
  const task = workers.spawn('desk-3', 'Ada', 'Task prompt', false, 'agent', undefined, undefined, undefined, undefined, undefined, [], undefined, { kanban: { taskId: 1, role: 'implementer' } });
  assert.equal(typeof task, 'object');
  if (typeof task === 'string') return;
  const [kanban] = await waitFor(() => launches(task.id), (l) => l.length === 1);
  assert.equal(kanban.args.at(-1), 'Task prompt');
  const shell = workers.spawn('desk-4', 'Ada', 'echo hi', false, 'shell');
  assert.equal(typeof shell, 'object');
  if (typeof shell !== 'string') assert.ok(!f.read().some((r) => (r.stdin ?? '').includes('Finnish')));
});

test("a mid-turn worker whose worktree was deleted while the office was down can't carry on: that is recorded, for whoever waits for it", async (t) => {
  const f = carryOnFixture(t);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  git(f.root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(f.root, 'a.txt'), 'a');
  git(f.root, 'add', 'a.txt');
  git(f.root, 'commit', '-qm', 'init');
  const before = manager(f, f.claude, []);
  const w = before.spawn('desk-1', 'test', 'task for lost-turn', true);
  assert.notEqual(typeof w, 'string'); if (typeof w === 'string') return;
  const token = (await waitFor(() => launches(f), (x) => x.length > 0))[0].env.hookToken!;
  assert.equal(before.handleHook(w.id, token, 'SessionStart', { session_id: 'lost-turn' }), true);
  assert.equal(before.handleHook(w.id, token, 'UserPromptSubmit', { session_id: 'lost-turn', prompt: 'task for lost-turn' }), true);
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  rmSync(path.join(f.root, w.worktree!.path), { recursive: true, force: true });
  git(f.root, 'worktree', 'prune');

  const after = manager(f, f.claude, []);
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.carriesOn(w.id), true, 'before its turn comes');
  await waitFor(() => after.carryOnDropped(w.id), (x) => !!x);
  assert.match(after.carryOnDropped(w.id)!, /worktree .* was deleted outside agent-office/);
  assert.equal(after.carriesOn(w.id), false);
});

test("a finished worker whose terminal didn't survive is marked restarted at the new start, so its old teammates aren't counted", async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  await before.start();
  const w = await hireInState(f, before, 'desk-1', 'finished-run', 'done');
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const stopped = Date.now();

  const after = manager(f, f.claude, []);
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.cutOffStatus(w.id), 'done');
  assert.ok(after.restartedAt(w.id)! >= stopped);
  assert.equal(after.get(w.id)?.status, 'starting');
});

test('turning carrying on off before a worker\'s turn wakes it without the prompt and records that it was dropped', async (t) => {
  const f = carryOnFixture(t);
  const before = manager(f, f.claude, []);
  await before.start();
  const w = await hireInState(f, before, 'desk-1', 'switched-off', 'working');
  before.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const after = manager(f, f.claude, []);
  t.after(() => after.shutdown());
  await after.start();
  assert.equal(after.carriesOn(w.id), true);
  after.carryOn = () => false; // before its turn comes
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 2))[1];
  assert.equal(promptOf(resumed), undefined);
  assert.equal(after.carryOnDropped(w.id), 'carrying on after a restart was turned off');
  assert.equal(after.carriesOn(w.id), false);
});

test('an office stopped again before the carried-on worker has heard its prompt still carries it on the next time', async (t) => {
  const f = carryOnFixture(t);
  const first = manager(f, f.claude, []);
  await first.start();
  const w = await hireInState(f, first, 'desk-1', 'twice', 'working');
  first.shutdown(false);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const second = manager(f, f.claude, []);
  await second.start();
  assert.equal(promptOf((await waitFor(() => launches(f), (x) => x.length >= 2))[1]), CARRY_ON_PROMPT);
  assert.equal(second.carriesOn(w.id), false, 'not prompted twice');
  second.shutdown(false); // before any hook of the carried-on worker
  await new Promise((resolve) => setTimeout(resolve, 200));
  const saved = savedWorkers(f).find((x) => x.id === w.id)!;
  // Still booting, or already busy by what its terminal printed (that races the stop): mid-turn either way.
  assert.equal(saved.midTurn, true);
  assert.ok(saved.cutOff === 'starting' || saved.cutOff === 'working', `cut off as ${saved.cutOff}`);

  const third = manager(f, f.claude, []);
  t.after(() => third.shutdown());
  third.carryOnStaggerMs = 5000;
  await third.start();
  assert.equal(third.carriesOn(w.id), true);
  assert.equal(promptOf((await waitFor(() => launches(f), (x) => x.length >= 3))[2]), CARRY_ON_PROMPT);
});

test("a host terminal that is gone at the next start leaves the worker cut off as it was saved: a plain one carries on, a task's worker is left to the engine", async (t) => {
  const f = carryOnFixture(t);
  const saved = (id: string, deskId: string, sessionId: string, extra = {}) => ({
    id, kind: 'agent', provider: 'claude', deskId, name: id, sessionId, hookToken: `${id}-token`, midTurn: true,
    pty: { id: `${id}-pty`, status: 'working', acked: true }, ...extra,
  });
  writeFileSync(path.join(f.data, 'workers.json'), JSON.stringify([saved('plain', 'desk-1', 'plain-session'), saved('task', 'desk-2', 'task-session', { kanban: { taskId: 3, role: 'implementer' } })]));
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  await workers.start();
  assert.equal(workers.cutOffStatus('plain'), 'working');
  assert.equal(workers.cutOffStatus('task'), 'working');
  const resumed = await waitFor(() => launches(f), (x) => x.length >= 2);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('plain-session'))!), CARRY_ON_PROMPT);
  assert.equal(promptOf(resumed.find((r) => r.args.includes('task-session'))!), undefined);
});

test("a task's worker the engine follows is told to continue when its terminal host dies under a running office", async (t) => {
  const f = carryOnFixture(t);
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  await workers.start();
  const w = await hireInState(f, workers, 'desk-1', 'followed-run', 'working');
  w.kanban = { taskId: 3, role: 'implementer' };
  workers.follows(w.id, true);
  (workers as any).host.sock.destroy(); // the host dies
  const resumed = (await waitFor(() => launches(f), (x) => x.length >= 2))[1];
  assert.ok(resumed.args.includes('followed-run'));
  assert.equal(promptOf(resumed), CARRY_ON_PROMPT);
});

const DIALOG = ' Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don\'t ask again for npm test commands in /foo\n   3. No, and tell Claude what to do differently (esc)\n';

test('claudeAsking matches Claude Code permission dialogs and nothing else', () => {
  assert.equal(claudeAsking(DIALOG), true);
  assert.equal(claudeAsking(' Do you want to proceed?\n   1. Yes\n ❯ 2. No, and tell Claude what to do differently (esc)\n'), true);
  assert.equal(claudeAsking('│ Do you want to proceed?\n│ ❯ 1. Yes\n│   2. No (esc)\n'), true);
  assert.equal(claudeAsking(' Do you want to proceed?\n ❯ Yes\n   No\n'), true, 'a dialog without numbers');
  assert.equal(claudeAsking(' ❯ No\n   Yes\n'), true, 'No first');
  assert.equal(claudeAsking('   1. Yes\n   2. Yes, and enable auto mode\n   3. Yes, and don\'t ask again\n ❯ 4. No\n'), true);
  assert.equal(claudeAsking(' ❯ 1. Yes\n   2. Deny, and tell Claude what to do differently\n'), true);
  assert.equal(claudeAsking('The options are:\n1. Yes, go on\n2. No, stop\n'), false, 'a list without the cursor');
  assert.equal(claudeAsking(' ❯ 1. Yes\n   2. Yes, always\n'), false);
  assert.equal(claudeAsking(`${' '.repeat(50_000)}x\n ❯ Yes\n   No\n`), true, 'a long blank lead is no trouble');
  assert.equal(claudeAsking('I said Yes\n1. Yes we can\nand then no\nNo way'), false);
  assert.equal(claudeAsking('1. Yes\n\n\n\n\n\n\n\n2. No'), false);
  assert.equal(claudeAsking('all tests passed\n$ '), false);
});

/** A Claude worker with a real headless terminal, for checkAnswered: no workers, no PTY. */
function screenWorker(status: 'needs_input' | 'working' | 'done') {
  const w = { info: { kind: 'agent', provider: 'claude', status, cols: 100, rows: 30, waitingSince: 1 }, bootBlocked: false } as unknown as Worker;
  w.term = newTerm(w, { title() {} });
  return w;
}
const draw = (w: Worker, text: string) => new Promise<void>((resolve) => w.term!.write('\x1b[2J\x1b[H' + text.replace(/\n/g, '\r\n'), resolve));

test('a Claude prompt seen on the screen and then gone is answered, but only on a later check', async () => {
  const w = screenWorker('needs_input');
  const seen: string[] = [];
  const set = (x: Worker, s: WorkerStatus) => { x.info.status = s; x.info.waitingSince = (x.info.waitingSince ?? 0) + 1; seen.push(s); };
  await draw(w, DIALOG);
  checkAnswered(w, set, 1000);
  await draw(w, 'running tests...\n');
  checkAnswered(w, set, 2000);
  assert.deepEqual(seen, [], 'the first check that finds it gone only notes it');
  checkAnswered(w, set, 2100);
  assert.deepEqual(seen, [], 'too soon');
  await draw(w, DIALOG);
  checkAnswered(w, set, 2300);
  await draw(w, 'running tests...\n');
  checkAnswered(w, set, 2400);
  checkAnswered(w, set, 2800);
  assert.deepEqual(seen, [], 'back on screen in between resets the timer');
  checkAnswered(w, set, 2950);
  assert.deepEqual(seen, ['working']);
  // The next queued prompt appears: asking again.
  await draw(w, DIALOG);
  checkAnswered(w, set, 3000);
  assert.deepEqual(seen, ['working', 'needs_input']);
  await draw(w, 'x\n');
  checkAnswered(w, set, 3100);
  checkAnswered(w, set, 3700);
  assert.deepEqual(seen, ['working', 'needs_input', 'working']);
});

test('a prompt never seen on the screen leaves the worker asking', async () => {
  const w = screenWorker('needs_input');
  const seen: string[] = [];
  await draw(w, 'a question the pattern does not know\n');
  for (const at of [1000, 2000, 3000]) checkAnswered(w, (_x, s) => seen.push(s), at);
  assert.deepEqual(seen, []);
  assert.equal(w.info.status, 'needs_input');
});

test('a worker that is working without the screen having moved it is left alone when a dialog shows', async () => {
  const w = screenWorker('working');
  const seen: string[] = [];
  await draw(w, DIALOG);
  checkAnswered(w, (_x, s) => seen.push(s), 1000);
  assert.deepEqual(seen, []);
});

test('PostToolUse still answers a permission prompt through the hooks', async (t) => {
  const f = carryOnFixture(t);
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const worker = await hireInState(f, workers, 'desk-1', 'post-tool', 'needs_input');
  const token = launches(f).at(-1)!.env.hookToken!;
  workers.handleHook(worker.id, token, 'PostToolUse', { session_id: 'post-tool', tool_name: 'Bash' });
  assert.equal(workers.get(worker.id)?.status, 'working');
});

test('an Interrupt hook (Claude Code 2.1.335+) ends a turn that fired no Stop', async (t) => {
  const f = carryOnFixture(t);
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const asking = await hireInState(f, workers, 'desk-1', 'interrupted', 'needs_input');
  const token = launches(f).at(-1)!.env.hookToken!;
  // As 2.1.337 sends it when a permission prompt is answered with Esc.
  assert.equal(workers.handleHook(asking.id, token, 'Interrupt', { session_id: 'interrupted', hook_event_name: 'Interrupt', source: 'user', reason: 'permission_denied', via: 'terminal' }), true);
  assert.equal(workers.get(asking.id)?.status, 'done');
  workers.handleHook(asking.id, token, 'UserPromptSubmit', { session_id: 'interrupted', prompt: 'go on' });
  assert.equal(workers.get(asking.id)?.status, 'working');
  workers.handleHook(asking.id, token, 'Interrupt', { session_id: 'interrupted', source: 'user' });
  assert.equal(workers.get(asking.id)?.status, 'done');
});

test('the Interrupt hook follows the Claude the workers launch: --agent when it is Claude, else claude on PATH', (t) => {
  const f = fixture();
  isolateProviderEnvironment(f, t);
  t.after(() => f.close());
  // Each version in a folder of its own, as `claude` (`claude.cmd` on Windows, found through PATHEXT).
  const install = (version: string) => {
    const dir = path.join(f.root, `claude-${version}`);
    mkdirSync(dir, { recursive: true });
    return fakeClaude(dir, 'claude', `${version} (Claude Code)`);
  };
  const setPath = (claude: string) => {
    process.env.PATH = `${path.dirname(claude)}${path.delimiter}${process.env.PATH}`;
  };
  const interrupt = (agent: string) =>
    asking(() => {
      const workers = manager(f, agent, []);
      workers.shutdown();
      return !!JSON.parse(readFileSync(path.join(f.data, 'claude-hooks.json'), 'utf8')).hooks.Interrupt;
    });
  // Without the extension, as an --agent is given: the command search finds claude.cmd on Windows (and the office knows it is Claude).
  const older = install('2.1.332').replace(/\.cmd$/, '');
  const newer = install('2.1.337').replace(/\.cmd$/, '');
  setPath(newer);
  assert.equal(interrupt(older), false, 'an older --agent stops at a Settings Warning even with a newer claude on PATH');
  assert.equal(interrupt('claude'), true);
  assert.equal(interrupt(f.codex), true, 'Claude workers of an office on another agent run claude on PATH');
  setPath(older);
  assert.equal(interrupt(newer), true, 'a newer --agent has it with an older claude on PATH');
  assert.equal(interrupt(f.codex), false);
});

/** The permission dialog as Claude Code 2.1.337 draws it (captured in a PTY; 2.1.332's differs only in its key hints). */
const DIALOG_2_1_337 = ` Bash command
 Create probe-dir and touch x.txt inside it
 mkdir -p probe-dir && touch probe-dir/x.txt
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for mkdir -p probe-dir and touch probe-dir/x.txt commands in
      /tmp/proj
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 Esc to cancel · Tab to amend · ctrl+x r to report unwanted prompt
`;

test('the screens of Claude Code 2.1.337 are still read', () => {
  assert.equal(claudeAsking(DIALOG_2_1_337), true);
  // Its notices start with a ∷ mark now.
  assert.match(claudeBlocked('∷ Not logged in · Run /login', false) ?? '', /isn't signed in/);
  assert.match(claudeBlocked(' Let\'s get started.\n Choose the text style that looks best with your terminal\n', true) ?? '', /setup prompt/);
  assert.match(claudeBlocked(' Select login method:\n ❯ 1. Claude account with subscription\n', true) ?? '', /setup prompt/);
  assert.match(claudeBlocked(' Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder\n', true) ?? '', /setup prompt/);
});

test('a worker that needs input has its screen looked at even when nothing was drawn since', async () => {
  const w = screenWorker('needs_input');
  Object.assign(w, { screenDirty: false, lastLines: [], keyframeAt: Date.now(), viewers: new Map() });
  await draw(w, DIALOG);
  w.screenDirty = false; // drawn and flushed before it said it needs input
  let checked = 0;
  flushScreens([w], { screen() {} } as unknown as WorkerEvents, () => checked++);
  assert.equal(checked, 1);
  w.info.status = 'working';
  flushScreens([w], { screen() {} } as unknown as WorkerEvents, () => checked++);
  assert.equal(checked, 1, 'a clean screen of a working one is left alone');
});

test('once a hook is heard after the screen answered a prompt, later output that looks like one changes nothing', async (t) => {
  const w = screenWorker('needs_input');
  const seen: string[] = [];
  const set = (x: Worker, s: WorkerStatus) => { x.info.status = s; seen.push(s); };
  await draw(w, DIALOG);
  checkAnswered(w, set, 1000);
  await draw(w, 'running tests...\n');
  checkAnswered(w, set, 1100);
  checkAnswered(w, set, 1700);
  assert.deepEqual(seen, ['working']);
  hookHeard(w); // its PostToolUse, say
  await draw(w, ' ⎿ ❯ Yes\n ❯ Yes\n   No\n');
  checkAnswered(w, set, 5000);
  assert.deepEqual(seen, ['working'], 'a tool printed something like a prompt');

  // And the manager tells of every hook it hears.
  const f = carryOnFixture(t);
  const workers = manager(f, f.claude, []);
  t.after(() => workers.shutdown());
  const worker = await hireInState(f, workers, 'desk-1', 'watched', 'working');
  const inner = (workers as unknown as { workers: Map<string, Worker> }).workers.get(worker.id)!;
  inner.promptWatch = { seen: false, left: true };
  workers.handleHook(worker.id, launches(f).at(-1)!.env.hookToken!, 'PreToolUse', { session_id: 'watched', tool_name: 'Read' });
  assert.equal(inner.promptWatch, undefined);
});

test('a prompt open in a terminal taken back after a restart is seen above the mark of what this run printed', async () => {
  const w = screenWorker('needs_input');
  const seen: string[] = [];
  const set = (x: Worker, s: WorkerStatus) => { x.info.status = s; seen.push(s); };
  await draw(w, DIALOG); // the restored screen: the cursor ends below the options
  w.fresh = w.term!.registerMarker(0);
  checkAnswered(w, set, 1000);
  await new Promise<void>((resolve) => w.term!.write('\x1b[2J\x1b[5;1Hrunning tests...\r\n', resolve));
  checkAnswered(w, set, 1100);
  checkAnswered(w, set, 1700);
  assert.deepEqual(seen, ['working']);
});
