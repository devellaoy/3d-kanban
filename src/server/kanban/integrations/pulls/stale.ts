// Linked PRs the floor's PR lists no longer show: gh lists the newest PRs by creation, so an old PR that
// merges or closes drops out of every list and its link would stay OPEN. Each such link is asked for
// on its own, in the background, and not again within a back-off (a PR still open beyond the open
// list, or a failed question, comes back later).

import type { GhPull } from '../../../../shared/protocol.js';

const BACKOFF_MS = 30 * 60_000;
const KEPT = 2000;
/** At most this many new questions per sync, so a project with many such links isn't a burst of gh calls; the rest wait for the next sync. */
const PER_CHECK = 10;

export interface StaleLink { taskId: number; repoId: string; repo: string; number: number }

export function staleLookups(opts: {
  now: () => number;
  stopped: () => boolean;
  /** The single PR, as its provider has it now. */
  ask: (repo: string, number: number) => Promise<Pick<GhPull, 'state' | 'isDraft'>>;
  /** Writes the state the PR has now. */
  apply: (l: StaleLink, pull: Pick<GhPull, 'state' | 'isDraft'>) => void;
}) {
  const askedAt = new Map<string, number>();
  const running = new Set<Promise<void>>();
  const inflight = new Set<string>();
  return {
    check(links: StaleLink[]): void {
      let started = 0;
      for (const l of links) {
        if (started >= PER_CHECK) break;
        const key = `${l.taskId}/${l.repoId}/${l.number}`;
        const at = askedAt.get(key);
        if (inflight.has(key) || (at !== undefined && opts.now() - at < BACKOFF_MS)) continue;
        if (askedAt.size >= KEPT) askedAt.clear();
        askedAt.set(key, opts.now());
        inflight.add(key);
        started++;
        const p = opts.ask(l.repo, l.number).then(
          (pull) => { if (!opts.stopped()) opts.apply(l, pull); },
          () => undefined,
        ).finally(() => { inflight.delete(key); running.delete(p); });
        running.add(p);
      }
    },
    /** Resolves when the questions asked so far are answered (tests). */
    settled: async (): Promise<void> => { while (running.size) await Promise.all([...running]); },
    clear(): void { askedAt.clear(); },
  };
}
