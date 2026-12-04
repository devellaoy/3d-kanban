// GitHub.submitReview: the review goes to gh as raw -f fields, and GitHub's refusals read as sentences.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GitHub } from '../src/server/github.js';
import { diffAtHead } from '../src/server/github-review.js';
import { ownPull, reviewedHead } from '../src/client/ui/github/review-model.js';

/** A gh that records its arguments and, given GitHub's `refusal`, fails as `gh api` does on a 422: the answer on stdout, its headline on stderr. */
function fakeGh(refusal = '') {
  const root = mkdtempSync(path.join(tmpdir(), 'gh-review-'));
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  const log = path.join(root, 'args.json');
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.join(' ').includes('pulls/')) require('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));
if (${JSON.stringify(refusal)} && args.join(' ').includes('/reviews')) { process.stdout.write(JSON.stringify({ message: 'Unprocessable Entity', errors: [${JSON.stringify(refusal)}], status: '422' })); process.stderr.write('gh: Unprocessable Entity (HTTP 422)'); process.exit(1); }
process.stdout.write('[]');
`,
  );
  chmodSync(path.join(bin, 'gh'), 0o755);
  const was = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${was}`;
  return { args: () => JSON.parse(readFileSync(log, 'utf8')) as string[], done: () => ((process.env.PATH = was), rmSync(root, { recursive: true, force: true })) };
}

async function review(refusal: string, ...rest: [event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT', body: string, commit?: string]) {
  const gh = fakeGh(refusal);
  const dir = mkdtempSync(path.join(tmpdir(), 'gh-review-dir-'));
  try {
    const error = await new GitHub(dir, () => {}, () => {}, { nameWithOwner: 'o/r' }).submitReview(5, rest[0], rest[1], rest[2]);
    return { error, args: gh.args() };
  } finally {
    gh.done();
    rmSync(dir, { recursive: true, force: true });
  }
}

const skip = process.platform === 'win32';

test('submitReview: an approval without text sends the event alone', { skip }, async () => {
  const { error, args } = await review('', 'APPROVE', '  ');
  assert.equal(error, undefined);
  assert.deepEqual(args.slice(args.indexOf('--method')), ['--method', 'POST', 'repos/o/r/pulls/5/reviews', '-f', 'event=APPROVE']);
});

test('submitReview: the text and the head commit go as -f fields', { skip }, async () => {
  const sha = 'a'.repeat(40);
  const { args } = await review('', 'REQUEST_CHANGES', 'fix it', sha);
  assert.ok(args.includes('event=REQUEST_CHANGES') && args.includes('body=fix it') && args.includes(`commit_id=${sha}`));
});

test('submitReview: a text that names a file is sent as it is', { skip }, async () => {
  const { args } = await review('', 'COMMENT', '@/etc/hosts');
  assert.ok(args.includes('body=@/etc/hosts'));
  assert.ok(!args.includes('-F'));
});

test('submitReview: GitHub refusing your own pull request reads as a sentence', { skip }, async () => {
  const { error } = await review('Review Can not approve your own pull request', 'APPROVE', '');
  assert.match(String(error), /^GitHub doesn't let you approve your own pull request: sign in to your own GitHub/);
});

test('submitReview: another refusal keeps GitHub\'s reason, and the review\'s own text never picks the sentence', { skip }, async () => {
  const { error } = await review('Something else is wrong', 'COMMENT', 'there is a pending review and a commit_id here');
  assert.equal(error, 'gh: Unprocessable Entity (HTTP 422): Something else is wrong');
});

/** A board whose head commit reads as `heads` in turn (the last one from then on). */
const board = (...heads: (string | Error)[]) => ({
  pullDiff: async () => 'diff',
  pullHead: async () => {
    const head = heads.length > 1 ? heads.shift()! : heads[0];
    if (head instanceof Error) throw head;
    return head;
  },
});

test('diffAtHead: the diff names its commit only when the head stood still while it was read', async () => {
  assert.deepEqual(await diffAtHead(board('aaa'), 5), { diff: 'diff', head: 'aaa' });
  // A push between the two looks: nobody can say which commit the diff is of.
  assert.deepEqual(await diffAtHead(board('aaa', 'bbb'), 5), { diff: 'diff' });
  assert.deepEqual(await diffAtHead(board(new Error('gh is down')), 5), { diff: 'diff' });
});

test('reviewedHead: a review is pinned only when the conversation and the diff were read at one commit', () => {
  assert.equal(reviewedHead('aaa', 'aaa'), 'aaa');
  // The head moved between the two fetches: the window shows A's diff under B's head, so nothing to approve.
  assert.equal(reviewedHead('bbb', 'aaa'), '');
  assert.equal(reviewedHead('aaa', ''), '');
  assert.equal(reviewedHead(undefined, undefined), '');
  assert.equal(ownPull({ author: 'Office-Bot' }, { viewer: 'office-bot' }), true);
  assert.equal(ownPull({ author: 'alice' }, { viewer: '' }), false);
});
