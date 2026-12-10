import { describe, expect, it } from 'vitest';
import type { Commit, Ref } from '../../src/core/git';
import type { ToWebview } from '../../src/core/protocol';
import { createHistoryModel, type Command, type Layout, type MenuItem } from '../../src/webview/historyModel';

const hash = (i: number) => i.toString(16).padStart(40, '0');
/** A linear chain of n commits, newest first; the last is a root unless `tail` names its parent. */
const chain = (n: number, tail?: string): Commit[] => Array.from({ length: n }, (_, i) => ({
  hash: hash(i), parents: i < n - 1 ? [hash(i + 1)] : tail ? [tail] : [], subject: `C${i}`,
  authorName: 'A', authorEmail: 'a@example.com', authorDate: '2024-01-01T00:00:00Z', refs: [],
}));
const main: Ref = { kind: 'branch', name: 'main', full: 'refs/heads/main', current: true };
/** Default seq for replies: newer than any request a test makes, so never stale. */
const FRESH = 1e9;
/** A first page. */
const snapshot = (commits: Commit[], more: Partial<Extract<ToWebview, { type: 'snapshot' }>> = {}): ToWebview =>
  ({ type: 'snapshot', seq: FRESH, limit: 1000, commits, refs: [], authors: { authors: [] }, appliedFilter: {}, ...more });
const page = (skip: number, commits: Commit[], limit = 1000): ToWebview => ({ type: 'commits', skip, limit, seq: FRESH, commits });

/** A model that asked for its first page (seq 1), as main.ts does on load. */
function started(stored: Layout = {}) {
  const m = createHistoryModel(stored);
  expect(m.act({ type: 'refresh' }).posts).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, ...(stored.filter ? { filter: stored.filter } : {}) }]);
  return m;
}
const selectedHashes = (m: ReturnType<typeof createHistoryModel>) => [...m.view().selected].sort((a, b) => a - b).map((i) => m.view().commits[i]!.hash);

