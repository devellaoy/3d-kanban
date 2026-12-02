import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scriptCommand } from '../src/server/kanban/integrations/env/interp.js';

const NODE = '/opt/node/bin/node';

test('a Node script without a shebang is run by the given Node on every platform, whatever the case of its extension', () => {
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    for (const file of ['/s/setup.mjs', '/s/a.cjs', '/s/b.js', '/s/C.MJS', 'C:\\s\\d.Js']) {
      assert.deepEqual(scriptCommand(file, platform, NODE), { cmd: NODE, args: [file] }, `${platform} ${file}`);
    }
  }
});

test('any other file is the command itself on macOS and Linux and is refused on Windows', () => {
  for (const platform of ['linux', 'darwin'] as const) assert.deepEqual(scriptCommand('/s/setup.sh', platform, NODE), { cmd: '/s/setup.sh', args: [] });
  assert.equal(scriptCommand('C:\\s\\setup.sh', 'win32', NODE), "on Windows a script must be a Node script (.mjs, .cjs or .js): regenerate the project's environment scripts");
  assert.equal(typeof scriptCommand('/s/noext', 'win32', NODE), 'string');
});

test('the defaults are this platform and this Node', () => {
  assert.deepEqual(scriptCommand('/s/x.mjs'), { cmd: process.execPath, args: ['/s/x.mjs'] });
});

test('on macOS and Linux an executable Node script with a shebang is run as itself (its own interpreter), on Windows by Node', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'env-interp-'));
  try {
    const own = path.join(dir, 'own.mjs');
    writeFileSync(own, '#!/usr/bin/env node\n');
    chmodSync(own, 0o755);
    assert.deepEqual(scriptCommand(own, 'linux', NODE), { cmd: own, args: [] });
    assert.deepEqual(scriptCommand(own, 'win32', NODE), { cmd: NODE, args: [own] });
    // The executable bit alone (every published script has it) or the shebang alone is not enough.
    const plain = path.join(dir, 'plain.mjs');
    writeFileSync(plain, 'console.log(1)\n');
    chmodSync(plain, 0o555);
    assert.deepEqual(scriptCommand(plain, 'linux', NODE), { cmd: NODE, args: [plain] });
    chmodSync(own, 0o644);
    assert.deepEqual(scriptCommand(own, 'linux', NODE), { cmd: NODE, args: [own] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
