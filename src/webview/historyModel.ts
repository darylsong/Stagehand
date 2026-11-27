// The History list model: the webview's state and its transitions, with no DOM. main.ts renders view() and posts what this returns.
import type { ChangedFile, Commit, CommitDetails, ErrorKind, LogFilter, Ref, SequencerState } from '../core/git';
import type { ToExtension, ToWebview } from '../core/protocol';
import { graph, type GraphRow, type Lanes } from '../core/graph';

export type Column = 'graph' | 'author' | 'date' | 'hash';
/** Splitter positions in px, column choices and the filter, kept in the webview state (VS Code restores it when the view reloads). */
export interface Layout { paneWidth?: number; filesHeight?: number; columns?: Partial<Record<Exclude<Column, 'graph'>, number>>; hidden?: Column[]; filter?: LogFilter }

export const PAGE = 1000;
const PREFETCH = 200; // request the next page when the viewport is this many rows from the end

/** The row context menu's actions; each is also reachable by its shortcut, and does nothing while its item is disabled. */
export type Command = 'copy' | 'cherryPick' | 'checkout' | 'compareWithLocal' | 'reset' | 'revert' | 'undoCommit' | 'edit'
  | 'newBranch' | 'newTag' | 'child' | 'parent';
export type MenuItem = { command: Command; label: string; enabled: boolean } | 'separator';

/** What the user does. */
export type Intent =
  | { type: 'select'; index: number; shift?: boolean; meta?: boolean } // click; meta: Cmd/Ctrl
  | { type: 'move'; step: 1 | -1; shift?: boolean } // Up/Down
  | { type: 'visible'; first: number; last: number } // the rendered rows, [first, last)
  | { type: 'menu'; index: number } // right-click on a row
  | { type: 'command'; command: Command }
  | { type: 'filter'; filter: LogFilter } // the whole new filter
  | { type: 'layout'; layout: Omit<Layout, 'filter'> } // fields to replace
  | { type: 'saveMessage'; hash: string; message: string } // the edit dialog's Save
  | { type: 'toggleBranches' } // "In N branches" Show/Hide
  | { type: 'openDiff'; file: ChangedFile; preview: boolean }
  | { type: 'copyHash' } // the details pane's Copy
  | { type: 'refresh' } | { type: 'continue' } | { type: 'abort' };

/** The details pane's upper part. */
export type Pane =
  | { kind: 'empty' }
  | { kind: 'count'; n: number }
  | { kind: 'error'; message: string }
  | { kind: 'details'; details: CommitDetails; refs: Ref[]; branches?: { names: string[]; error?: string }; showBranches: boolean };

/** Everything the DOM needs. Objects keep their identity until they change, so a renderer can skip what's unchanged. */
export interface HistoryView {
  error?: { kind: ErrorKind; message: string }; // the whole-view state
  ready: boolean; // a first page arrived: the list exists
  commits: Commit[];
  graphRows: GraphRow[]; // row for row
  selected: ReadonlySet<number>;
  reveal?: { index: number }; // a new object each time the selection moves: scroll that row into view
  pane: Pane;
  files?: { hash: string | string[]; files: ChangedFile[]; gap?: number; error?: string };
  editor?: { details: CommitDetails }; // a new object each time the message dialog should open
  loading: boolean;
  done: boolean;
  refusal?: string;
  stopped?: SequencerState;
  filter: LogFilter;
  listFiltered: boolean; // the shown list answers a filtered request (its empty state says so)
  refs: Ref[];
  authors: { me?: string; authors: string[] };
  readonly menu: MenuItem[]; // for the current selection; computed when read
  layout: Layout; // to store
}

export const atHead = (c: Commit) => c.refs.some((r) => r.kind === 'head' || r.current);
const range = (a: number, b: number) => Array.from({ length: Math.abs(a - b) + 1 }, (_, k) => Math.min(a, b) + k);

