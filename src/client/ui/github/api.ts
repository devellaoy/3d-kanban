import type { ServerMsg } from '../../../shared/protocol';
import { store } from '../../state';
// Which of the project's repositories a PR or issue is in (github/ghrepo.ts).
import { ghUrl, ghWaiter, namedRepo } from './ghrepo';

// Talking to the office about GitHub: the reads (over HTTP, for the floor you're on), and the
// answers to what the dialogs asked for over the socket (merged, reviewed, commented, replied, resolved, closed, labeled).

/** The board windows ask about the floor you're on. */
function onFloor(url: string): string {
  return store.floor ? `${url}${url.includes('?') ? '&' : '?'}floor=${encodeURIComponent(store.floor)}` : url;
}

/** The address of an /api/gh/ path for the floor you're on and (when named) one of its repositories: for an <img>, which fetches by itself. */
export function ghSrc(path: string, repo?: string): string {
  return onFloor(ghUrl(path, repo));
}

export async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(onFloor(url), { credentials: 'same-origin' });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

/** A PR's diff, and the commit it is the diff of when the office could tell (github-review.ts diffAtHead). */
export async function getDiff(url: string): Promise<{ text: string; head: string }> {
  const r = await fetch(onFloor(url), { credentials: 'same-origin' });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
  return { text: await r.text(), head: r.headers.get('x-gh-head') ?? '' };
}

export async function getText(url: string): Promise<string> {
  const r = await fetch(onFloor(url), { credentials: 'same-origin' });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
  return r.text();
}

// Keyed by ghKey (kind, number and repository), not the number alone.
export const mergeWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.merged' }>) => void>();
/** Reviews on their way, each by its own request's id (review.ts): one PR can have two, when a dialog is closed and opened again. */
export const reviewWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.reviewed' }>) => void>();
export const commentWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.commented' }>) => void>();
/** Open close dialogs, by "issue:N" or "pull:N". */
export const closeWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.closed' }>) => void>();
/** Open label pickers, by "issue:N" or "pull:N". */
export const labelWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.labeled' }>) => void>();
/** Open reply boxes, by the id of the thread's first comment (no two threads share one, whichever repository). */
export const replyWaiters = new Map<number, (msg: Extract<ServerMsg, { t: 'gh.replied' }>) => void>();
/** Threads being resolved or reopened, by the thread's id (GhThread.id). */
export const resolveWaiters = new Map<string, (msg: Extract<ServerMsg, { t: 'gh.resolved' }>) => void>();

/** Main feeds server messages through here so an open merge, review, close or label dialog or comment box hears back. */
export function routePullMessage(msg: ServerMsg) {
  // By repository too, when the reply names one (see ghWaiter).
  if (msg.t === 'gh.merged') ghWaiter(mergeWaiters, 'pull', msg.number, namedRepo(msg))?.(msg);
  if (msg.t === 'gh.reviewed') reviewWaiters.get(msg.id ?? '')?.(msg);
  if (msg.t === 'gh.commented') ghWaiter(commentWaiters, msg.kind, msg.number, namedRepo(msg))?.(msg);
  if (msg.t === 'gh.closed') ghWaiter(closeWaiters, msg.kind, msg.number, namedRepo(msg))?.(msg);
  if (msg.t === 'gh.labeled') ghWaiter(labelWaiters, msg.kind, msg.number, namedRepo(msg))?.(msg);
  // These two echo what was asked about (the comment answered, the thread), which says whose answer it is.
  if (msg.t === 'gh.replied') replyWaiters.get(msg.to)?.(msg);
  if (msg.t === 'gh.resolved') resolveWaiters.get(msg.thread)?.(msg);
}
