// The environment scripts on disk, all of it (nothing else in the env plugin touches these files):
//
//   <filesDir>/env/projects/<project>/   the published scripts: env.json, scripts/<file> (0555), state.json
//   <filesDir>/env/tasks/task-<id>/      a task's environment: state.json, env.json + scripts/ (a snapshot of the
//                                        project's at setup time, so cleanup runs the same version), logs/<script>.log,
//                                        info.json (0600: the credentials and addresses the task's environment made)
//   <filesDir>/env/kept/<id>.json        the worktrees a pull-request review's task keeps after its review (KeptWorkspace); beside the
//                                        task's folder, not in it, so it is no environment and outlives the task's row
//

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ENV_LIMITS, ENV_SCRIPT_ID_RE, parseEnvManifest, type EnvInfoItem, type EnvManifest, type EnvRunState, type EnvProposal } from '../../../../shared/kanban/env.js';
import type { WorkerInfo } from '../../../../shared/protocol.js';
import { writeAtomic } from '../../settings.js';

/** The smallest and largest slot (OFFICE_ENV_SLOT). */
export const SLOT_MIN = 1;
export const SLOT_MAX = 99;

/** A set of scripts: the manifest and the folder the files it names are in. */
export interface ScriptSet {
  manifest: EnvManifest;
  dir: string;
}

/** What a run left in a task's state.json: its state, the process it started and the script set it ran from. */
export interface StoredRun extends EnvRunState {
  pid?: number;
  /** contentHash of the script set it ran from. */
  hash?: string;
  /** The folders it works (worked) in: its workspace and each repository's (a workspace of several repositories has one folder whichever worktrees are in it). */
  dirs?: string[];
  /** A cleanup ended ok after this setup: the setup's state reads idle, the run stays as the publish gate's evidence. */
  cleaned?: boolean;
  /** A start script that got ready (its status turns `stopped` once it is stopped): what the publish gate asks of it. */
  reachedReady?: boolean;
  /** A start script that ended by itself after it was ready (nobody stopped it): the app is not there to be used, whatever its exit code. */
  selfEnded?: boolean;
}

/** A task's environment state (state.json). */
export interface TaskEnvState {
  slot: number;
  /** OFFICE_TASK_KEY as it was when the environment was made: what was named by it (a database) is found by it until the environment is removed, whatever the task's ticket is by then. */
  key?: string;
  /** The workspaces setup has succeeded in. */
  prepared: string[];
  /**
   * The content hash of the snapshot each prepared workspace was set up with: "prepared" means prepared with the
   * CURRENT snapshot. A workspace without an entry (a state file of an older office) counts as prepared.
   */
  preparedHash?: Record<string, string>;
  /**
   * The folders each prepared workspace was set up in (its own and its repositories') and what they were then (dirsId): a worktree
   * made again at the same path is another folder, and what the setup put there is gone. No entry (an older office's file) counts as the same.
   */
  preparedDirs?: Record<string, { dirs: string[]; id: string }>;
  /**
   * The hash of the snapshot a setup has started with while no cleanup has succeeded since: what that setup made may exist
   * (a half-made database too), so the snapshot is FROZEN, the cleanup that undoes it has to be of this very version.
   */
  dirty?: string;
  /** The project the task belongs to (the task's row may be gone when its cleanup is retried). */
  project?: string;
  /** The account of the task's owner: the scripts run with its sign-ins, the cleanup of a task whose row is gone too. */
  owner?: string;
  /** The workspace the apps run (ran) from. */
  workspace?: string;
  /** The workspace (folders and checkouts) of the last run: what a button without a task workspace runs in. */
  lastWorkspace?: { dir: string; repos: { id: string; dir: string; mainDir: string }[] };
  /** The variables of the last run (the cleanup of a task that is gone needs them). */
  params?: Record<string, string>;
  /** Cleanups that failed since the last one that succeeded (the environment is kept until a cleanup succeeds or a user releases it). */
  cleanupFailures?: number;
  /** By script id. */
  runs: Record<string, StoredRun>;
}

/**
 * The worktrees a pull-request review's task keeps on disk after the review, so its Environment tab can run the project's scripts
 * (the task has no workspace of its own, see kept.ts). The refs are as WorkerInfo kept them, relative to `dir`, the project's folder.
 */
