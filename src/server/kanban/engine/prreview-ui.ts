// The test before a pull-request review (the request's `uiTest`, which tests a UI, an API or anything else): the pr-review phase's first run, by an implementer-role agent in
// a fresh worktree of every git repository of the project (not only those the pull requests are in, so a UI that uses a backend change can be run) on the target branch of the first pull request tested in each (else the configured base branch; only a starting point: nothing is run there), who tests what the pull requests change (a UI with real browser actions, an API by its endpoints and through the project's UIs that use what it changes, anything else through its entry point), takes pictures of a UI change at the head into the task's images folder and writes a test report in the task's grant folder (ui-test-report.md; the reply is the
// fallback when it left none). The pictures stay with the task (a posted review attaches the ones a finding shows in, postreview.ts); the reviewers read the report.
// When its turn ends the tester goes home with its worktree, and the review starts by itself (machine event `prUiTested`). Split out of prreview-launch.ts; PrReviews hands it the request and the engine's deps.

import path from 'node:path';
import type { FloorDef } from '../../building.js';
import type { Floor } from '../../floor.js';
import { nextFreeSeat } from '../../../shared/layout.js';
import type { WorkerInfo } from '../../../shared/protocol.js';
import type { DepartureIntent, KanbanPrReviewRequest, KanbanTask } from '../../../shared/kanban/types.js';
import { projectRepos, repoSources } from '../projects.js';
import { reposText, skillPhase, type ComposeExtra } from './compose.js';
import type { Live, Via } from './live.js';
import { queuedOf, type RunEffect } from './machine.js';
import { fetchPrHeads, headFetchCommand, prKey, prLine, repoOf, trusted, type HeadPr } from './prheads.js';
import type { PrReviewDeps } from './prreview-launch.js';
import { slot, slotPatch } from './slot.js';
import { typeable } from './turnhold.js';
import { ensureUiImagesDir, keepUiTestReport, ownUiTestReport, resetUiTestReport, uiImagesDir } from './uitesting.js';
import { instructionReadDirs } from './launchdirs.js';
import { removeNestedWorktrees, workspaceTrees } from '../../workers/worktree.js';
import { Worktrees, workspaceOf } from '../../worktrees.js';
import { worktreeDir } from '../../worktree-home.js';
import { grantDir } from '../uploads.js';

const ENGINE: DepartureIntent = { by: 'Kanban', reason: 'engine' };
/** The heading the tester's prompt asks its report to start with (an older prompt text said "UI test report"). */
const REPORT_HEADING = /^#{1,6}\s*(?:UI\s+)?test report\b/im;

/**
 * Sends a tester home. With `all` its workspace goes whole: the `pr-<n>` worktrees it made inside it too, which the home's removal alone
 * leaves beside the repositories' worktrees of a workspace of several, with git's entries (a replaced tester and a finished one alike).
 */
async function testerHome(d: PrReviewDeps, task: KanbanTask, floor: Floor, info: WorkerInfo, want: 'keep' | 'all'): Promise<void> {
  // Never before the environment's cleanup, when it ran in the workspace (the environment plugin's rule): a failed one keeps the workspace.
  const how = want === 'all' && d.ctx.env ? await d.ctx.env.retire(task.id, info) : want;
  if (want === 'all' && how === 'keep') d.note(task, `${info.name}'s worktree stays on disk: the cleanup of the task's environment did not succeed there. It is removed after a cleanup succeeds.`);
  if (how === 'all' && info.worktree) await removeNestedWorktrees(workspaceTrees(floor.dir, new Worktrees(floor.dir), info), worktreeDir(floor.dir, workspaceOf(info)!));
  await floor.sendHome(info.id, how, ENGINE);
}

/**
 * Hires the tester: it never carries on an earlier one (a Retry, an office restart or an answer to its question starts the UI test
 * again, with what the user said); the old tester goes home with its worktree first. Like every hire it may be queued.
 */
