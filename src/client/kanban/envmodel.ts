// The environment scripts in the browser, without the DOM (tests/kanban-ui-env.test.ts): what the status
// line under a project's "Environment and run instructions" says, when Regenerate can be pressed, the
// fields of the generator's suggestion and what applying them sends, the rows of the environments whose
// cleanup failed, and for a task's Environment tab whether it shows, an app's address with its variables
// filled in, what a run's state reads as and what its failed-cleanup notice says.

import type { EnvProposal, EnvRunState, EnvRunStatus, EnvScript, ProjectEnvStatus, TaskEnvView } from '../../shared/kanban/env.js';
import type { ProjectRepoInput } from '../../shared/kanban/protocol.js';
import type { ProjectRepo, ProjectSettings } from '../../shared/kanban/types.js';
import { closesSettingsToo } from './instructionsdraftmodel';

// --- The project's status line ----------------------------------------------------------------------

export type EnvTone = 'none' | 'busy' | 'ok' | 'warn' | 'bad';

export interface EnvStatusLine {
  tone: EnvTone;
  /** The state in a word or two. */
  label: string;
  /** What it means, after the label. */
  text: string;
  /** The generation task to open, when the line names one. */
  taskId?: number;
}

const count = (n: number) => `${n} ${n === 1 ? 'script' : 'scripts'}`;

/** The line under the field; `date` is the scripts' time as the page writes dates. */
export function envStatusLine(s: ProjectEnvStatus, date = ''): EnvStatusLine {
  const task = s.genTaskId ? { taskId: s.genTaskId } : {};
  switch (s.status) {
    case 'generating':
      return { tone: 'busy', label: 'Generating', text: 'An agent is writing and testing the scripts.', ...task };
    case 'ready':
      return { tone: 'ok', label: 'Ready', text: `${count(s.scripts.length)}${date ? `, made ${date}` : ''}.` };
    case 'stale':
      return { tone: 'warn', label: 'Out of date', text: s.scripts.length ? 'The text changed since the scripts were made. Tasks use the old scripts until they are made again.' : 'The text changed since the scripts were asked for.', ...task };
    case 'failed':
      return { tone: 'bad', label: 'Failed', text: 'The task ended without publishing scripts.', ...task };
    default:
      return { tone: 'none', label: 'No scripts', text: 'Save a text here and the office makes them.' };
  }
}

/** Why Regenerate can't be pressed now, or '' when it can. `saved` is the text the office has. */
export function regenerateBlock(s: ProjectEnvStatus | null, saved: string, admin: boolean): string {
  if (!admin) return 'Only admins can make the scripts';
  if (!s) return 'Reading how the scripts stand';
  if (s.status === 'generating') return `Task #${s.genTaskId ?? '?'} is making the scripts now`;
  if (!saved.trim()) return 'Write the environment and run instructions and save them first';
  return '';
}

// --- Environments whose cleanup failed ---------------------------------------------------------------

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

export interface LeftoverRow {
  taskId: number;
  /** "Task #12", or "Removed task #12" when its row is gone (then there is nothing to link to). */
  name: string;
  link: boolean;
  /** "Cleanup failed twice". */
  said: string;
  /** Release frees the environment without a cleanup: admins only. */
  release: boolean;
}

/** A row per kept environment under the status line, in the order the office lists them. Retry runs the task's own cleanup (kanban.env.cleanup), so it doesn't depend on the project's scripts. */
export function leftoverRows(s: Pick<ProjectEnvStatus, 'leftovers'> | null, admin: boolean): LeftoverRow[] {
  return (s?.leftovers ?? []).map((l) => ({ taskId: l.taskId, name: `${l.removed ? 'Removed task' : 'Task'} #${l.taskId}`, link: !l.removed, said: `Cleanup failed ${times(Math.max(1, l.failures))}`, release: admin }));
}

/** What the question before a release says: the same on the task's tab and in the settings. */
export const RELEASE_CONFIRM = {
  title: 'Release without cleanup?',
  body: 'The cleanup script is not run. The task’s apps are stopped, the environment’s folder with its logs is removed and its slot is freed for another task. Databases, containers or files the scripts made may be left behind: remove them by hand.',
  label: 'Release',
} as const;

/**
 * Whether closing a question of the environment (the release's, the cleanup's) by its ✕ or Esc also closes the window it was asked
 * over (the task's or the settings): in the 3D office, so the player is straight back in mouse-look; the kanban page has none.
 * Its Cancel and confirm buttons never do: they go back to that window.
 */
export const dismissClosesWindows = (inOffice: boolean): boolean => closesSettingsToo({ byButton: false, inOffice });

// --- The generator's suggestion ---------------------------------------------------------------------

export type ProposalKey = 'general' | 'testing' | 'prReview' | `repo:${string}`;

export interface ProposalField {
  key: ProposalKey;
  label: string;
  current: string;
  suggested: string;
}

const FIELD_NAMES = { general: 'General instructions', testing: 'Debugging and testing', prReview: 'Pull-request review' } as const;