describe('History list model', () => {
  it('a snapshot then commits pages: rows and graph rows grow; a short page ends the log', () => {
    const all = chain(2500);
    const m = started();
    m.receive(snapshot(all.slice(0, 1000)));
    expect(m.view()).toMatchObject({ ready: true, loading: false, done: false });
    expect(m.view().commits).toHaveLength(1000);
    expect(m.view().graphRows).toHaveLength(1000);
    m.receive(page(1000, all.slice(1000, 2000)));
    expect(m.view().commits).toHaveLength(2000);
    expect(m.view().graphRows).toHaveLength(2000);
    expect(m.view().graphRows[1999]).toEqual({ col: 0, color: 0, width: 1, lines: [{ x1: 0, y1: 0, x2: 0, y2: 0.5, color: 0 }, { x1: 0, y1: 0.5, x2: 0, y2: 1, color: 0 }] });
    expect(m.view().done).toBe(false);
    m.receive(page(2000, all.slice(2000, 2010)));
    expect(m.view().commits).toHaveLength(2010);
    expect(m.view().done).toBe(true);
    // A page that doesn't continue the list is dropped.
    m.receive(page(5000, all.slice(0, 10)));
    expect(m.view().commits).toHaveLength(2010);
  });

  it('a commits page with skip 0 after a snapshot is dropped: only a snapshot starts the list', () => {
    const m = started();
    m.receive(snapshot(chain(25)));
    m.receive(page(0, chain(3)));
    expect(m.view().commits).toHaveLength(25);
  });

  it('a snapshot replaces the list and sets stopped', () => {
    const m = started();
    m.receive(snapshot(chain(25)));
    m.receive(page(25, chain(5)));
    const stopped = { op: 'revert', at: hash(1) } as const;
    m.receive(snapshot(chain(3), { stopped }));
    expect(m.view().commits.map((c) => c.hash)).toEqual(chain(3).map((c) => c.hash));
    expect(m.view().graphRows).toHaveLength(3);
    expect(m.view().stopped).toEqual(stopped);
  });

  it('a visible range near the end posts one loadCommits, not again while loading, and none after the end', () => {
    const m = started();
    m.receive(snapshot(chain(1000)));
    expect(m.act({ type: 'visible', first: 0, last: 60 }).posts).toEqual([]); // far from the end
    expect(m.act({ type: 'visible', first: 780, last: 820 }).posts).toEqual([{ type: 'loadCommits', skip: 1000, limit: 1000, seq: 2 }]);
    expect(m.view().loading).toBe(true);
    expect(m.act({ type: 'visible', first: 950, last: 1000 }).posts).toEqual([]);
    m.receive(page(1000, chain(1000)));
    expect(m.act({ type: 'visible', first: 1950, last: 2000 }).posts).toEqual([{ type: 'loadCommits', skip: 2000, limit: 1000, seq: 3 }]);
    m.receive(page(2000, chain(5)));
    expect(m.act({ type: 'visible', first: 1990, last: 2005 }).posts).toEqual([]);
  });

  it('a refresh after paging reloads every loaded commit; a reply shorter than that ends the log', () => {
    const m = started();
    m.receive(snapshot(chain(1000)));
    m.receive(page(1000, chain(500)));
    expect(m.receive({ type: 'refresh' }).posts).toEqual([{ type: 'loadCommits', skip: 0, limit: 1500, seq: 2 }]);
    m.receive(snapshot(chain(1499), { seq: 2, limit: 1500 }));
    expect(m.view().done).toBe(true);
    expect(m.act({ type: 'visible', first: 1450, last: 1499 }).posts).toEqual([]);
  });

  it('the selection, by hash, survives a refresh and the snapshot that answers it', () => {
    const m = started();
    const c = chain(25);
    m.receive(snapshot(c));
    expect(m.act({ type: 'select', index: 2 }).posts).toEqual([
      { type: 'commitDetails', hash: hash(2) }, { type: 'changedFiles', hash: hash(2) }, { type: 'branchesContaining', hash: hash(2) },
    ]);
    m.receive({ type: 'details', details: { ...c[2]!, message: 'C2\n\nbody' } });
    m.receive({ type: 'changedFiles', hash: hash(2), files: [{ status: 'M', path: 'a.txt', binary: false }] });
    expect(m.receive({ type: 'refresh' }).posts).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 2 }]);
    // A new commit on top: the selected commit moved down a row and stays selected; the pane stays (nothing posted).
    const newer = { ...c[0]!, hash: 'f'.repeat(40) };
    expect(m.receive(snapshot([newer, ...c], { seq: 2 })).posts).toEqual([]);
    expect([...m.view().selected]).toEqual([3]);
    expect(m.view().pane).toMatchObject({ kind: 'details', details: { hash: hash(2) } });
    expect(m.view().files?.files).toHaveLength(1);
    expect(m.act({ type: 'move', step: 1 }).posts[0]).toEqual({ type: 'commitDetails', hash: hash(3) }); // Down moves from it

    // One of two selected commits gone: the pane follows the one that's left.
    m.act({ type: 'select', index: 6, meta: true });
    expect(selectedHashes(m)).toEqual([hash(3), hash(5)]);
    expect(m.receive(snapshot([newer, ...c.filter((_, i) => i !== 5)])).posts).toEqual([
      { type: 'commitDetails', hash: hash(3) }, { type: 'changedFiles', hash: hash(3) }, { type: 'branchesContaining', hash: hash(3) },
    ]);
    // None left: the selection and the pane clear.
    expect(m.receive(snapshot(c.slice(4))).posts).toEqual([]);
    expect(m.view().selected.size).toBe(0);
    expect(m.view().pane).toEqual({ kind: 'empty' });
    expect(m.view().files).toBeUndefined();
  });

  it('after edited, the next snapshot selects the commit under its new hash and points the pane at it', () => {
    const m = started();
    const c = chain(5);
    m.receive(snapshot(c));
    m.act({ type: 'select', index: 2 });
    expect(m.receive({ type: 'edited', hash: hash(2), newHash: 'e'.repeat(40) }).posts).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 2 }]);
    const rewritten = c.map((x, i) => (i <= 2 ? { ...x, hash: `${'e'.repeat(39)}${i}` } : x));
    rewritten[2]!.hash = 'e'.repeat(40);
    expect(m.receive(snapshot(rewritten, { seq: 2 })).posts).toEqual([
      { type: 'commitDetails', hash: 'e'.repeat(40) }, { type: 'changedFiles', hash: 'e'.repeat(40) }, { type: 'branchesContaining', hash: 'e'.repeat(40) },
    ]);
    expect(selectedHashes(m)).toEqual(['e'.repeat(40)]);
    // Only the next first page remaps.
    m.receive(snapshot(c));
    expect(m.view().selected.size).toBe(0);
  });

  it('Go to Parent with the parent on a later page loads pages until it arrives, then selects and reveals it', () => {
    const c = chain(70);
    c[0]!.parents = [hash(60), hash(1)];
    const m = started();
    m.receive({ type: 'snapshot', seq: 1, limit: 40, commits: c.slice(0, 40), refs: [], authors: { authors: [] }, appliedFilter: {} });
    m.act({ type: 'select', index: 0 });
    expect(m.act({ type: 'command', command: 'parent' }).posts).toEqual([{ type: 'loadCommits', skip: 40, limit: 1000, seq: 2 }]);
    expect(m.act({ type: 'visible', first: 0, last: 40 }).posts).toEqual([]); // already on its way
    expect(m.receive(page(40, c.slice(40, 50), 10)).posts).toEqual([{ type: 'loadCommits', skip: 50, limit: 1000, seq: 3 }]); // not there yet
    expect([...m.view().selected]).toEqual([0]);
    expect(m.receive(page(50, c.slice(50))).posts).toEqual([
      { type: 'commitDetails', hash: hash(60) }, { type: 'changedFiles', hash: hash(60) }, { type: 'branchesContaining', hash: hash(60) },
    ]);
    expect([...m.view().selected]).toEqual([60]);
    expect(m.view().reveal).toEqual({ index: 60 });
  });

  it('Go to Parent while a page is loading waits for it; a finished log without the parent disables it', () => {
    const all = chain(1010);
    const m = started();
    m.receive(snapshot(all.slice(0, 1000)));
    m.act({ type: 'visible', first: 900, last: 1000 }); // prefetch: seq 2 on its way
    m.act({ type: 'select', index: 999 });
    expect(m.act({ type: 'command', command: 'parent' }).posts).toEqual([]);
    expect(m.receive(page(1000, all.slice(1000))).posts).toEqual([
      { type: 'commitDetails', hash: hash(1000) }, { type: 'changedFiles', hash: hash(1000) }, { type: 'branchesContaining', hash: hash(1000) },
    ]);
    // Shallow: the oldest commit's parent never shows.
    m.receive(snapshot(chain(5, 'a'.repeat(40))));
    m.act({ type: 'select', index: 4 });
    expect(m.view().menu).toContainEqual({ command: 'parent', label: 'Go to Parent Commit', enabled: false });
    expect(m.act({ type: 'command', command: 'parent' }).posts).toEqual([]);
  });

  describe('menu enablement', () => {
    // Row 0: a child of HEAD (row 1). Row 3 merges row 4 and row 10. Row 12: a side commit HEAD doesn't reach.
    const history = chain(25).map((c, i) => ({
      ...c,
      refs: i === 1 ? [main] : [],
      parents: i === 3 ? [hash(4), hash(10)] : i === 11 ? [hash(13)] : c.parents,
    }));
    const enabled = (m: ReturnType<typeof createHistoryModel>) =>
      Object.fromEntries(m.view().menu.flatMap((i) => (i === 'separator' ? [] : [[i.command, i.enabled]]))) as Record<Command, boolean>;
    const on = (...rows: number[]) => {
      const m = started();
      m.receive(snapshot(history));
      rows.forEach((index, k) => m.act({ type: 'select', index, meta: k > 0 }));
      return m;
    };

    it('HEAD: every item; Undo only here', () => {
      expect(enabled(on(1))).toEqual({
        copy: true, cherryPick: true, checkout: true, compareWithLocal: true, reset: true, revert: true, undoCommit: true,
        edit: true, newBranch: true, newTag: true, child: true, parent: true,
      });
    });

    it('a merge: no revert, cherry-pick or undo; editable since HEAD reaches it', () => {
      expect(enabled(on(3))).toMatchObject({ revert: false, cherryPick: false, undoCommit: false, edit: true, checkout: true });
      expect(enabled(on(10))).toMatchObject({ edit: true, undoCommit: false, revert: true }); // reached only through the merge
    });

    it('a pushed commit or one HEAD doesn\'t reach: not editable', () => {
      expect(enabled(on(0))).toMatchObject({ edit: false, undoCommit: false, child: false, parent: true });
      expect(enabled(on(12))).toMatchObject({ edit: false });
    });

    it('several selected: only Copy, Cherry-Pick and Revert, with counted labels; disabled commands post nothing', () => {
      const m = on(4, 5);
      expect(enabled(m)).toEqual({
        copy: true, cherryPick: true, checkout: false, compareWithLocal: false, reset: false, revert: true, undoCommit: false,
        edit: false, newBranch: false, newTag: false, child: false, parent: false,
      });
      expect(m.view().menu.filter((i) => i !== 'separator').map((i) => i.label).slice(0, 2)).toEqual(['Copy Revision Number', 'Cherry-Pick 2 Commits']);
      expect(m.act({ type: 'command', command: 'undoCommit' }).posts).toEqual([]);
      expect(m.act({ type: 'command', command: 'revert' }).posts).toEqual([{ type: 'revert', hashes: [hash(4), hash(5)] }]);
      expect(enabled(on(2, 3))).toMatchObject({ revert: false, cherryPick: false });
    });

    it('a root HEAD has no Undo', () => {
      const m = started();
      m.receive(snapshot(chain(3).map((c, i) => (i === 2 ? { ...c, refs: [main] } : c))));
      m.act({ type: 'select', index: 2 });
      expect(enabled(m).undoCommit).toBe(false);
    });

    it('Edit opens the dialog once the commit\'s details arrive, not after the selection moved', () => {
      const m = on(2);
      m.act({ type: 'command', command: 'edit' });
      expect(m.view().editor).toBeUndefined();
      m.receive({ type: 'details', details: { ...history[2]!, message: 'C2' } });
      expect(m.view().editor).toEqual({ details: { ...history[2]!, message: 'C2' } });
      const n = on(4);
      n.act({ type: 'command', command: 'edit' });
      n.act({ type: 'select', index: 5 });
      n.act({ type: 'select', index: 4 });
      n.receive({ type: 'details', details: { ...history[4]!, message: 'C4' } });
      expect(n.view().editor).toBeUndefined();
    });
  });

  it('appliedFilter replaces the stored filter; an unfiltered snapshot leaves it alone', () => {
    const m = started({ filter: { branches: ['refs/heads/gone', 'refs/heads/main'] }, paneWidth: 300 });
    m.receive(snapshot(chain(5), { appliedFilter: { branches: ['refs/heads/main'] } }));
    expect(m.view().filter).toEqual({ branches: ['refs/heads/main'] });
    expect(m.view().layout).toEqual({ filter: { branches: ['refs/heads/main'] }, paneWidth: 300 });
    expect(m.view().listFiltered).toBe(true);
    // All gone: the filter is off, without a second request.
    m.act({ type: 'refresh' });
    expect(m.receive(snapshot(chain(5), { seq: 2, appliedFilter: {} })).posts).toEqual([]);
    expect(m.view().layout.filter).toEqual({});
    const plain = started({ paneWidth: 300 });
    plain.receive(snapshot(chain(5)));
    expect(plain.view().layout).toEqual({ paneWidth: 300 });
  });

  const details = (c: Commit, message = c.subject): ToWebview => ({ type: 'details', details: { ...c, message } });
  const requests = (h: string) => [{ type: 'commitDetails', hash: h }, { type: 'changedFiles', hash: h }, { type: 'branchesContaining', hash: h }];
  const shown = (c: Commit[]) => { const m = started(); m.receive(snapshot(c)); return m; };

  describe('selection basics', () => {
    it('a click posts the commit\'s details, files and branches requests; Down does the same for the next row', () => {
      const m = shown(chain(25));
      expect(m.act({ type: 'select', index: 0 }).posts).toEqual(requests(hash(0)));
      expect(m.act({ type: 'select', index: 0 }).posts).toEqual([]); // already the selection
      expect(m.act({ type: 'move', step: 1 }).posts).toEqual(requests(hash(1)));
      expect([...m.view().selected]).toEqual([1]);
      expect(m.act({ type: 'move', step: -1 }).posts).toEqual(requests(hash(0)));
    });

    it('a late details reply (or error) for a commit no longer selected is dropped', () => {
      const c = chain(25);
      const m = shown(c);
      m.act({ type: 'select', index: 0 });
      m.act({ type: 'move', step: 1 });
      m.receive(details(c[0]!, 'stale'));
      m.receive({ type: 'details', hash: hash(0), error: 'stale' });
      expect(m.view().pane).toEqual({ kind: 'empty' });
      m.receive(details(c[1]!, 'C1\n\nbody'));
      expect(m.view().pane).toMatchObject({ kind: 'details', details: { hash: hash(1), message: 'C1\n\nbody' } });
      m.receive(details(c[0]!, 'stale'));
      expect(m.view().pane).toMatchObject({ details: { hash: hash(1) } });
    });

    it('a late changedFiles reply for another commit is dropped', () => {
      const m = shown(chain(25));
      m.act({ type: 'select', index: 2 });
      m.receive({ type: 'changedFiles', hash: hash(1), files: [{ status: 'A', path: 'old.ts', binary: false }] });
      expect(m.view().files).toBeUndefined();
      m.receive({ type: 'changedFiles', hash: hash(2), files: [{ status: 'M', path: 'a.ts', binary: false }] });
      expect(m.view().files).toEqual({ hash: hash(2), files: [{ status: 'M', path: 'a.ts', binary: false }] });
    });
  });

  describe('branches', () => {
    it('a late branches reply is dropped; the current one shows, collapsed; Show/Hide toggles it', () => {
      const c = chain(25);
      const m = shown(c);
      m.act({ type: 'select', index: 0 });
      m.act({ type: 'select', index: 1 });
      m.receive(details(c[1]!));
      m.receive({ type: 'branches', hash: hash(0), branches: ['stale'] });
      expect(m.view().pane).toMatchObject({ kind: 'details', showBranches: false });
      expect(m.view().pane).not.toHaveProperty('branches.names');
      m.receive({ type: 'branches', hash: hash(1), branches: ['main', 'feature'] });
      expect(m.view().pane).toMatchObject({ branches: { names: ['main', 'feature'] }, showBranches: false });
      m.act({ type: 'toggleBranches' });
      expect(m.view().pane).toMatchObject({ showBranches: true });
      m.act({ type: 'toggleBranches' });
      expect(m.view().pane).toMatchObject({ showBranches: false });
      // A dropped reply isn't kept for later either.
      m.receive({ type: 'branches', hash: hash(0), branches: ['stale'] });
      m.act({ type: 'select', index: 0 });
      m.receive(details(c[0]!));
      expect(m.view().pane).toMatchObject({ kind: 'details', details: { hash: hash(0) } });
      expect(m.view().pane).not.toHaveProperty('branches.names');
    });

    it('a branches reply that beats the details reply still shows once the details arrive', () => {
      const c = chain(25);
      const m = shown(c);
      m.act({ type: 'select', index: 2 });
      m.receive({ type: 'branches', hash: hash(2), branches: ['main'] });
      m.receive(details(c[2]!));
      expect(m.view().pane).toMatchObject({ kind: 'details', branches: { names: ['main'] } });
    });
  });

  describe('multi-select', () => {
    it('Ctrl toggles a row in and out; Shift selects the range from the anchor; Shift+Arrow extends it', () => {
      const m = shown(chain(25));
      m.act({ type: 'select', index: 1 });
      m.act({ type: 'select', index: 3, meta: true });
      expect(selectedHashes(m)).toEqual([hash(1), hash(3)]);
      m.act({ type: 'select', index: 1, meta: true });
      expect(selectedHashes(m)).toEqual([hash(3)]);
      m.act({ type: 'select', index: 1, meta: true });
      expect(selectedHashes(m)).toEqual([hash(1), hash(3)]);
      // The anchor is the last clicked row (1); Shift replaces the selection with the range.
      expect(m.act({ type: 'select', index: 4, shift: true }).posts).toEqual([{ type: 'changedFiles', hashes: [1, 2, 3, 4].map(hash) }]);
      expect(selectedHashes(m)).toEqual([1, 2, 3, 4].map(hash));
      expect(m.view().pane).toEqual({ kind: 'count', n: 4 });
      expect(m.act({ type: 'move', step: 1, shift: true }).posts).toEqual([{ type: 'changedFiles', hashes: [1, 2, 3, 4, 5].map(hash) }]);
      m.act({ type: 'move', step: -1, shift: true });
      expect(m.act({ type: 'move', step: -1, shift: true }).posts).toEqual([{ type: 'changedFiles', hashes: [1, 2, 3].map(hash) }]);
      expect(m.view().pane).toEqual({ kind: 'count', n: 3 });
      // A plain click goes back to one commit.
      expect(m.act({ type: 'select', index: 2 }).posts).toEqual(requests(hash(2)));
    });

    it('a late combined reply is dropped; a combined open-diff posts the newest hash', () => {
      const m = shown(chain(25));
      m.act({ type: 'select', index: 1 });
      m.act({ type: 'select', index: 4, shift: true });
      m.act({ type: 'move', step: -1, shift: true });
      const file = { status: 'M' as const, path: 'README.md', binary: false, base: hash(4), target: hash(1) };
      m.receive({ type: 'changedFiles', hash: [1, 2, 3, 4].map(hash), files: [file] });
      expect(m.view().files).toBeUndefined();
      expect(m.act({ type: 'openDiff', file, preview: true }).posts).toEqual([]);
      m.receive({ type: 'changedFiles', hash: [1, 2, 3].map(hash), files: [file] });
      expect(m.view().files?.files).toEqual([file]);
      expect(m.act({ type: 'openDiff', file, preview: true }).posts).toEqual([{ type: 'openDiff', hash: hash(1), file, preview: true }]);
    });
  });

  describe('menus', () => {
    const merged = chain(25).map((c, i) => (i === 4 ? { ...c, parents: [hash(5), hash(9)] } : c));
    const label = (m: ReturnType<typeof createHistoryModel>, command: Command) =>
      m.view().menu.find((i) => i !== 'separator' && i.command === command) as Exclude<MenuItem, 'separator'>;

    it('Revert and Cherry-Pick: one commit or "N Commits", posting hashes in list order; a merge disables them', () => {
      const m = shown(merged);
      m.act({ type: 'select', index: 1 });
      expect(label(m, 'revert')).toEqual({ command: 'revert', label: 'Revert Commit', enabled: true });
      expect(label(m, 'cherryPick')).toEqual({ command: 'cherryPick', label: 'Cherry-Pick', enabled: true });
      m.act({ type: 'select', index: 3, meta: true });
      m.act({ type: 'select', index: 2, meta: true });
      expect(label(m, 'revert')).toEqual({ command: 'revert', label: 'Revert 3 Commits', enabled: true });
      expect(label(m, 'cherryPick')).toEqual({ command: 'cherryPick', label: 'Cherry-Pick 3 Commits', enabled: true });
      expect(m.act({ type: 'command', command: 'revert' }).posts).toEqual([{ type: 'revert', hashes: [1, 2, 3].map(hash) }]);
      expect(m.act({ type: 'command', command: 'cherryPick' }).posts).toEqual([{ type: 'cherryPick', hashes: [1, 2, 3].map(hash) }]);
      expect(selectedHashes(m)).toEqual([1, 2, 3].map(hash)); // the command keeps the selection
      m.act({ type: 'select', index: 4, meta: true });
      expect(label(m, 'revert')).toEqual({ command: 'revert', label: 'Revert 4 Commits', enabled: false });
      expect(label(m, 'cherryPick')).toEqual({ command: 'cherryPick', label: 'Cherry-Pick 4 Commits', enabled: false });
      expect(m.act({ type: 'command', command: 'revert' }).posts).toEqual([]);
      m.act({ type: 'select', index: 4 });
      expect(label(m, 'revert')).toEqual({ command: 'revert', label: 'Revert Commit', enabled: false });
      expect(label(m, 'cherryPick')).toEqual({ command: 'cherryPick', label: 'Cherry-Pick', enabled: false });
      expect(m.act({ type: 'command', command: 'cherryPick' }).posts).toEqual([]);
    });

    it('two selected: Checkout, Compare with Local, Reset, New Branch and New Tag are disabled and post nothing', () => {
      const m = shown(chain(25));
      m.act({ type: 'select', index: 2 });
      for (const c of ['checkout', 'compareWithLocal', 'reset', 'newBranch', 'newTag'] as const) {
        expect(label(m, c).enabled).toBe(true);
        expect(m.act({ type: 'command', command: c }).posts).toEqual([{ type: c, hash: hash(2) }]);
      }
      m.act({ type: 'select', index: 3, shift: true });
      for (const c of ['checkout', 'compareWithLocal', 'reset', 'newBranch', 'newTag'] as const) {
        expect(label(m, c).enabled).toBe(false);
        expect(m.act({ type: 'command', command: c }).posts).toEqual([]);
      }
    });

    it('after a cherry-pick the refresh keeps the selection though the picked commits push it down', () => {
      const m = shown(merged);
      m.act({ type: 'select', index: 1 });
      m.act({ type: 'select', index: 3, shift: true });
      const picked = [0, 1, 2].map((i) => ({ ...merged[0]!, hash: `cc${i}${'0'.repeat(37)}` }));
      m.receive({ type: 'refresh' });
      expect(m.receive(snapshot([...picked, ...merged])).posts).toEqual([]);
      expect(selectedHashes(m)).toEqual([1, 2, 3].map(hash));
      expect([...m.view().selected].sort((a, b) => a - b)).toEqual([4, 5, 6]);
    });

    it('after a reset the refresh keeps the commit selected, now at the top', () => {
      const m = shown(chain(25));
      m.act({ type: 'select', index: 2 });
      m.receive({ type: 'refresh' });
      expect(m.receive(snapshot(chain(25).slice(2))).posts).toEqual([]);
      expect([...m.view().selected]).toEqual([0]);
      expect(selectedHashes(m)).toEqual([hash(2)]);
    });
  });

  describe('banner and notice', () => {
    it('stopped follows each snapshot: set, replaced by another operation, cleared when absent', () => {
      const m = started();
      m.receive(snapshot(chain(5), { stopped: { op: 'revert', at: hash(3) } }));
      expect(m.view().stopped).toEqual({ op: 'revert', at: hash(3) });
      m.receive({ type: 'refusal', message: 'error: you need to resolve your current index first' });
      expect(m.view()).toMatchObject({ stopped: { op: 'revert', at: hash(3) }, refusal: 'error: you need to resolve your current index first' });
      m.receive(snapshot(chain(5), { stopped: { op: 'cherry-pick', at: hash(2) } }));
      expect(m.view().stopped).toEqual({ op: 'cherry-pick', at: hash(2) });
      m.receive(snapshot(chain(5)));
      expect(m.view().stopped).toBeUndefined();
    });

    it('a refusal shows until the next first page, unless that page answers a watcher refresh', () => {
      const m = started();
      m.receive(snapshot(chain(3)));
      m.receive({ type: 'refusal', message: 'no' });
      m.receive({ type: 'refresh', external: true });
      m.receive(snapshot(chain(3), { seq: 2 }));
      expect(m.view().refusal).toBe('no');
      m.receive({ type: 'refresh' });
      m.receive(snapshot(chain(3), { seq: 3 }));
      expect(m.view().refusal).toBeUndefined();
    });

    it('after a revert the refresh keeps the selection though the reverts push it down', () => {
      const c = chain(25);
      const m = shown(c);
      m.act({ type: 'select', index: 1 });
      m.act({ type: 'select', index: 2, shift: true });
      const reverts = [0, 1].map((i) => ({ ...c[0]!, hash: `ee${i}${'0'.repeat(37)}` }));
      m.receive({ type: 'refresh' });
      expect(m.receive(snapshot([...reverts, ...c])).posts).toEqual([]);
      expect(selectedHashes(m)).toEqual([hash(1), hash(2)]);
      expect([...m.view().selected].sort((a, b) => a - b)).toEqual([3, 4]);
    });
  });

  describe('Go to Child/Parent', () => {
    // 0 C → B; 1 M merges A (first parent) and X; 2 X → B; 3 A → B; 4 B → R; 5 R is the root.
    const parents = [[4], [3, 2], [4], [4], [5], []];
    const graphed = chain(6).map((c, i) => ({ ...c, parents: parents[i]!.map(hash) }));
    const go = (m: ReturnType<typeof createHistoryModel>, command: 'child' | 'parent') => {
      m.act({ type: 'command', command });
      return [...m.view().selected];
    };

    it('a merge goes to its first parent; a commit with several children goes to the nearest row above', () => {
      const m = shown(graphed);
      m.act({ type: 'select', index: 1 });
      expect(go(m, 'parent')).toEqual([3]); // A, not X right below the merge
      expect(m.view().reveal).toEqual({ index: 3 });
      expect(go(m, 'parent')).toEqual([4]);
      expect(go(m, 'child')).toEqual([3]); // B's children are A, X and C: A is the nearest
      expect(go(m, 'child')).toEqual([1]);
    });

    it('the root has no parent; the top row has no loaded child; two selected disable both', () => {
      const m = shown(graphed);
      m.act({ type: 'select', index: 5 });
      expect(m.view().menu).toContainEqual({ command: 'parent', label: 'Go to Parent Commit', enabled: false });
      expect(m.act({ type: 'command', command: 'parent' }).posts).toEqual([]);
      expect(go(m, 'parent')).toEqual([5]);
      expect(go(m, 'child')).toEqual([4]);
      m.act({ type: 'select', index: 0 });
      expect(m.view().menu).toContainEqual({ command: 'child', label: 'Go to Child Commit', enabled: false });
      expect(m.view().menu).toContainEqual({ command: 'parent', label: 'Go to Parent Commit', enabled: true });
      expect(go(m, 'child')).toEqual([0]);
      m.act({ type: 'select', index: 4 });
      m.act({ type: 'select', index: 3, shift: true });
      expect(m.view().menu).toContainEqual({ command: 'child', label: 'Go to Child Commit', enabled: false });
      expect(m.view().menu).toContainEqual({ command: 'parent', label: 'Go to Parent Commit', enabled: false });
      expect(m.act({ type: 'command', command: 'parent' }).posts).toEqual([]);
      expect(m.act({ type: 'command', command: 'child' }).posts).toEqual([]);
      expect(m.view().selected.size).toBe(2);
    });
  });

  describe('search', () => {
    it('the selection is kept for the commits the search still lists', () => {
      const c = chain(25);
      const m = shown(c);
      m.act({ type: 'select', index: 2 });
      m.act({ type: 'select', index: 5, meta: true });
      expect(m.act({ type: 'filter', filter: { text: 'C' } }).posts).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { text: 'C' } }]);
      // Commit 2 is still listed, commit 5 isn't: only commit 2 stays selected, and the pane follows it.
      expect(m.receive(snapshot([c[1]!, c[2]!, c[3]!], { seq: 2, appliedFilter: { text: 'C' } })).posts).toEqual(requests(hash(2)));
      expect([...m.view().selected]).toEqual([1]);
      expect(selectedHashes(m)).toEqual([hash(2)]);
    });
  });

  describe('stale replies', () => {
    it('a reply with an older seq is ignored', () => {
      const m = started();
      m.receive(snapshot(chain(25)));
      m.act({ type: 'filter', filter: { text: 'a' } }); // seq 2
      m.act({ type: 'filter', filter: { text: 'b' } }); // seq 3
      m.receive(snapshot(chain(3), { seq: 3, appliedFilter: { text: 'b' } }));
      const before = m.view();
      m.receive(snapshot(chain(7), { seq: 2, refs: [main], appliedFilter: { text: 'a' }, stopped: { op: 'revert', at: hash(0) } }));
      m.receive({ type: 'commits', skip: 0, limit: 1000, seq: 2, commits: chain(9) });
      expect(m.view()).toMatchObject({ commits: before.commits, refs: [], stopped: undefined, filter: { text: 'b' } });
      expect(m.view().commits).toHaveLength(3);
    });
  });
});
