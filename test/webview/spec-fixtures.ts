// Shared fixtures for the Playwright specs (*.spec.ts) only: the fake VS Code, readers of what the webview posted, and messages.
import type { Page } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import type { Commit, Ref } from '../../src/core/git';
import type { ToExtension, ToWebview } from '../../src/core/protocol';
import type { Layout } from '../../src/webview/historyModel';

export const webviewUrl = pathToFileURL(resolve('out/webview/index.html')).href;

// Refs as core sends them.
export const HEAD: Ref = { kind: 'head', name: 'HEAD', full: 'HEAD' };
export const branch = (name: string): Ref => ({ kind: 'branch', name, full: `refs/heads/${name}` });
export const current = (name: string): Ref => ({ ...branch(name), current: true });
export const remote = (name: string): Ref => ({ kind: 'remote', name, full: `refs/remotes/${name}` });
export const tag = (name: string): Ref => ({ kind: 'tag', name, full: `refs/tags/${name}` });

/** 25 commits, newest first, with no parents. */
export const commits: Commit[] = Array.from({ length: 25 }, (_, i) => ({
  hash: `${String(i).padStart(2, '0')}${'abcdef0123456789'.repeat(3)}abcdef01`,
  parents: [],
  subject: i === 0 ? 'Fix parser | handle pipes' : `Commit number ${i}`,
  authorName: i % 2 ? 'Alice' : 'Bob',
  authorEmail: 'a@example.com',
  authorDate: new Date(Date.now() - (i + 1) * 3 * 3600_000).toISOString(),
  refs: [],
}));
/** Each commit's parent is the next one: every row draws a graph. */
export const linear = (c: Commit[]): Commit[] => c.map((x, i) => ({ ...x, parents: c[i + 1] ? [c[i + 1]!.hash] : [] }));
/** Row `at` becomes a merge of the next row and row `second`. */
export const withMerge = (c: Commit[], at: number, second: number): Commit[] =>
  c.map((x, i) => (i === at ? { ...x, parents: [c[at + 1]!.hash, c[second]!.hash] } : x));

type Snapshot = Extract<ToWebview, { type: 'snapshot' }>;
type Commits = Extract<ToWebview, { type: 'commits' }>;
/** Default seq for replies: newer than any request a test makes, so never dropped as stale. */
export const FRESH = 1e9;
/** A first page, as the extension sends it. */
export const snapshotMsg = (c: Commit[], more: Partial<Snapshot> = {}): Snapshot =>
  ({ type: 'snapshot', seq: FRESH, limit: 1000, commits: c, refs: [], authors: { authors: [] }, appliedFilter: {}, ...more });
/** A later page. */
export const pageMsg = (skip: number, c: Commit[], more: Partial<Commits> = {}): Commits =>
  ({ type: 'commits', skip, limit: 1000, seq: FRESH, commits: c, ...more });

/**
 * Installs a fake `acquireVsCodeApi` before the page loads: it records posts in `window.posted`, and keeps the webview
 * state in sessionStorage so it survives a reload like VS Code's does. `stored` is the state until the webview saves one.
 */
export const fakeVsCode = (p: Page, { stored }: { stored?: Layout } = {}) => p.addInitScript((s) => {
  const w = window as unknown as { posted: unknown[]; acquireVsCodeApi: unknown };
  w.posted = [];
  w.acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => w.posted.push(m),
    getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? s,
    setState: (st: unknown) => sessionStorage.setItem('state', JSON.stringify(st)),
  });
}, stored);

/** Everything the webview posted to the fake VS Code. */
export const posted = (p: Page) => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
export const clearPosted = (p: Page) => p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
type Load = Extract<ToExtension, { type: 'loadCommits' }>;
/** The loadCommits requests posted. */
export const loads = async (p: Page) => (await posted(p)).filter((m): m is Load => m.type === 'loadCommits');
/** The filter request `seq` asked for: what the extension applies when no branch or author in it is gone. */
export const requested = async (p: Page, seq: number) => (await loads(p)).filter((l) => l.seq === seq).at(-1)?.filter ?? {};
/** The stored webview state. */
export const storedState = (p: Page) => p.evaluate(() => JSON.parse(sessionStorage.getItem('state') ?? '{}'));

/** Posts a message to the webview, as the extension would. */
export const toWebview = (p: Page, msg: ToWebview) => p.evaluate((m) => window.postMessage(m, '*'), msg);
/** Answers request `seq` with a first page that applies the filter that request asked for, as the extension does. */
export const replyTo = async (p: Page, seq: number, c: Commit[], more: Partial<Snapshot> = {}) =>
  toWebview(p, snapshotMsg(c, { seq, appliedFilter: await requested(p, seq), ...more }));
/** Opens the webview inside the fake VS Code; `clock` installs Playwright's fake timers first. */
export const openWebview = async (p: Page, { stored, clock }: { stored?: Layout; clock?: boolean } = {}) => {
  await fakeVsCode(p, { stored });
  if (clock) await p.clock.install();
  await p.goto(webviewUrl);
};
/** Waits two frames, so ResizeObserver callbacks (the column hiding) have run. */
export const settled = (p: Page) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
