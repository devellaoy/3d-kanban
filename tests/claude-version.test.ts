// Which Claude Code takes the Interrupt hook: its version as `claude --version` says it, and the settings written for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claudeVersion, hasInterruptHook, parseClaudeVersion, writeHookSettings } from '../src/server/providers/claude.js';
import { asking, fakeClaude } from './support/claude-version.js';

test('parseClaudeVersion reads what claude --version prints, nothing else', () => {
  assert.deepEqual(parseClaudeVersion('2.1.337 (Claude Code)\n'), [2, 1, 337]);
  assert.deepEqual(parseClaudeVersion('2.1.332'), [2, 1, 332]);
  assert.equal(parseClaudeVersion('fake-agent-ready'), undefined);
  assert.equal(parseClaudeVersion('off'), undefined);
  assert.equal(parseClaudeVersion(''), undefined);
});

test('claudeVersion asks the command itself, on Windows through its .cmd shim; a failure is unknown', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  asking(() => {
    assert.deepEqual(claudeVersion(fakeClaude(dir, 'new', '2.1.337 (Claude Code)')), [2, 1, 337]);
    assert.deepEqual(claudeVersion(fakeClaude(dir, 'old', '2.1.332 (Claude Code)')), [2, 1, 332]);
    assert.equal(claudeVersion(fakeClaude(dir, 'broken', '2.1.337 (Claude Code)', 1)), undefined, 'a failed run says nothing');
    assert.equal(claudeVersion(fakeClaude(dir, 'other', 'something else')), undefined);
    assert.equal(claudeVersion(path.join(dir, 'missing')), undefined);
    assert.equal(claudeVersion(null), undefined);
  });
  process.env.AGENT_OFFICE_CLAUDE_VERSION = '2.1.340';
  try {
    assert.deepEqual(claudeVersion(path.join(dir, 'missing')), [2, 1, 340], 'the variable answers instead');
  } finally {
    process.env.AGENT_OFFICE_CLAUDE_VERSION = 'off';
  }
});

test('claudeVersion gives up on a command that ignores SIGTERM: unknown, and the office starts', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-version-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // `exec` keeps the ignored SIGTERM, and leaves no child holding the pipe open.
  const stubborn = path.join(dir, 'claude');
  writeFileSync(stubborn, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n", { mode: 0o755 });
  const started = Date.now();
  assert.equal(asking(() => claudeVersion(stubborn, 300)), undefined);
  assert.ok(Date.now() - started < 5000, `stopped after ${Date.now() - started} ms`);
});

test('hasInterruptHook: from 2.1.335 on, never for an unknown version', () => {
  assert.equal(hasInterruptHook([2, 1, 334]), false);
  assert.equal(hasInterruptHook([2, 1, 335]), true);
  assert.equal(hasInterruptHook([2, 1, 337]), true);
  assert.equal(hasInterruptHook([2, 2, 0]), true);
  assert.equal(hasInterruptHook([3, 0, 0]), true);
  assert.equal(hasInterruptHook([2, 0, 999]), false);
  assert.equal(hasInterruptHook(undefined), false);
});

test('the hook settings name Interrupt only for a Claude Code that has it', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hooks = (interrupt: boolean) => JSON.parse(readFileSync(writeHookSettings(dir, interrupt), 'utf8')).hooks;
  assert.match(hooks(true).Interrupt[0].hooks[0].command, /event=Interrupt/);
  assert.equal(hooks(false).Interrupt, undefined, 'an older one would stop at a Settings Warning screen');
  assert.ok(hooks(false).Stop, 'the rest is the same');
});
