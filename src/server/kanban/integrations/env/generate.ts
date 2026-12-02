// Making the scripts from a project's environment instructions: a generation task (an ordinary implement
// task whose description is a fixed prompt) writes and tests a draft with the real runner, and publishing
// is gated on passing test runs of exactly that content. The status of a project's scripts is derived from
// the files and the settings whenever it is read, so a generation that died never leaves it "generating".

import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { EnvProposal, ProjectEnvState, ProjectEnvStatus } from '../../../../shared/kanban/env.js';
import type { KanbanCaller } from '../../registry.js';
import { taskDefaults } from '../../create.js';
import { INSTRUCTIONS_MAX } from '../../settings.js';
import { putOfficeFile } from '../../officefile.js';
import { grantDir } from '../../uploads.js';
import type { EnvCore } from './core.js';
import { generationPrompt } from './prompt.js';
import { cleanupLeftovers, projectScripts, publishScripts, readDraftSet, readProjectRecord, removeProjectScripts, textHash, writeProjectRecord, type ProjectEnvRecord } from './store.js';

/** The draft folder of a generation task. */
export const draftDirOf = (filesDir: string, taskId: number) => path.join(grantDir(filesDir, taskId), 'env-draft');

/** The file in the generation task's grant folder that holds its whole prompt (the description only points at it). */
export const generationFileOf = (filesDir: string, taskId: number) => path.join(grantDir(filesDir, taskId), 'env-generation.md');

/** The folder of the generation task's grant folder that holds the complete current instruction texts, one file each. */
export const currentDirOf = (filesDir: string, taskId: number) => path.join(grantDir(filesDir, taskId), 'env-current');

export class EnvGenerator {
  /** One change of a project's generation at a time. */
  private chains = new Map<string, Promise<unknown>>();

  constructor(private readonly core: EnvCore) {}

  private get ctx() {
    return this.core.ctx;
  }

  private text(project: string): string {
    return this.ctx.settings.project(project).environmentInstructions.trim();
  }

  private open(rec: ProjectEnvRecord | undefined): number | undefined {
    const id = rec?.genTaskId;
    if (id && rec?.revokedGen === id) return undefined;
    const t = id ? this.ctx.repo.getTask(id) : undefined;
    return t && t.status !== 'done' && t.status !== 'archived' ? t.id : undefined;
  }

  /** The project's scripts and where their making stands, derived from the files and the current text. */
  status(project: string): ProjectEnvStatus {
    const rec = readProjectRecord(this.ctx.filesDir, project);
    const set = projectScripts(this.ctx.filesDir, project);
    const text = this.text(project);
    const h = textHash(text);
    const open = this.open(rec);
    const current = !!set && rec?.sourceHash === h;
    let status: ProjectEnvState;
    if (!text) status = 'none';
    // Published for this text by the generation task that is still open: done, whatever the task goes on doing.
    else if (current && (!open || rec?.publishedGen === open)) status = 'ready';
    else if (open) status = rec?.genHash === h ? 'generating' : 'stale';
    else if (set) status = 'stale';
    else status = rec?.genHash === h ? 'failed' : 'none';
    return {
      status,
      ...(rec?.genTaskId ? { genTaskId: rec.genTaskId } : {}),
      scripts: (set?.manifest.scripts ?? []).map((s) => ({ id: s.id, label: s.label, kind: s.kind })),
      ...(rec?.updatedAt ? { updatedAt: rec.updatedAt } : {}),
      hasProposal: !!rec?.proposal,
      leftovers: cleanupLeftovers(this.ctx.filesDir, project, (id) => !!this.ctx.repo.getTask(id)),
    };
  }

  /** Tells the project's browsers how its scripts stand. */
  push(project: string): void {
    this.ctx.broadcast({ t: 'kanban.envProject', project, status: this.status(project) }, project);
  }

