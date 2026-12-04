import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { officeDirsFor } from './config.js';
import { keptBranchTask, keptHolds, keptTaskOf } from './kept-worktrees.js';
import { WORKSPACE_FILES, Worktrees, describeWork, gitError } from './worktrees.js';
import { LEGACY_WORKTREES_DIR, officeOfWorktree, realish, worktreeDir, worktreeHomes } from './worktree-home.js';

const HELP = `agent-office prune — remove leftover worker worktrees and branches

Usage:
  agent-office prune [dir] [options]

Removes the worktrees beside the project (<project>.worktrees/, or ${LEGACY_WORKTREES_DIR}/
in it, where older ones are) and the office/* branches that
no worker of the office in [dir] (default: current directory) uses any more.
Anything with uncommitted changes, or with commits that no remote has, is kept
and listed, so nothing is lost by accident. A worker across several projects has
worktrees of them in its own floor's workspace: they're kept while the office
there still lists it, and pruning each project clears them out after.

Options:
  -n, --dry-run   Show what would be removed and change nothing
  -f, --force     Remove leftovers even when they hold work
      --home <dir>  An existing folder: the office's home when it was started with --home (default: $AGENT_OFFICE_HOME, else ~/agent-office; an
                  office started in [dir] itself is found too). Worktrees a kanban task keeps for its environment are listed there.
  -h, --help      Show this help
`;

interface SavedWorker {
  name?: string;
  worktree?: { path: string; branch: string; base?: string; made?: string };
  /** A worker across repositories: its worktrees of other floors' projects (see WorkerInfo.repos). */
  repos?: { path?: string; branch?: string }[];
}