/** The fields of a suggestion in the order of the settings page, each with the text it would replace. */
export function proposalFields(proposal: EnvProposal | null, current: EnvProposal, repos: readonly Pick<ProjectRepo, 'id' | 'name'>[]): ProposalField[] {
  if (!proposal) return [];
  const out: ProposalField[] = [];
  for (const key of ['general', 'testing', 'prReview'] as const) {
    const suggested = proposal[key];
    if (suggested !== undefined) out.push({ key, label: FIELD_NAMES[key], current: current[key] ?? '', suggested });
  }
  for (const [id, suggested] of Object.entries(proposal.repos ?? {})) {
    out.push({ key: `repo:${id}`, label: `Repository ${repos.find((r) => r.id === id)?.name ?? id}`, current: current.repos?.[id] ?? '', suggested });
  }
  return out;
}

const SETTING_OF = { general: 'generalInstructions', testing: 'testingInstructions', prReview: 'prReviewInstructions' } as const;

/**
 * What applying the picked fields saves: a patch of the project's settings and, when a repository's text
 * was picked, the project's whole repository list with those texts in it (repos.set takes the whole list).
 */
export function proposalApply(fields: readonly ProposalField[], picked: ReadonlySet<ProposalKey>, repos: readonly ProjectRepo[]): { settings?: Partial<ProjectSettings>; repos?: ProjectRepoInput[] } {
  const settings: Partial<ProjectSettings> = {};
  const texts = new Map<string, string>();
  for (const f of fields) {
    if (!picked.has(f.key)) continue;
    if (f.key.startsWith('repo:')) texts.set(f.key.slice(5), f.suggested);
    else settings[SETTING_OF[f.key as keyof typeof SETTING_OF]] = f.suggested;
  }
  const out: { settings?: Partial<ProjectSettings>; repos?: ProjectRepoInput[] } = {};
  if (Object.keys(settings).length) out.settings = settings;
  if (texts.size) {
    out.repos = repos.map((r) => {
      const { detectedRemote: _detected, instructions: _old, ...rest } = r;
      const text = texts.has(r.id) ? texts.get(r.id)! : (r.instructions ?? '');
      return { ...rest, ...(text.trim() ? { instructions: text } : {}) };
    });
  }
  return out;
}

// --- A task's Environment tab -----------------------------------------------------------------------

/** Whether a task shows the tab: its project has scripts, or the task has an environment of its own. */
export function envTabShown(view: Pick<TaskEnvView, 'scripts' | 'info' | 'slot'> | null | undefined): boolean {
  return !!view && (view.scripts.length > 0 || view.info.length > 0 || view.slot > 0);
}

/** An app's address with its `${NAME}` variables filled in; '' when one is unknown or it isn't a web address. */
export function envUrl(url: string | undefined, params: Readonly<Record<string, string>>): string {
  if (!url) return '';
  let missing = false;
  const out = url.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    if (params[name] === undefined) missing = true;
    return params[name] ?? '';
  });
  return !missing && /^https?:\/\/\S+$/i.test(out) ? out : '';
}

const RUN_NAMES: Record<EnvRunStatus, string> = { idle: 'Not run', running: 'Running', ready: 'Ready', ok: 'Done', failed: 'Failed', stopped: 'Stopped' };
const RUN_TONES: Record<EnvRunStatus, EnvTone> = { idle: 'none', running: 'busy', ready: 'ok', ok: 'ok', failed: 'bad', stopped: 'none' };

/** A run's state as its pill says it: a start script that is still coming up is "Starting", a failure names its exit code. */
export function runLabel(kind: EnvScript['kind'], run: EnvRunState): { text: string; tone: EnvTone } {
  if (run.status === 'failed') return { text: run.exitCode === undefined ? 'Failed' : `Failed (exit ${run.exitCode})`, tone: 'bad' };
  if (run.status === 'running' && kind === 'start') return { text: 'Starting', tone: 'busy' };
  return { text: RUN_NAMES[run.status], tone: RUN_TONES[run.status] };
}

/** Which of Run and Stop a script's row offers now. `cleaning`: the task's cleanup is running, and nothing else starts until it has ended. */
export function runActions(kind: EnvScript['kind'], run: EnvRunState, cleaning = false): { run: boolean; stop: boolean } {
  const live = run.status === 'running' || run.status === 'ready';
  return { run: !live && !(cleaning && kind !== 'cleanup'), stop: kind === 'start' && live };
}

/** The title of the notice over a tab whose cleanup failed: how often since one last succeeded, and how the last one ended. */
export function cleanupFailedTitle(cleanup: Pick<EnvRunState, 'exitCode'>, failures: number): string {
  return `The cleanup failed${failures > 1 ? ` ${times(failures)}` : ''}${cleanup.exitCode === undefined ? '' : ` (exit ${cleanup.exitCode})`}`;
}

/** What the setup's row says when the project's scripts are newer than the ones the task was set up with. */
export const SCRIPTS_NEWER_NOTE = 'The project’s scripts were made again since this task was set up. This environment keeps the scripts it was made with: run the cleanup, and the next setup uses the new ones.';

const KIND_NAMES: Record<EnvScript['kind'], string> = { setup: 'Setup', start: 'App', cleanup: 'Cleanup' };
export const kindName = (kind: EnvScript['kind']): string => KIND_NAMES[kind];

/** The last part or two of a folder's path: enough to tell the worktrees apart in a row. */
export function shortDir(dir: string | undefined): string {
  if (!dir) return '';
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

/** A secret as it shows until Show is pressed. */
export const maskOf = (value: string): string => '•'.repeat(Math.max(6, Math.min(value.length, 12)));