export function createHistoryModel(stored: Layout) {
  let layout = stored;
  let commits: Commit[] = [];
  let graphRows: GraphRow[] = [];
  let lanes: Lanes | undefined; // the graph's state after the last loaded commit
  let selected = new Set<number>(); // indices into commits
  let anchor = -1; // where a Shift range starts
  let lead = -1; // the row Up/Down move from
  let reveal: { index: number } | undefined;
  let filesKey = ''; // the changedFiles request whose reply we're waiting for
  let files: HistoryView['files'];
  let pane: Pane = { kind: 'empty' };
  let branches: { hash: string; names: string[]; error?: string } | undefined; // the latest branchesContaining reply for the selected commit
  let showBranches = false;
  let details: CommitDetails | undefined; // the details last shown in the pane
  let editing: string | undefined; // the commit whose message dialog waits for its details
  let editor: HistoryView['editor'];
  let loading = true; // the first page is requested on load
  let done = false; // a short page came back: no more commits
  let error: HistoryView['error'];
  let ready = false;
  let stopped: SequencerState | undefined;
  let refusal: string | undefined;
  let keepNotice = false; // the next first page answers a watcher refresh: keep refusal
  let renamed: { from: string; to: string } | undefined; // an edited commit's new hash, for the next first page to select
  let seeking: string | undefined; // Go to Parent: the parent hash pages are loading for
  let listFiltered = false;
  let seq = 0; // the latest loadCommits request; replies to older ones are dropped
  let refs: Ref[] = [];
  let authors: HistoryView['authors'] = { authors: [] };

  const filtered = () => Object.values(layout.filter ?? {}).some((v) => v?.length);
  const picked = () => [...selected].sort((a, b) => a - b).map((i) => commits[i]!);
  const selectedHash = () => (selected.size === 1 ? commits[[...selected][0]!]?.hash : undefined);

  function load(skip: number, limit: number): ToExtension {
    loading = true;
    return { type: 'loadCommits', skip, limit, seq: ++seq, ...(filtered() ? { filter: layout.filter } : {}) };
  }
  const loadMore = () => load(commits.length, PAGE);
  // ponytail: reloads all loaded rows in one request; fine for tens of thousands, page it if that gets slow.
  const refresh = () => load(0, Math.max(PAGE, commits.length));

  /** One commit selected, and it is HEAD or reachable from it through the loaded commits' parents. */
  function canEdit(): boolean {
    const target = selectedHash();
    const head = commits.find(atHead);
    if (!target || !head) return false;
    // ponytail: walks the loaded commits on each call (menu open / F2); cache per page if that gets slow.
    const byHash = new Map(commits.map((c) => [c.hash, c]));
    const seen = new Set<string>();
    const todo = [head.hash];
    while (todo.length) {
      const h = todo.pop()!;
      if (h === target) return true;
      if (seen.has(h)) continue;
      seen.add(h);
      todo.push(...(byHash.get(h)?.parents ?? []));
    }
    return false;
  }

  /** The first parent of the one selected commit; undefined for a root, several selected, or a parent the finished log never showed. */
  function parentOf(): string | undefined {
    const c = selected.size === 1 ? commits[[...selected][0]!] : undefined;
    const p = c?.parents[0];
    return p && (!done || commits.some((x) => x.hash === p)) ? p : undefined;
  }

  /** The nearest row above the one selected commit that has it as a parent; -1 when none is loaded. */
  function childOf(): number {
    if (selected.size !== 1) return -1;
    const i = [...selected][0]!;
    for (let k = i - 1; k >= 0; k--) if (commits[k]!.parents.includes(commits[i]!.hash)) return k;
    return -1;
  }

  /** In Rider's order: Copy, Cherry-Pick │ Checkout, Compare with Local │ Reset, Revert, Undo │ Edit Message │ New Branch, New Tag │ Go to Child / Parent. */
  function menu(): MenuItem[] {
    const p = picked();
    const one = p.length === 1;
    const any = p.length > 0;
    const noMerge = any && !p.some((c) => c.parents.length > 1);
    const item = (command: Command, label: string, enabled: boolean): MenuItem => ({ command, label, enabled });
    return [
      item('copy', 'Copy Revision Number', any),
      item('cherryPick', one ? 'Cherry-Pick' : `Cherry-Pick ${p.length} Commits`, noMerge), 'separator',
      item('checkout', 'Checkout', one),
      item('compareWithLocal', 'Compare with Local', one), 'separator',
      item('reset', 'Reset Current Branch to Here…', one),
      item('revert', one ? 'Revert Commit' : `Revert ${p.length} Commits`, noMerge),
      item('undoCommit', 'Undo Commit…', one && atHead(p[0]!) && p[0]!.parents.length === 1), 'separator',
      item('edit', 'Edit Commit Message…', canEdit()), 'separator',
      item('newBranch', 'New Branch…', one),
      item('newTag', 'New Tag…', one), 'separator',
      item('child', 'Go to Child Commit', childOf() >= 0),
      item('parent', 'Go to Parent Commit', !!parentOf()),
    ];
  }

  /** Points the details pane at the selection: details + files for one, count + combined files for several. */
  function showSelection(): ToExtension[] {
    const hashes = picked().map((c) => c.hash);
    filesKey = JSON.stringify(hashes.length === 1 ? hashes[0] : hashes);
    if (hashes.length === 1) {
      const hash = hashes[0]!;
      return [{ type: 'commitDetails', hash }, { type: 'changedFiles', hash }, { type: 'branchesContaining', hash }];
    }
    pane = hashes.length ? { kind: 'count', n: hashes.length } : { kind: 'empty' };
    files = undefined;
    return hashes.length ? [{ type: 'changedFiles', hashes }] : [];
  }

  /** Plain: select only i. toggle (Cmd/Ctrl): add/remove i. extend (Shift): anchor..i. */
  function select(i: number, mode: 'plain' | 'toggle' | 'extend' = 'plain'): ToExtension[] {
    if (i < 0 || i >= commits.length) return [];
    if (mode === 'plain' && selected.size === 1 && selected.has(i)) return [];
    editing = undefined; // a dialog still waiting for its details is dropped once the selection changes
    seeking = undefined; // so is a Go to Parent still loading pages
    if (mode === 'extend' && anchor >= 0) selected = new Set(range(anchor, i));
    else if (mode === 'toggle') {
      selected = new Set(selected);
      if (!selected.delete(i)) selected.add(i);
      anchor = i;
    } else {
      selected = new Set([i]);
      anchor = i;
    }
    lead = i;
    reveal = { index: i };
    return showSelection();
  }

  /** Selects the first parent, loading pages until it shows up. */
  function goParent(): ToExtension[] {
    const p = parentOf();
    if (!p) return [];
    const i = commits.findIndex((c) => c.hash === p);
    if (i >= 0) return select(i);
    seeking = p;
    return loading ? [] : [loadMore()];
  }

  /** Opens the message dialog for the selected commit once its details (the full message) are here. */
  function editMessage(): ToExtension[] {
    editing = selectedHash();
    if (details && details.hash === editing) openEditor(details);
    return [];
  }
  function openEditor(d: CommitDetails): void {
    editing = undefined;
    editor = { details: d };
  }

  function command(c: Command): ToExtension[] {
    const item = menu().find((m) => m !== 'separator' && m.command === c);
    if (!item || item === 'separator' || !item.enabled) return [];
    const p = picked();
    const hashes = p.map((x) => x.hash);
    const hash = hashes[0]!;
    switch (c) {
      case 'copy': return [{ type: 'copyRevision', hashes }];
      case 'cherryPick': case 'revert': return [{ type: c, hashes }];
      case 'edit': return editMessage();
      case 'child': return select(childOf());
      case 'parent': return goParent();
      default: return [{ type: c, hash }];
    }
  }

  function act(intent: Intent): ToExtension[] {
    switch (intent.type) {
      case 'select': return select(intent.index, intent.shift ? 'extend' : intent.meta ? 'toggle' : 'plain');
      case 'move': return select(lead < 0 ? 0 : lead + intent.step, intent.shift && lead >= 0 ? 'extend' : 'plain');
      case 'visible': return !loading && !done && intent.last >= commits.length - PREFETCH ? [loadMore()] : [];
      case 'menu': return selected.has(intent.index) ? [] : select(intent.index);
      case 'command': return command(intent.command);
      case 'filter':
        // The list changes only when the reply arrives (one repaint); the toolbar relabels now.
        layout = { ...layout, filter: intent.filter };
        return [load(0, PAGE)];
      case 'layout':
        layout = { ...layout, ...intent.layout };
        return [];
      case 'saveMessage': return [{ type: 'editMessage', hash: intent.hash, message: intent.message }];
      case 'toggleBranches':
        showBranches = !showBranches;
        if (pane.kind === 'details') pane = { ...pane, showBranches };
        return [];
      case 'openDiff': {
        // Combined lists: the file carries base/target and the extension diffs those; hash is then just the newest commit.
        const h = files?.hash;
        return h === undefined ? [] : [{ type: 'openDiff', hash: typeof h === 'string' ? h : h[0]!, file: intent.file, preview: intent.preview }];
      }
      case 'copyHash': return pane.kind === 'details' ? [{ type: 'copy', text: pane.details.hash }] : [];
      case 'refresh': return [refresh()];
      case 'continue': return [{ type: 'sequencerContinue' }];
      case 'abort': return [{ type: 'sequencerAbort' }];
    }
  }

  function receive(msg: ToWebview): ToExtension[] {
    switch (msg.type) {
      case 'error':
        error = { kind: msg.kind, message: msg.message };
        ready = false;
        return [];
      case 'changedFiles':
        if (JSON.stringify(msg.hash) === filesKey) files = { hash: msg.hash, files: msg.files, gap: msg.gap, error: msg.error };
        return [];
      case 'details': {
        // Ignore late replies for a commit that is no longer selected.
        if (('details' in msg ? msg.details.hash : msg.hash) !== selectedHash()) return [];
        if (!('details' in msg)) {
          details = undefined;
          pane = { kind: 'error', message: msg.error }; // the list stays; only the pane says what went wrong
          return [];
        }
        const d = msg.details;
        details = d;
        const b = branches?.hash === d.hash ? branches : undefined;
        pane = { kind: 'details', details: d, refs: commits[[...selected][0]!]?.refs ?? [], branches: b && { names: b.names, error: b.error }, showBranches };
        if (editing === d.hash) openEditor(d);
        return [];
      }
      case 'branches':
        if (msg.hash !== selectedHash()) return [];
        branches = { hash: msg.hash, names: msg.branches, error: msg.error };
        if (pane.kind === 'details' && pane.details.hash === msg.hash) pane = { ...pane, branches: { names: msg.branches, error: msg.error } };
        return [];
      case 'refusal':
        refusal = msg.message;
        return [];
      case 'refresh':
        keepNotice ||= msg.external === true;
        return [refresh()];
      case 'edited':
        renamed = { from: msg.hash, to: msg.newHash };
        return [refresh()];
    }
    if (msg.seq !== undefined && msg.seq < seq) return []; // a reply to a request since replaced (e.g. an older search)
    if (msg.type === 'snapshot') {
      refs = msg.refs;
      authors = msg.authors;
      // The filter as core applied it: saved branches and authors that no longer exist are dropped, without a second request.
      if (filtered()) layout = { ...layout, filter: msg.appliedFilter };
    }
    loading = false;
    done = msg.commits.length < (msg.limit ?? PAGE);
    if (msg.type === 'commits' && msg.skip > 0) {
      // Next page: append if it continues the list we have; drop anything else (e.g. a page for an old list).
      if (!ready || msg.skip !== commits.length) return [];
      commits = commits.concat(msg.commits);
      const g = graph(msg.commits, lanes);
      graphRows = graphRows.concat(g.rows);
      lanes = g.state;
      if (!seeking) return [];
      const i = commits.findIndex((c) => c.hash === seeking);
      if (i >= 0) return select(i);
      if (done) seeking = undefined;
      return seeking ? [loadMore()] : [];
    }
    return firstPage(msg.commits, msg.stopped);
  }

  /** A refresh (or any first page): keep the selected commits that are still listed, by hash; an edited commit under its new hash. */
  function firstPage(page: Commit[], stop: SequencerState | undefined): ToExtension[] {
    seeking = undefined; // a first page replaces the list; the user can press → again
    const rename = (h: string) => (h === renamed?.from ? renamed.to : h);
    const before = [...selected].map((i) => rename(commits[i]!.hash));
    const hashAt = (i: number) => rename(commits[i]?.hash ?? '');
    const wasRenamed = renamed !== undefined;
    renamed = undefined;
    const [anchorHash, leadHash] = [hashAt(anchor), hashAt(lead)];
    commits = page;
    ({ rows: graphRows, state: lanes } = graph(commits));
    const index = new Map(commits.map((c, i) => [c.hash, i]));
    selected = new Set(before.flatMap((h) => (index.has(h) ? [index.get(h)!] : [])));
    anchor = index.get(anchorHash) ?? -1;
    lead = index.get(leadHash) ?? -1;
    stopped = stop;
    if (!keepNotice) refusal = undefined;
    keepNotice = false;
    listFiltered = filtered();
    const wasReady = ready;
    ready = true;
    error = undefined;
    // Same commits still selected: the pane already shows them. Otherwise point it at what's left (or clear it).
    return selected.size !== before.length || !wasReady || wasRenamed ? showSelection() : [];
  }

  return {
    receive: (msg: ToWebview) => ({ posts: receive(msg) }),
    act: (intent: Intent) => ({ posts: act(intent) }),
    view: (): HistoryView => ({
      error, ready, commits, graphRows, selected, reveal, pane, files, editor, loading, done, refusal, stopped,
      filter: layout.filter ?? {}, listFiltered, refs, authors, layout,
      get menu() { return menu(); },
    }),
  };
}