  private save(project: string, patch: Partial<ProjectEnvRecord>) {
    const { status: _stale, ...rec } = readProjectRecord(this.ctx.filesDir, project) ?? { sourceHash: '', updatedAt: 0 };
    writeProjectRecord(this.ctx.filesDir, project, { ...rec, ...patch, updatedAt: Date.now() });
  }

  private serial<T>(project: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(project) ?? Promise.resolve()).catch(() => undefined).then(fn);
    this.chains.set(project, run);
    return run;
  }

  // --- Triggers -----------------------------------------------------------------------------------

  /** The project's settings were saved: starts a generation for a changed text, drops the scripts of an emptied one. */
  onSettingsSaved(project: string, who: KanbanCaller): Promise<void> {
    return this.serial(project, async () => {
      const rec = readProjectRecord(this.ctx.filesDir, project);
      const set = projectScripts(this.ctx.filesDir, project);
      const text = this.text(project);
      const h = textHash(text);
      if (!text) {
        // Tasks already set up clean with their own snapshots.
        const open = this.open(rec);
        if (set || rec?.sourceHash || rec?.genHash || open) {
          removeProjectScripts(this.ctx.filesDir, project);
          // The generation task that is still open must not publish for a text that is gone (or for the next one saved).
          this.save(project, { sourceHash: '', genHash: undefined, proposal: undefined, ...(open ? { revokedGen: open } : {}) });
        }
      } else if (!(set && rec?.sourceHash === h) && rec?.genHash !== h && !this.open(rec)) {
        const err = await this.start(project, who, h);
        if (err) this.ctx.toast(project, err, 'warn');
        return;
      }
      this.push(project);
    });
  }

  /** The Regenerate button: a new generation task for the present text, unless one is open. Why not, or nothing. */
  generate(project: string, who: KanbanCaller): Promise<string | void> {
    return this.serial(project, async () => {
      if (!this.ctx.project(project)) return `There's no project ${project}`;
      const open = this.open(readProjectRecord(this.ctx.filesDir, project));
      if (open) return `Task #${open} is already making the scripts`;
      const text = this.text(project);
      if (!text) return "Write the project's environment and run instructions first";
      return this.start(project, who, textHash(text));
    });
  }

  /** Creates and starts the generation task for the text with hash `h`. Why not, or nothing. */
  private async start(project: string, who: KanbanCaller, h: string): Promise<string | void> {
    const { ctx } = this;
    const def = ctx.project(project);
    if (!def) return `There's no project ${project}`;
    const repos = ctx.repos(project);
    const ps = ctx.settings.project(project);
    const task = ctx.repo.createTask({
      project,
      title: `Environment scripts for ${def.name}`,
      description: 'The scripts are being described.',
      type: 'implement',
      repoIds: repos.map((r) => r.id),
      // No plan, no review: a script-writing job with a test of its own.
      ...taskDefaults(ctx, project, { usePlan: false, planApproval: 'auto', useReview: false }),
      createdBy: who.name,
      ...(who.accountId ? { createdByAccount: who.accountId } : {}),
      flags: { descriptionLocked: true },
    });
    const draftDir = draftDirOf(ctx.filesDir, task.id);
    // The prompt carries the project's instructions, which a visitor of the office must not read through the task's description:
    // it goes to a file in the task's own folder and the description only points at it. The file exists before the task starts.
    // The current instruction texts go in whole, as files next to it (a text may be 20000 characters and the agent returns the full replacement).
    const currentDir = currentDirOf(ctx.filesDir, task.id);
    const current = {
      dir: currentDir,
      general: { file: path.join(currentDir, 'general.md'), text: ps.generalInstructions },
      testing: { file: path.join(currentDir, 'testing.md'), text: ps.testingInstructions },
      prReview: { file: path.join(currentDir, 'pr-review.md'), text: ps.prReviewInstructions },
      repos: repos.map((r) => ({ id: r.id, name: r.name, file: path.join(currentDir, `repo-${r.id}.md`), text: r.instructions ?? '' })),
    };
    const prompt = generationPrompt({ projectName: def.name, instructions: ps.environmentInstructions, draftDir, platform: process.platform, current });
    const file = generationFileOf(ctx.filesDir, task.id);
    try {
      mkdirSync(currentDir, { recursive: true, mode: 0o700 });
      for (const c of [current.general, current.testing, current.prReview, ...current.repos]) putOfficeFile(c.file, c.text);
      if (!putOfficeFile(file, prompt)) throw new Error('the file could not be written');
    } catch (e) {
      ctx.repo.deleteTask(task.id);
      return `The instructions for the scripts could not be written to ${file}: ${(e as Error).message}`;
    }
    ctx.repo.updateTask(task.id, {
      description: `This task makes the scripts that set up, run and clean up a task's environment in ${def.name}. Read ${file} now and follow it exactly.`,
    });
    this.save(project, { genTaskId: task.id, genHash: h, genSource: h, revokedGen: undefined, proposal: undefined });
    ctx.repo.appendEvent(task.id, 'created', { by: who.name, via: 'environment scripts' });
    ctx.taskChanged(task.id);
    this.push(project);
    const err = await ctx.engine.start(task.id, who);
    ctx.taskChanged(task.id);
    if (typeof err === 'string' && err) return `Task #${task.id} was made for the scripts but didn't start: ${err}`;
  }

  // --- Publishing ---------------------------------------------------------------------------------

  /**
   * Publishes the draft in `dir` as the project's scripts, when every script has a last draft run by `taskId` on exactly this content that
   * passed (setup and cleanup ended ok, a start script got ready and is still up or was stopped: one that ended by itself after it was ready, with an error or without, has failed: the app is not there to be used). Why not, or what was published.
   */
  publish(taskId: number, project: string, dir: string): string | { scripts: number; proposal: boolean; notes: string[] } {
    const { ctx, core } = this;
    const rec = readProjectRecord(ctx.filesDir, project);
    if (rec?.genTaskId !== taskId) return `Only the generation task of the project may publish its scripts (task #${rec?.genTaskId ?? '?'})`;
    if (rec.revokedGen === taskId) return "Not published, and nothing from this task will be: the project's environment and run instructions were removed (or changed) after this task was made. Stop here; a new task makes the scripts when new instructions are saved.";
    if (!this.text(project)) return "The project's environment and run instructions are empty now: there is nothing to make scripts from";
    // The scripts are from the text this task was made for, whatever the text is now (then they read stale).
    const source = rec.genSource ?? rec.genHash;
    if (!source) return "This task's instructions are gone: nothing is published from it";
    const set = readDraftSet(dir);
    if (typeof set === 'string') return set;
    // The runs are checked against the COPY that is put in place (publishScripts), not the draft folder, which may change under the check.
    const untested = (hash: string): string | undefined => {
      const lacking = set.manifest.scripts.filter((s) => {
        const r = core.runner.lastRun(taskId, s.id);
        return !(r && r.hash === hash && (s.kind === 'start' ? r.reachedReady && !r.selfEnded && (r.status === 'ready' || r.status === 'stopped') : r.status === 'ok'));
      });
      // The draft environment must have been cleaned last: the cleanup's passing run ended after the setup's.
      const setupRun = core.runner.lastRun(taskId, set.manifest.scripts.find((s) => s.kind === 'setup')!.id);
      const cleanup = set.manifest.scripts.find((s) => s.kind === 'cleanup')!;
      const cleanupRun = core.runner.lastRun(taskId, cleanup.id);
      if (!lacking.length && !((cleanupRun?.endedAt ?? 0) > (setupRun?.endedAt ?? Infinity))) {
        return `Not published: the last cleanup run must end after the last setup run (the draft environment is cleaned last). Run ${cleanup.id} again with office-tasks env run --draft ${dir} ${cleanup.id}.`;
      }
      if (lacking.length) {
        return `Not published: these scripts have no passing test run on the content as it is now: ${lacking.map((s) => `${s.id} (${s.kind === 'start' ? 'run it until it is ready, then stop it: an app that ends by itself has failed, whatever its exit code' : 'run it until it ends ok'})`).join(', ')}. Run them with office-tasks env run --draft ${dir} <id> (any change to any file of the draft makes all earlier runs count for nothing).`;
      }
      return undefined;
    };
    const done = publishScripts(ctx.filesDir, project, set.manifest, dir, untested);
    if (typeof done === 'string') return done;
    const { proposal, notes } = this.readProposal(project, dir);
    this.save(project, { sourceHash: source, publishedGen: taskId, proposal });
    this.push(project);
    return { scripts: set.manifest.scripts.length, proposal: !!proposal, notes };
  }

  /** The clean-up suggestion the generator left beside the draft: kept for what differs from the present texts and fits the limits. */
  private readProposal(project: string, dir: string): { proposal?: EnvProposal; notes: string[] } {
    const notes: string[] = [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path.join(dir, 'instructions.json'), 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') notes.push('instructions.json could not be read as JSON; no suggestion was kept');
      return { notes };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { notes: ['instructions.json must be an object; no suggestion was kept'] };
    const r = raw as Record<string, unknown>;
    const ps = this.ctx.settings.project(project);
    const out: EnvProposal = {};
    const field = (key: 'general' | 'testing' | 'prReview', current: string) => {
      const v = r[key];
      if (v === undefined) return;
      if (typeof v !== 'string' || v.length > INSTRUCTIONS_MAX) return void notes.push(`${key} was left out: it must be text of at most ${INSTRUCTIONS_MAX} characters`);
      if (v.trim() !== current.trim()) out[key] = v;
    };
    field('general', ps.generalInstructions);
    field('testing', ps.testingInstructions);
    field('prReview', ps.prReviewInstructions);
    if (r.repos && typeof r.repos === 'object' && !Array.isArray(r.repos)) {
      const known = new Map(this.ctx.repos(project).map((x) => [x.id, x.instructions ?? '']));
      for (const [id, v] of Object.entries(r.repos as Record<string, unknown>)) {
        if (!known.has(id)) notes.push(`repository ${id} is not one of the project's: left out`);
        else if (typeof v !== 'string' || v.length > INSTRUCTIONS_MAX) notes.push(`repository ${id} was left out: it must be text of at most ${INSTRUCTIONS_MAX} characters`);
        else if (v.trim() !== known.get(id)!.trim()) (out.repos ??= {})[id] = v;
      }
    }
    return { ...(Object.keys(out).length ? { proposal: out } : {}), notes };
  }

  // --- The suggestion -----------------------------------------------------------------------------

  /** The stored suggestion and the present texts of the fields it covers. */
  proposal(project: string): { proposal: EnvProposal | null; current: EnvProposal } {
    const p = readProjectRecord(this.ctx.filesDir, project)?.proposal;
    const ps = this.ctx.settings.project(project);
    const current: EnvProposal = {};
    if (p?.general !== undefined) current.general = ps.generalInstructions;
    if (p?.testing !== undefined) current.testing = ps.testingInstructions;
    if (p?.prReview !== undefined) current.prReview = ps.prReviewInstructions;
    if (p?.repos) {
      const repos = this.ctx.repos(project);
      current.repos = Object.fromEntries(Object.keys(p.repos).map((id) => [id, repos.find((r) => r.id === id)?.instructions ?? '']));
    }
    return { proposal: p ?? null, current };
  }

  dismissProposal(project: string): void {
    if (!readProjectRecord(this.ctx.filesDir, project)?.proposal) return;
    this.save(project, { proposal: undefined });
    this.push(project);
  }
}