export interface KeptWorkspace {
  /** Whose it was: the UI tester's (its `pr-<n>` folders hold what the environment ran) or the main reviewer's (cut from the pull requests' heads). */
  kind: 'tester' | 'reviewer' | 'leftover';
  project: string;
  /** The project's folder, which the worktree paths are relative to. */
  dir: string;
  worktree: NonNullable<WorkerInfo['worktree']>;
  repos?: WorkerInfo['repos'];
  /** Further workspaces of the task that could not be removed because its environment was dirty in them and the cleanup failed (kept.ts `retire`, `dropKept`): they go with the record. A `leftover` record is only such a workspace, as its main one. */
  extra?: { worktree: NonNullable<WorkerInfo['worktree']>; repos?: WorkerInfo['repos'] }[];
}

/** A project's state.json. */
export interface ProjectEnvRecord {
  /** Hash of the instructions text the scripts were made from. */
  sourceHash: string;
  genTaskId?: number;
  /** Hash of the instructions text the latest generation task was made for. */
  genHash?: string;
  /** Hash of the instructions text the latest generation task was CREATED for: what its publish records as the scripts' source (genHash is cleared when the text is emptied). */
  genSource?: string;
  /** A generation task that may no longer publish: the text was emptied while it was open. */
  revokedGen?: number;
  /** The generation task whose publish made the scripts. */
  publishedGen?: number;
  /** No longer written (it was computed before the record was saved and could go stale); old files may still have it. */
  status?: 'none' | 'generating' | 'ready' | 'stale' | 'failed';
  updatedAt: number;
  proposal?: EnvProposal;
}

const sha = (...parts: (string | Buffer)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};
/** The hash of a piece of text (the instructions a project's scripts come from). */
export const textHash = (text: string): string => sha(text);

// --- Paths ----------------------------------------------------------------------------------------

export const envRoot = (filesDir: string) => path.join(filesDir, 'env');
export const projectDir = (filesDir: string, project: string) => {
  if (!/^[a-z0-9-]{1,40}$/.test(project)) throw new Error(`Not a project id for the environment: ${project}`);
  // The projects and the tasks have a folder of their own each, so no project id (`tasks` is a valid one) meets the tasks' folder.
  return path.join(envRoot(filesDir), 'projects', project);
};
export const taskEnvDir = (filesDir: string, taskId: number) => path.join(envRoot(filesDir), 'tasks', `task-${Math.trunc(taskId)}`);
/** A script's log file; only a valid script id makes a name (defence in depth: an id comes from a manifest or a request). */
export const taskLogFile = (filesDir: string, taskId: number, script: string) => {
  if (!ENV_SCRIPT_ID_RE.test(script)) throw new Error(`Not a script id: ${script}`);
  return path.join(taskEnvDir(filesDir, taskId), 'logs', `${script}.log`);
};
export const taskInfoFile = (filesDir: string, taskId: number) => path.join(taskEnvDir(filesDir, taskId), 'info.json');

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}
const writeJson = (file: string, v: unknown, mode = 0o600) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(v, null, 2)}\n`, mode);
};

// --- Script sets ----------------------------------------------------------------------------------

/** Reads a script set whose manifest (`env.json`) is at `manifestFile` and whose files are in `scriptsDir`. The set, or why not. */
export function readScriptSet(manifestFile: string, scriptsDir: string): ScriptSet | string {
  const raw = readJson<unknown>(manifestFile);
  if (raw === undefined) return `There is no readable manifest at ${manifestFile}`;
  const manifest = parseEnvManifest(raw);
  if (typeof manifest === 'string') return manifest;
  for (const s of manifest.scripts) {
    const file = path.join(scriptsDir, s.file);
    let st;
    try {
      st = statSync(file);
    } catch {
      return `The script ${s.id} names ${s.file}, which isn't in the scripts folder`;
    }
    if (!st.isFile()) return `${s.file} isn't a file`;
    if (st.size > ENV_LIMITS.fileBytes) return `${s.file} is bigger than ${ENV_LIMITS.fileBytes / 1000} kB`;
  }
  return { manifest, dir: scriptsDir };
}

/** A draft folder: env.json and the scripts side by side (what the generator writes). */
export const readDraftSet = (dir: string): ScriptSet | string => readScriptSet(path.join(dir, 'env.json'), dir);

/** The content hash of a script set: its manifest and every file it names, so "tested with the same content" is a comparison. */
export function contentHash(set: ScriptSet): string {
  const parts: (string | Buffer)[] = [JSON.stringify(set.manifest)];
  for (const s of set.manifest.scripts) parts.push(s.file, readFileSync(path.join(set.dir, s.file)));
  return sha(...parts);
}

/** The project's published script set, if any. */
export function projectScripts(filesDir: string, project: string): ScriptSet | undefined {
  const dir = projectDir(filesDir, project);
  const set = readScriptSet(path.join(dir, 'env.json'), path.join(dir, 'scripts'));
  return typeof set === 'string' ? undefined : set;
}