export async function launchUi(d: PrReviewDeps, req: KanbanPrReviewRequest, task: KanbanTask, def: FloorDef, floor: Floor, via: Via, asked: RunEffect): Promise<string | { queued: string } | undefined> {
  const kept = typeof asked.text === 'string' && asked.text ? asked.text : undefined;
  const defaults = d.ctx.settings.get().defaults;
  const tool = defaults.tool, model = defaults.model, effort = defaults.effort;
  const adapter = d.adapters[tool];
  // Every git repository of the project besides the primary, not only those the pull requests are in: the UI that uses a backend change is run from its own worktree.
  const involved = projectRepos(def).filter((r) => !r.primary && r.kind === 'git').map((r) => r.id);

  const prev = slot(task, 'implementer').workerId ? floor.workers.get(slot(task, 'implementer').workerId!) : undefined;
  // A test starts over: the worktrees an earlier test or review of the task kept (the environment plugin's) are taken away with the earlier tester's.
  await d.ctx.env?.dropKept(task.id);
  if (prev) await testerHome(d, task, floor, prev, 'all');
  d.update(task.id, slotPatch('implementer', { workerId: null, sessionId: null }));
  // An earlier tester's report is not this one's: its files go, so the tester can create the report itself (the office's copies are
  // read-only), and a file that could not be removed is remembered, never to be taken for the new test's report.
  resetUiTestReport(d.ctx.repo, d.ctx.filesDir, task.id);

  const owner = d.hireOwner(task, via.who);
  const signIn = owner && tool === 'claude' && d.ctx.runAs && !d.ctx.runAs.claudeReady(owner) ? d.signInMissing(task, owner, via.who) : undefined;
  const full = signIn ? undefined : d.noRoom(floor, undefined, undefined, 'implementer');
  if (full) return { queued: full };

  const run = d.ctx.repo.createRun({ taskId: task.id, phase: 'pr-review', role: 'implementer', tool, model, effort, launch: { ...queuedOf({ ...asked, pending: undefined, phase: 'pr-review', role: 'implementer' }), prompt: kept ? asked.prompt : 'pr.uitest', ...(via.commentId !== undefined ? { commentId: via.commentId } : {}) } });
  d.ctx.broadcast({ t: 'kanban.run', run, project: task.project }, task.project);
  const fail = (err: string) => (d.finishRun(run.id, task.project, { status: 'failed', error: err }), err);
  if (signIn) return fail(signIn);
  // A fork's pull request, or one not confirmed not to be, is never checked out or run: it is left out of the test, and the prompt says why.
  const all = req.prs as HeadPr[], testable = all.filter(trusted);
  if (!testable.length) return fail('No pull request is confirmed not to be from a fork, and the office never checks out or runs code that might be: there is nothing to test');
  // Every head and each repository's first target, fetched while the configured bases are, all bounded.
  const headsP = fetchPrHeads(def, testable, d.git, true, d.headsMs);
  await d.freshBase(floor, def, involved);
  const heads = await headsP; // before the desk is picked: no await between picking it and the hire (see PrReviews.launch)
  const desk = nextFreeSeat((id) => floor.workers.deskOccupied(id), floor.workers.wing?.() ?? 0, floor.workers.removed?.())?.id;
  if (!desk) {
    d.finishRun(run.id, task.project, { status: 'interrupted', error: 'There was no free desk for its tester' });
    return { queued: d.noRoom(floor, undefined, undefined, 'implementer') ?? "Queued: there's no free desk on the floor for its worker. It starts by itself when one frees." };
  }

  const note = (p: HeadPr) => {
    const got = heads.fetched.get(prKey(p));
    const repo = repoOf(def, p);
    const start = repo ? heads.uiBases[path.resolve(repo.dir)] : undefined;
    // The way to the head by hand is the host's own (GitHub's pull ref, elsewhere the head branch): the line gives it, the prompt only points at the line.
    const cmd = headFetchCommand(repo, p);
    const byHand = cmd ? `${cmd}, then FETCH_HEAD is its head` : undefined;
    const head = got ? `its head is fetched as origin/${got.ref}${byHand ? ` (if that ref is missing: ${byHand})` : ''}`
      : byHand ? `its head is not fetched: ${byHand}`
      : 'its head is not fetched, and the office has no command to give for it: fetch its head branch from origin yourself (git fetch origin <its branch>), then FETCH_HEAD is its head';
    // The target is information only: the tester tests and photographs the head, never the target.
    const target = !p.base ? 'its target branch is not known, and your workspace is on the configured base branch'
      : p.base === start ? `it targets ${p.base}, which your workspace starts from (origin/${p.base})`
      : `it targets ${p.base}${start ? `, not ${start} that your workspace starts from` : ', and your workspace is on the configured base branch'}`;
    return `${prLine(p)} — ${head}; ${target}`;
  };
  const prs = [
    ...testable.map(note),
    ...all.filter((p) => !trusted(p)).map((p) => `${prLine(p)} — ${p.fork === true ? 'from a fork' : 'the office could not confirm it is not from a fork'}: not checked out, not run and not tested`),
  ];
  const x: ComposeExtra = {
    phase: 'implement', // the tester ends its turn like an implementer: the work-done line
    prs: prs.join('\n'),
    prRepos: reposText(def, { repoIds: involved, workspace: undefined }, floor.dir),
    prRepoIds: involved,
    text: kept,
  };
  const imagesDir = uiImagesDir(d.ctx.filesDir, task.id);
  try {
    ensureUiImagesDir(imagesDir);
  } catch (err) {
    return fail(`The folder for the pictures couldn't be made: ${(err as Error).message}`);
  }
  const prompt = typeable(d.compose.build('pr.uitest', def, task, tool, floor.dir, x));
  const extras = d.ctx.workerExtras(task.id, tool, skillPhase('implement'));
  const launchArgs = adapter.launchArgs('implement', { ...d.ctx.settings.launchPermissions(task.project, task.overrides), sandbox: false, network: true, addDirs: [grantDir(d.ctx.filesDir, task.id)], readDirs: instructionReadDirs(d.ctx, task.project), model, effort, extra: extras.args });
  const by = `${via.who?.name ?? 'Kanban'} (kanban #${task.id})`;
  const hired = floor.workers.spawn(desk, by, prompt, true, 'agent', tool, adapter.spawnModel(model), adapter.spawnEffort(effort), undefined, owner, repoSources(def, involved), undefined, {
    launchArgs,
    bases: { ...d.baseBranches(def, involved), ...heads.uiBases }, // each repository's tester worktree starts from the target of the first pull request tested there
    kanban: { taskId: task.id, role: 'implementer' },
    env: extras.env,
    settingsFile: 'kanban',
  });
  if (typeof hired === 'string') {
    if (!/taken out of the floor/.test(hired)) return fail(hired);
    d.finishRun(run.id, task.project, { status: 'interrupted', error: hired });
    return { queued: d.noRoom(floor, undefined, undefined, 'implementer') ?? "Queued: its desk was taken out of the floor. It starts by itself when a desk frees." };
  }
  const live: Live = { taskId: task.id, runId: run.id, phase: 'implement', ui: true, role: 'implementer', tool, workerId: hired.id, floorId: task.project, exitPlan: false, ended: false, eff: { ...asked, pending: undefined, ...(kept ? { text: kept } : {}) }, via, ack: () => d.ctx.repo.clearRunLaunch(run.id) };
  d.follow(live, prompt);
  d.ctx.repo.updateRun(run.id, { workerId: hired.id });
  d.update(task.id, { ...slotPatch('implementer', { workerId: hired.id }), runState: 'running' });
  d.exitedAtHire(live);
  return undefined;
}

