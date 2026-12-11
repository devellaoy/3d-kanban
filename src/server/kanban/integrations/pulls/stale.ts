// Linked PRs the floor's PR lists no longer show: gh lists the newest PRs by creation, so an old PR that
// merges or closes drops out of every list and its link would stay OPEN. Each such link is asked for
// on its own, in the background, and not again within a back-off (a PR still open beyond the open
// list, or a failed question, comes back later).

import type { GhPull } from '../../../../shared/protocol.js';

const BACKOFF_MS = 30 * 60_000;
/** At most this many new questions per sync, so a project with many such links isn't a burst of gh calls; the rest wait for the next sync. */
const PER_CHECK = 10;

/** The link as it was when the question started (`state` and `updatedAt` let the answer be dropped if the link has moved on). */
export interface StaleLink { taskId: number; repoId: string; repo: string; number: number; url: string; state: string; updatedAt: number }

export function staleLookups(opts: {
  now: () => number;
  stopped: () => boolean;
  /** The single PR, as its provider has it now. */
  ask: (repo: string, number: number) => Promise<Pick<GhPull, 'state' | 'isDraft'>>;
  /** Writes the state the PR has now (the caller drops it when the link changed since the question started). */
  apply: (l: StaleLink, pull: Pick<GhPull, 'state' | 'isDraft'>) => void;
}) {
  /** Per project, when each of its lost links was last asked; only links still lost are kept, so the history never needs a cap that would reset the queue. */
  const history = new Map<string, Map<string, number>>();
  const running = new Set<Promise<void>>();
  const inflight = new Set<string>();
  return {
    check(project: string, links: StaleLink[]): void {
      let started = 0;
      const keyOf = (l: StaleLink) => `${l.taskId}/${l.repoId}/${l.number}`;
      const was = history.get(project);
      const askedAt = new Map<string, number>();
      for (const l of links) {
        const at = was?.get(keyOf(l));
        if (at !== undefined) askedAt.set(keyOf(l), at);
      }
      history.set(project, askedAt);
      // Never-asked links first, then the longest-unasked, so links whose questions keep failing can't take every slot.
      const eligible = links
        .filter((l) => { const at = askedAt.get(keyOf(l)); return !inflight.has(keyOf(l)) && (at === undefined || opts.now() - at >= BACKOFF_MS); })
        .sort((a, b) => (askedAt.get(keyOf(a)) ?? -1) - (askedAt.get(keyOf(b)) ?? -1));
      for (const l of eligible) {
        if (started >= PER_CHECK) break;
        const key = keyOf(l);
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
    clear(): void { history.clear(); },
  };
}
