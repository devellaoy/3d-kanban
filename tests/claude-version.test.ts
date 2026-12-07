// Which Claude Code takes the Interrupt hook: its version read off the install, and the settings written for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claudeVersion, hasInterruptHook, installedVersion, writeHookSettings } from '../src/server/providers/claude.js';

function file(p: string, content = '') {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

test('claudeVersion reads the version off Homebrew, native and npm installs, through their links', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-version-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const link = (target: string, name: string) => {
    const p = path.join(root, 'bin', name);
    mkdirSync(path.dirname(p), { recursive: true });
    symlinkSync(target, p);
    return p;
  };
  assert.deepEqual(claudeVersion(link(file(path.join(root, 'Caskroom/claude-code@latest/2.1.332/claude')), 'brew')), [2, 1, 332]);
  assert.deepEqual(claudeVersion(link(file(path.join(root, 'share/claude/versions/2.1.337')), 'native')), [2, 1, 337]);
  // npm under asdf: the path names node's version, the package Claude's.
  const pkg = path.join(root, 'asdf/installs/nodejs/20.11.0/lib/node_modules/@anthropic-ai/claude-code');
  file(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.334' }));
  assert.deepEqual(claudeVersion(link(file(path.join(pkg, 'bin/claude.exe')), 'npm')), [2, 1, 334]);
  // Linux's native installer: ~/.local/bin/claude links to ~/.local/share/claude/versions/<version>.
  assert.deepEqual(claudeVersion(link(file(path.join(root, 'home/.local/share/claude/versions/2.1.335')), 'linux-native')), [2, 1, 335]);
  // Windows' npm: a claude.cmd shim beside node_modules, which is no link to the package.
  const npmDir = path.join(root, 'AppData/Roaming/npm');
  file(path.join(npmDir, 'node_modules/@anthropic-ai/claude-code/package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.1.336' }));
  assert.deepEqual(claudeVersion(file(path.join(npmDir, 'claude.cmd'))), [2, 1, 336]);
  assert.equal(claudeVersion(file(path.join(root, 'plain/claude'))), undefined, 'nothing names it');
  assert.equal(claudeVersion(link(file(path.join(root, 'opt/toolchain/20.11.0/bin/claude')), 'toolchain')), undefined, "another tool's version in the path is not Claude's");
  assert.equal(claudeVersion(file(path.join(root, 'opt/20.11.0/claude'))), undefined);
  assert.equal(claudeVersion(path.join(root, 'missing')), undefined);
  assert.equal(claudeVersion(null), undefined);
});

test('installedVersion reads Windows paths as well as POSIX ones, and only the install folders of Claude', () => {
  assert.deepEqual(installedVersion('C:\\Users\\ada\\.local\\share\\claude\\versions\\2.1.337'), [2, 1, 337]);
  assert.deepEqual(installedVersion('/home/linuxbrew/.linuxbrew/Caskroom/claude-code/2.1.336/claude'), [2, 1, 336]);
  assert.equal(installedVersion('C:\\tools\\20.11.0\\claude.exe'), undefined);
  assert.equal(installedVersion('C:\\Users\\ada\\.local\\bin\\claude.exe'), undefined, "Windows' native launcher is a copy: unknown");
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
