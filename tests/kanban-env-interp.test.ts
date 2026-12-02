import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptCommand } from '../src/server/kanban/integrations/env/interp.js';

const NODE = '/opt/node/bin/node';

test('a Node script is run by the given Node on every platform, whatever the case of its extension', () => {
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