function copySet(set: ScriptSet, toManifest: string, toScripts: string) {
  mkdirSync(toScripts, { recursive: true });
  for (const s of set.manifest.scripts) {
    const dest = path.join(toScripts, s.file);
    rmSync(dest, { force: true });
    copyFileSync(path.join(set.dir, s.file), dest);
    // Read-only and executable; on Windows the mode would only set the read-only attribute, which can block a later replace or removal.
    if (process.platform !== 'win32') chmodSync(dest, 0o555);
  }
  writeJson(toManifest, set.manifest, 0o644);
}

/**
 * Publishes the draft in `srcDir` as the project's scripts (replacing the old ones whole). The published
 * set's hash, or why it was refused. The draft is copied first, and `accept` is asked about the COPY (its content hash; a string is
 * why not): what is put in place is exactly what was asked about, whatever happens to the draft's files meanwhile.
 */
export function publishScripts(filesDir: string, project: string, manifest: EnvManifest, srcDir: string, accept?: (hash: string) => string | undefined): string | { hash: string } {
  const set: ScriptSet = { manifest, dir: srcDir };
  for (const s of manifest.scripts) {
    try {
      if (statSync(path.join(srcDir, s.file)).size > ENV_LIMITS.fileBytes) return `${s.file} is too big`;
    } catch {
      return `${s.file} isn't in ${srcDir}`;
    }
  }
  const dir = projectDir(filesDir, project);
  const tmp = `${dir}.new-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  try {
    copySet(set, path.join(tmp, 'env.json'), path.join(tmp, 'scripts'));
    // The project's state.json (what it was made from) stays with the folder.
    if (existsSync(path.join(dir, 'state.json'))) copyFileSync(path.join(dir, 'state.json'), path.join(tmp, 'state.json'));
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    return (e as Error).message;
  }
  const hash = contentHash({ manifest, dir: path.join(tmp, 'scripts') });
  const why = accept?.(hash);
  if (why) {
    rmSync(tmp, { recursive: true, force: true });
    return why;
  }
  const old = `${dir}.old-${process.pid}`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(dir)) renameSync(dir, old);
  renameSync(tmp, dir);
  rmSync(old, { recursive: true, force: true });
  return { hash };
}

/** Takes the project's scripts away (env.json and scripts/); its state.json stays. */
export function removeProjectScripts(filesDir: string, project: string) {
  const dir = projectDir(filesDir, project);
  rmSync(path.join(dir, 'env.json'), { force: true });
  rmSync(path.join(dir, 'scripts'), { recursive: true, force: true });
}

export const readProjectRecord = (filesDir: string, project: string) => readJson<ProjectEnvRecord>(path.join(projectDir(filesDir, project), 'state.json'));
export const writeProjectRecord = (filesDir: string, project: string, rec: ProjectEnvRecord) => writeJson(path.join(projectDir(filesDir, project), 'state.json'), rec);

// --- A task's environment -------------------------------------------------------------------------

/** The task ids that have an environment folder. */
export function listTaskEnvIds(filesDir: string): number[] {
  try {
    return readdirSync(path.join(envRoot(filesDir), 'tasks'))
      .map((n) => /^task-(\d+)$/.exec(n)?.[1])
      .filter((n): n is string => !!n)
      .map(Number);
  } catch {
    return [];
  }
}

export const hasTaskEnv = (filesDir: string, taskId: number) => existsSync(taskEnvDir(filesDir, taskId));

export const readTaskState = (filesDir: string, taskId: number): TaskEnvState | undefined => {
  const s = readJson<TaskEnvState>(path.join(taskEnvDir(filesDir, taskId), 'state.json'));
  return s && Number.isInteger(s.slot) ? { ...s, prepared: s.prepared ?? [], runs: s.runs ?? {} } : undefined;
};

/** Changes a task's state with `fn` (which edits it in place) and saves it. Does nothing, and returns undefined, when the task has no environment. */
export function updateTaskState(filesDir: string, taskId: number, fn: (s: TaskEnvState) => void): TaskEnvState | undefined {
  const s = readTaskState(filesDir, taskId);
  if (!s) return undefined;
  fn(s);
  writeJson(path.join(taskEnvDir(filesDir, taskId), 'state.json'), s);
  return s;
}

/**
 * The task's slot (OFFICE_ENV_SLOT): the one it has, or the smallest free integer 1..99 among the existing task
 * environments, which it then keeps until removeTaskEnv. Makes the task's folder. Undefined when all are taken.
 */
export function allocateSlot(filesDir: string, taskId: number): number | undefined {
  const have = readTaskState(filesDir, taskId);
  if (have) return have.slot;
  const used = new Set(listTaskEnvIds(filesDir).map((id) => readTaskState(filesDir, id)?.slot));
  let slot = SLOT_MIN;
  while (used.has(slot)) slot++;
  if (slot > SLOT_MAX) return undefined;
  const dir = taskEnvDir(filesDir, taskId);
  // The folder is the owner's alone and info.json is there from the start with its mode: a script that writes the logins straight
  // into it (`> "$OFFICE_ENV_INFO_FILE"`) fills a file that is already private, whatever its umask.
  mkdirSync(path.join(dir, 'logs'), { recursive: true });
  chmodSync(dir, 0o700);
  writeJson(taskInfoFile(filesDir, taskId), { items: [] }, 0o600);
  writeJson(path.join(dir, 'state.json'), { slot, prepared: [], runs: {} } satisfies TaskEnvState);
  return slot;
}

/** The task's script snapshot, if it has one. */
export function taskScripts(filesDir: string, taskId: number): ScriptSet | undefined {
  const dir = taskEnvDir(filesDir, taskId);
  const set = readScriptSet(path.join(dir, 'env.json'), path.join(dir, 'scripts'));
  return typeof set === 'string' ? undefined : set;
}

/** Makes `src` the task's snapshot (replacing any), its environment folder must exist. The snapshot's set. */
export function writeSnapshot(filesDir: string, taskId: number, src: ScriptSet): ScriptSet {
  const dir = taskEnvDir(filesDir, taskId);
  rmSync(path.join(dir, 'scripts'), { recursive: true, force: true });
  copySet(src, path.join(dir, 'env.json'), path.join(dir, 'scripts'));
  return { manifest: src.manifest, dir: path.join(dir, 'scripts') };
}

/** The content hash of the task's snapshot, if it has one. */
export function snapshotHash(filesDir: string, taskId: number): string | undefined {
  const set = taskScripts(filesDir, taskId);
  return set ? contentHash(set) : undefined;
}

/** What the folders `dirs` are now: their inode and creation time each, so a folder removed and made again at the same path reads as another. */
export function dirsId(dirs: string[]): string {
  return sha(
    ...dirs.map((d) => {
      try {
        const st = statSync(d);
        return `${d}:${st.ino}:${st.birthtimeMs}`;
      } catch {
        return `${d}:gone`;
      }
    }),
  );
}

/** Whether setup has succeeded in `dir` with the task's CURRENT snapshot, and the folders it was set up in are still the same ones (and, with `dirs`, the ones asked about). */
export function isPrepared(filesDir: string, taskId: number, dir: string, dirs?: string[]): boolean {
  const st = readTaskState(filesDir, taskId);
  if (!st?.prepared.includes(dir)) return false;
  const was = st.preparedDirs?.[dir];
  if (was && dirsId(was.dirs) !== was.id) return false;
  // `dirs`: the folders the run would work in now. Another worktree of a repository under the same workspace folder is not what was set up.
  if (was && dirs && (dirs.length !== was.dirs.length || dirs.some((d) => !was.dirs.includes(d)))) return false;
  const h = st.preparedHash?.[dir];
  return !h || h === snapshotHash(filesDir, taskId);
}

/** The project a task's environment belongs to (the task's row may be gone). */
export const stateProject = (st: TaskEnvState | undefined): string | undefined => st?.project ?? st?.params?.OFFICE_PROJECT_ID;

/** The project's task environments whose cleanup failed and which are still kept, for the settings to list (retry / release). */
export function cleanupLeftovers(filesDir: string, project: string, taskExists: (id: number) => boolean): { taskId: number; failures: number; removed: boolean }[] {
  const out: { taskId: number; failures: number; removed: boolean }[] = [];
  for (const id of listTaskEnvIds(filesDir)) {
    const st = readTaskState(filesDir, id);
    if (st?.cleanupFailures && stateProject(st) === project) out.push({ taskId: id, failures: st.cleanupFailures, removed: !taskExists(id) });
  }
  return out.sort((a, b) => a.taskId - b.taskId);
}

/** Removes a task's environment folder whole (state, snapshot, logs, info). */
export const removeTaskEnv = (filesDir: string, taskId: number) => rmSync(taskEnvDir(filesDir, taskId), { recursive: true, force: true });

// --- A review task's kept worktrees -----------------------------------------------------------------

const keptFile = (filesDir: string, taskId: number) => path.join(envRoot(filesDir), 'kept', `${Math.trunc(taskId)}.json`);

export const readKept = (filesDir: string, taskId: number): KeptWorkspace | undefined => {
  const k = readJson<KeptWorkspace>(keptFile(filesDir, taskId));
  return k && (k.kind === 'tester' || k.kind === 'reviewer' || k.kind === 'leftover') && k.worktree?.path && k.dir ? k : undefined;
};
export const writeKept = (filesDir: string, taskId: number, k: KeptWorkspace) => writeJson(keptFile(filesDir, taskId), k);
export const removeKept = (filesDir: string, taskId: number) => rmSync(keptFile(filesDir, taskId), { force: true });

/** The task ids that have a kept workspace on record. */
export function listKeptIds(filesDir: string): number[] {
  try {
    return readdirSync(path.join(envRoot(filesDir), 'kept')).map((n) => /^(\d+)\.json$/.exec(n)?.[1]).filter((n): n is string => !!n).map(Number);
  } catch {
    return [];
  }
}

// --- Logs -----------------------------------------------------------------------------------------

// A log's byte offsets go on for the whole run: when its oldest part is dropped (trimLog), how much went is kept beside it in
// `<log>.base`, so a reader's offset keeps meaning the same byte and what is left is still found.
const logBase = (file: string): number => {
  try {
    return Number(readFileSync(`${file}.base`, 'utf8')) || 0;
  } catch {
    return 0;
  }
};

/** Empties a script's log for a new run. */
export function resetLog(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '');
  rmSync(`${file}.base`, { force: true });
}

/** Keeps the newest `keep` bytes of a log file and counts what went. The file's size after it. */
export function trimLog(file: string, keep: number): number {
  const all = readFileSync(file);
  const rest = all.subarray(-keep);
  const base = logBase(file) + all.length - rest.length;
  writeFileSync(file, rest);
  writeFileSync(`${file}.base`, String(base));
  return rest.length;
}

/**
 * Up to `max` bytes of a script's log from byte `from` of the run's output; `next` is where to go on, `size` how much the run has
 * printed. An offset in a part that was dropped reads on from the oldest byte that is left.
 */
export function readLog(filesDir: string, taskId: number, script: string, from: number, max = 65_536): { text: string; next: number; size: number } {
  if (!ENV_SCRIPT_ID_RE.test(script)) return { text: '', next: 0, size: 0 };
  const file = taskLogFile(filesDir, taskId, script);
  let fd: number | undefined;
  try {
    const base = logBase(file);
    const size = base + statSync(file).size;
    const start = Math.min(Math.max(base, from), size);
    const len = Math.min(max, size - start);
    const buf = Buffer.alloc(len);
    fd = openSync(file, 'r');
    const got = len ? readSync(fd, buf, 0, len, start - base) : 0;
    return { text: buf.subarray(0, got).toString('utf8'), next: start + got, size };
  } catch {
    return { text: '', next: 0, size: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// --- Info (credentials and addresses of a task's environment) --------------------------------------

/** The info items of a task, in the order they were first set. */
export function getInfo(filesDir: string, taskId: number): EnvInfoItem[] {
  const raw = readJson<{ items?: EnvInfoItem[] }>(taskInfoFile(filesDir, taskId));
  return Array.isArray(raw?.items) ? raw.items.filter((i) => typeof i?.label === 'string' && typeof i.value === 'string') : [];
}

/** Sets an item (keyed by label; the same label replaces it). The items, or why it was refused. Needs the task's environment folder. */
export function setInfo(filesDir: string, taskId: number, item: EnvInfoItem): EnvInfoItem[] | string {
  const label = item.label.trim();
  if (!label || label.length > ENV_LIMITS.infoLabel) return `A label is 1 to ${ENV_LIMITS.infoLabel} characters`;
  if (item.value.length > ENV_LIMITS.infoValue) return `A value is at most ${ENV_LIMITS.infoValue} characters`;
  if (!hasTaskEnv(filesDir, taskId)) return `Task #${taskId} has no environment`;
  const items = getInfo(filesDir, taskId);
  const next: EnvInfoItem = { label, value: item.value, ...(item.secret ? { secret: true } : {}) };
  const at = items.findIndex((i) => i.label === label);
  if (at >= 0) items[at] = next;
  else if (items.length >= ENV_LIMITS.infoItems) return `At most ${ENV_LIMITS.infoItems} items`;
  else items.push(next);
  writeJson(taskInfoFile(filesDir, taskId), { items }, 0o600);
  return items;
}