/** The workers an office keeps in a project's .agent-office/workers.json; none when it has no office there. */
function savedWorkers(dir: string): SavedWorker[] {
  try {
    const saved = JSON.parse(readFileSync(path.join(dir, '.agent-office', 'workers.json'), 'utf8'));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

/**
 * What's left in a workspace folder (a worker across repositories): 'empty' when it's only the brief
 * the office wrote there, or the names of folders in it that are still git worktrees.
 */
function workspaceLeft(abs: string): 'empty' | string[] | undefined {
  let names: string[];
  try {
    names = readdirSync(abs);
  } catch {
    return undefined;
  }
  const trees = names.filter((n) => existsSync(path.join(abs, n, '.git')));
  if (trees.length) return trees;
  return names.every((n) => WORKSPACE_FILES.has(n) && statSync(path.join(abs, n)).isFile()) ? 'empty' : undefined;
}

/** `agent-office prune`: exits 0 when done, 1 when the dir is not a git repo, 2 for a usage error. */
export async function prune(argv: string[]): Promise<number> {
  let dir = process.cwd();
  let dryRun = false;
  let force = false;
  let home: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      process.stdout.write(HELP);
      return 0;
    } else if (a === '-n' || a === '--dry-run') dryRun = true;
    else if (a === '-f' || a === '--force') force = true;
    else if (a === '--home') {
      // Its value is never an option (`--home --dry-run` would take the dry run for a folder and remove for real), and the folder is there: a typo must not unprotect kept worktrees.
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        console.error('agent-office prune: --home needs a directory');
        return 2;
      }
      let isDir = false;
      try {
        isDir = statSync(value).isDirectory();
      } catch {
        // not there
      }
      if (!isDir) {
        console.error(`agent-office prune: --home is not a directory: ${value}`);
        return 2;
      }
      home = value;
    }
    else if (a.startsWith('-')) {
      console.error(`agent-office prune: unknown option ${a}\n`);
      process.stderr.write(HELP);
      return 2;
    } else dir = path.resolve(a);
  }
  if (!existsSync(dir)) {
    console.error(`agent-office prune: directory not found: ${dir}`);
    return 2;
  }
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: dir, stdio: 'ignore' });
  } catch {
    console.error(`agent-office prune: not a git repository: ${dir}`);
    return 1;
  }

  // Workers the office still has, awake or asleep, keep theirs: send them home from the office instead.
  const ownerOfBranch = new Map<string, string>();
  const ownerOfPath = new Map<string, string>();
  for (const w of savedWorkers(dir)) {
    if (!w.worktree) continue;
    ownerOfBranch.set(w.worktree.branch, w.name ?? 'a worker');
    if (w.worktree.made) ownerOfBranch.set(w.worktree.made, w.name ?? 'a worker');
    ownerOfPath.set(path.normalize(w.worktree.path), w.name ?? 'a worker');
    // Across repositories: the workspace folder its worktrees are in is its too.
    if (w.repos?.length) ownerOfPath.set(path.normalize(path.dirname(w.worktree.path)), w.name ?? 'a worker');
  }

  // A pull-request review's task keeps its worktrees for its Environment tab: the task, not a worker, holds them.
  const holds = keptHolds(officeDirsFor(dir, home));
  const heldWhy = (taskId: number) => `kept for task #${taskId}'s environment: finish or archive the task to remove it`;
  const trees = new Worktrees(dir);
  const { worktrees, branches, strays, elsewhere } = await trees.list();
  /** Workspaces a worktree was just taken out of: gone too once nothing but the brief is left. */
  const emptied = new Set<string>();
  let removed = 0;
  let kept = 0;
  const line = (status: string, what: string, why: string) => console.log(`  ${status.padEnd(12)} ${what.padEnd(32)} ${why}`);
  const keep = (what: string, why: string) => {
    kept++;
    line('kept', what, why);
  };
  const drop = async (what: string, why: string, act: () => Promise<string | undefined>) => {
    const err = dryRun ? undefined : await act();
    if (err) {
      kept++;
      line('failed', what, err);
    } else {
      removed++;
      line(dryRun ? 'would remove' : 'removed', what, why);
    }
  };

  const homes = worktreeHomes(dir).map((h) => path.relative(realish(dir), h));
  console.log(`\n  agent-office prune — ${dir}${dryRun ? ' (dry run)' : ''}\n`);
  const withWorktree = new Set<string>();
  for (const wt of worktrees) {
    if (wt.branch) withWorktree.add(wt.branch);
    // Detached, or on a branch of its own, in an office branch's folder: that branch isn't without a worktree.
    if (wt.office) withWorktree.add(wt.office);
    const ref = { path: wt.path, branch: wt.branch ?? wt.head };
    const label = wt.branch ?? `${wt.path} (detached)`;
    const holder = keptTaskOf(holds, worktreeDir(dir, wt.path));
    if (holder !== undefined) {
      keep(label, heldWhy(holder));
      continue;
    }
    const owner = (wt.branch && ownerOfBranch.get(wt.branch)) || ownerOfPath.get(path.normalize(wt.path));
    if (owner) {
      keep(label, `${owner}'s — send ${owner} home from the office to clean it up`);
      continue;
    }
    const work = describeWork(await trees.inspect(ref));
    if (work && !force) {
      keep(label, `${work} — --force removes it anyway`);
      continue;
    }
    await drop(label, work ? `${work} (forced)` : 'clean, nothing unpushed', () => trees.remove(ref, wt.branch ? 'all' : 'worktree'));
    // A worktree straight in a worktrees folder has no workspace around it.
    if (!homes.includes(path.dirname(path.normalize(wt.path)))) emptied.add(path.dirname(wt.path));
  }
  // This project's worktrees in another floor's workspace, made for a worker there across repositories.
  for (const [branch, abs] of elsewhere) {
    withWorktree.add(branch);
    const office = officeOfWorktree(abs);
    if (!office) {
      keep(branch, `checked out at ${abs}`);
      continue;
    }
    const holder = keptTaskOf(keptHolds(officeDirsFor(office, home)), abs);
    if (holder !== undefined) {
      keep(branch, `${heldWhy(holder)}, in ${abs}`);
      continue;
    }
    const owner = savedWorkers(office).find((w) => w.worktree?.branch === branch || w.repos?.some((r) => r.branch === branch));
    if (owner) {
      const name = owner.name ?? 'a worker';
      keep(branch, `${name}'s, in ${abs} — send ${name} home from the office there to clean it up`);
      continue;
    }
    const ref = { path: path.relative(realish(dir), abs), branch };
    const work = describeWork(await trees.inspect(ref));
    if (work && !force) {
      keep(branch, `${work}, in ${abs} — --force removes it anyway`);
      continue;
    }
    await drop(branch, `${work ? `${work} (forced)` : 'clean, nothing unpushed'}, in ${abs}`, () => trees.remove(ref, 'all'));
  }
  for (const branch of branches) {
    if (withWorktree.has(branch)) continue;
    const heldBranch = keptBranchTask(holds, dir, branch);
    if (heldBranch !== undefined) {
      keep(branch, heldWhy(heldBranch));
      continue;
    }
    const owner = ownerOfBranch.get(branch);
    if (owner) {
      keep(branch, `${owner}'s — its worktree is gone, but the office still lists the worker`);
      continue;
    }
    const work = describeWork(await trees.inspect({ branch }));
    if (work && !force) {
      keep(branch, `${work} — --force removes it anyway`);
      continue;
    }
    await drop(branch, work ? `${work} (forced); its worktree was already gone` : 'branch only, its worktree was already gone', () => trees.remove({ branch }, 'all'));
  }
  for (const rel of [...strays, ...[...emptied].filter((e) => !strays.includes(e) && workspaceLeft(worktreeDir(dir, e)) === 'empty')]) {
    const holder = keptTaskOf(holds, worktreeDir(dir, rel));
    if (holder !== undefined) {
      keep(rel, heldWhy(holder));
      continue;
    }
    const owner = ownerOfPath.get(path.normalize(rel));
    if (owner) {
      keep(rel, `${owner}'s folder`);
      continue;
    }
    const left = workspaceLeft(worktreeDir(dir, rel));
    if (Array.isArray(left)) {
      // Worktrees of other projects: pruning those projects takes them out, with their own checks.
      keep(rel, `a workspace with worktrees of other projects in it (${left.join(', ')}) — run agent-office prune in those projects`);
      continue;
    }
    if (left === 'empty') {
      await drop(rel, 'an empty workspace', async () => {
        try {
          await rm(worktreeDir(dir, rel), { recursive: true, force: true });
          return undefined;
        } catch (err) {
          return gitError(err);
        }
      });
      continue;
    }
    if (!force) {
      keep(rel, 'a folder git does not list as a worktree — --force deletes it');
      continue;
    }
    await drop(rel, 'a folder git did not list as a worktree (forced)', async () => {
      try {
        await rm(worktreeDir(dir, rel), { recursive: true, force: true });
        return undefined;
      } catch (err) {
        return gitError(err);
      }
    });
  }
  if (!worktrees.length && !branches.length && !strays.length && !elsewhere.size) console.log(`  nothing under ${homes.join('/ or ')}/ and no office/* branches — all clean`);
  console.log(`\n  ${removed} ${dryRun ? 'to remove' : 'removed'}, ${kept} kept.\n`);
  return 0;
}
