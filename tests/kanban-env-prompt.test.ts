import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generationPrompt } from '../src/server/kanban/integrations/env/prompt.js';

const cur = (file: string) => ({ file, text: 'some text' });
const input = (platform: NodeJS.Platform) => ({
  projectName: 'Shop',
  instructions: 'npm start',
  draftDir: 'C:\\Users\\Ann Lee\\office\\draft',
  platform,
  current: { dir: 'C:\\Users\\Ann Lee\\office\\cur', general: cur('C:\\Users\\Ann Lee\\office\\cur\\general.md'), testing: cur(''), prReview: cur(''), repos: [] },
});

test('the Windows prompt asks for Node scripts and prints its paths with forward slashes, quoted in commands', () => {
  const p = generationPrompt(input('win32'));
  assert.match(p, /"file": "setup\.mjs"/);
  assert.doesNotMatch(p, /\.sh"/);
  assert.match(p, /office-tasks env run --draft "C:\/Users\/Ann Lee\/office\/draft" <id>/);
  assert.match(p, /office-tasks env publish "C:\/Users\/Ann Lee\/office\/draft"/);
  assert.match(p, /C:\/Users\/Ann Lee\/office\/cur\/general\.md/);
  assert.equal(p.includes('\\'), false, 'no backslash path is printed');
  assert.doesNotMatch(p, /chmod \+x|#!|executable file/);
  assert.match(p, /process\.env\.OFFICE_ENV_INFO_FILE/);
  assert.match(p, /shell: true/);
  assert.match(p, /forced/);
});

test('the macOS/Linux prompt still asks for bash scripts with a shebang', () => {
  const p = generationPrompt(input('darwin'));
  assert.match(p, /"file": "setup\.sh"/);
  assert.match(p, /shebang \(bash or node\), made executable \(chmod \+x\)/);
  assert.match(p, /end with `exec` of the app/);
  assert.match(p, /script without a shebang is run by the office's own Node/);
  assert.doesNotMatch(p, /\.mjs"/);
});