/**
 * The report of a UI test, from what the tester wrote in its file (`own`, see readUiTestReport) and its last reply: the file's
 * text comes first; a reply that is a report too (it has the report's heading) and says something the file does not is kept
 * after it, so neither a draft in the file nor a short reply loses the other's findings. Without a file it is the reply.
 */
export function uiTestReport(own: string | undefined, reply: string): string {
  const text = reply.trim();
  if (!own) return text;
  const flat = (t: string) => t.replace(/\s+/g, ' ').trim();
  if (!REPORT_HEADING.test(text) || flat(own).includes(flat(text))) return own;
  return `${own}\n\n---\n\nThe tester's final reply:\n\n${text}`;
}

/**
 * The tester's turn ended with its reply. Its report (uiTestReport) is one text: it replaces whatever is at the report's path as
 * the office's own copy, which the reviewers read, and it is the `result` comment of the task. The tester goes home with its
 * worktree removed (a worker that is not a reviewer would keep it), unless the task's environment ran in a folder inside it: then the
 * environment plugin keeps it (`env.wantsKept`) so a person can run that environment from the task's Environment tab. The review starts.
 * Returns the machine event for that.
 */
export async function uiEnded(d: PrReviewDeps, task: KanbanTask, live: Live, text: string, say: (kind: 'result', text: string) => void): Promise<{ type: 'prUiTested' }> {
  const report = uiTestReport(ownUiTestReport(d.ctx.repo, d.ctx.filesDir, task.id), text);
  say('result', report);
  // Whatever the tester left at the path is replaced unread: a file over the limit, a link or a folder is not compared with or written through.
  // What was kept goes in a task event, so a file that could not be replaced is never named to the reviewers: they get the text.
  keepUiTestReport(d.ctx.repo, d.ctx.filesDir, task.id, report);
  const floor = d.ctx.floor(live.floorId);
  const info = floor?.workers.get(live.workerId);
  if (info) {
    const keep = !!d.ctx.env?.wantsKept(task.id, info, 'tester');
    if (keep) await d.ctx.env!.keep(task.id, info, 'tester');
    await testerHome(d, task, floor!, info, keep ? 'keep' : 'all');
  }
  d.update(task.id, slotPatch('implementer', { workerId: null, sessionId: null }));
  return { type: 'prUiTested' };
}
