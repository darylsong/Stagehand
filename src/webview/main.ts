import type { ChangedFile, Commit, CommitDetails, ErrorKind, LogFilter } from '../core/git';
import { fileTree, type TreeNode } from '../core/fileTree';
import { graph, type GraphRow, type Lanes } from '../core/graph';

export type Message =
  | { type: 'commits'; skip: number; limit?: number; seq?: number; commits: Commit[]; stopped?: { op: 'revert' | 'cherry-pick'; at: string } }
  | { type: 'sequencerError'; message: string }
  | { type: 'refresh'; external?: boolean } // external: from the ref watcher; the reply keeps the notice
  | { type: 'edited'; hash: string; newHash: string }
  | { type: 'details'; details: CommitDetails }
  | { type: 'branches'; hash: string; branches: string[] }
  | { type: 'changedFiles'; hash: string | string[]; files: ChangedFile[]; gap?: number; error?: string }
  | { type: 'refs'; refs: string[] } // full ref names: HEAD, local, then remote branches
  | { type: 'authors'; me?: string; authors: string[] } // git config user.name, and every author name, sorted
  | { type: 'error'; kind: ErrorKind; message: string };

/** Splitter positions in px and the filter, kept in the webview state (VS Code restores it when the view reloads). */
type Column = 'graph' | 'author' | 'date' | 'hash';
interface Layout { paneWidth?: number; filesHeight?: number; columns?: Partial<Record<Exclude<Column, 'graph'>, number>>; hidden?: Column[]; filter?: LogFilter }
declare function acquireVsCodeApi(): { postMessage(msg: unknown): void; getState?(): Layout | undefined; setState?(s: Layout): void };
// Standalone (browser/Playwright) there is no VS Code API; tests post messages directly.
const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
const post = (msg: unknown) => vscode?.postMessage(msg);
const layout: Layout = vscode?.getState?.() ?? {};
const save = () => vscode?.setState?.(layout);
const filtered = () => Object.values(layout.filter ?? {}).some((v) => v?.length);

const DAY = 86400000;
const dayNumber = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY; // local calendar day

/** Rider-style absolute date: "Today 2:21 PM", "Yesterday 4:54 PM", else the locale's short date and time. */
export function formatDate(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const days = dayNumber(now) - dayNumber(d);
  if (days === 0 || days === 1) {
    const word = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-days, 'day');
    return `${word[0]!.toLocaleUpperCase()}${word.slice(1)} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  }
  return d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

function cell(cls: string, text: string): HTMLElement {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = text;
  return el;
}

type RefKind = 'head' | 'local' | 'remote' | 'tag';

/** git's full-name decorations → kinds + short names. `HEAD -> refs/heads/x` gives HEAD and x; remotes' `HEAD` pointers are dropped. */
export function parseRefs(refs: string[]): { kind: RefKind; name: string }[] {
  return refs.flatMap((r): { kind: RefKind; name: string }[] => {
    if (r === 'HEAD') return [{ kind: 'head', name: 'HEAD' }];
    if (r.startsWith('HEAD -> ')) return [{ kind: 'head', name: 'HEAD' }, ...parseRefs([r.slice('HEAD -> '.length)])];
    if (r.startsWith('tag: ')) return [{ kind: 'tag', name: r.slice('tag: '.length).replace(/^refs\/tags\//, '') }];
    if (r.startsWith('refs/remotes/')) return r.endsWith('/HEAD') ? [] : [{ kind: 'remote', name: r.slice('refs/remotes/'.length) }];
    return [{ kind: 'local', name: r.replace(/^refs\/heads\//, '') }];
  });
}

const SVG = 'http://www.w3.org/2000/svg';
function refIcon(kind: RefKind): Element {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', `ref ref-${kind}`);
  svg.setAttribute('viewBox', '0 0 12 12');
  const shape = document.createElementNS(SVG, kind === 'head' ? 'circle' : 'path');
  if (kind === 'head') for (const [k, v] of [['cx', '6'], ['cy', '6'], ['r', '4']]) shape.setAttribute(k!, v!);
  else shape.setAttribute('d', 'M1.5 2.5h5.5l3.5 3.5-3.5 3.5h-5.5z'); // a luggage-tag shape
  svg.append(shape);
  return svg;
}

/** Labels: one icon per ref, then the first non-HEAD name (truncated from the left); every name in the tooltip. */
function labels(refs: string[]): HTMLElement {
  const parsed = parseRefs(refs);
  const el = cell('refs', '');
  if (!parsed.length) return el;
  el.title = parsed.map((r) => r.name).join(', ');
  const name = cell('ref-name', '');
  name.append(cell('', (parsed.find((r) => r.kind !== 'head') ?? parsed[0]!).name)); // inner span: plain LTR text inside the RTL box
  el.append(cell('ref-icons', ''), name);
  el.firstElementChild!.append(...parsed.map((r) => refIcon(r.kind)));
  return el;
}

/** Line colours, by lane colour index; mid-tones that read on light and dark backgrounds. */
export const PALETTE = ['#4c9be8', '#e8a33d', '#4fb36b', '#e05d5d', '#a77de0', '#2fb5b5', '#d96fae', '#a6a63f'];
const LANE = 12; // px per graph lane

/** The row's graph cell: its lines, then the node on top (a ring for HEAD). */
function graphCell(g: GraphRow, isHead: boolean): Element {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'graph');
  svg.setAttribute('width', String(g.width * LANE));
  svg.setAttribute('height', String(ROW_HEIGHT));
  const x = (col: number) => col * LANE + LANE / 2;
  for (const l of g.lines) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', `M${x(l.x1)} ${l.y1 * ROW_HEIGHT}L${x(l.x2)} ${l.y2 * ROW_HEIGHT}`);
    path.setAttribute('stroke', PALETTE[l.color % PALETTE.length]!);
    svg.append(path);
  }
  const node = document.createElementNS(SVG, 'circle');
  node.setAttribute('class', isHead ? 'node node-head' : 'node');
  for (const [k, v] of [['cx', x(g.col)], ['cy', ROW_HEIGHT / 2], ['r', isHead ? 4 : 3.5]] as const) node.setAttribute(k, String(v));
  const color = PALETTE[g.color % PALETTE.length]!;
  node.setAttribute(isHead ? 'stroke' : 'fill', color);
  svg.append(node);
  return svg;
}

export const ROW_HEIGHT = 22; // px; must match .row height in index.html
export const PAGE = 1000;
const OVERSCAN = 10; // rows rendered above and below the viewport
const PREFETCH = 200; // request the next page when the viewport is this many rows from the end

let commits: Commit[] = [];
let graphRows: GraphRow[] = []; // graph(commits), row for row
let lanes: Lanes | undefined; // the graph's state after the last loaded commit
let selected = new Set<number>(); // indices into commits
let anchor = -1; // where a Shift range starts
let lead = -1; // the row Up/Down move from
let filesKey = ''; // the changedFiles request whose reply we're waiting for
let branches: { hash: string; names: string[] } | undefined; // the latest branchesContaining reply for the selected commit
let showBranches = false; // the "In N branches" list is expanded
let loading = true; // the first page is requested on load
let done = false; // a short page came back: no more commits
let stopped: { op: 'revert' | 'cherry-pick'; at: string } | undefined; // a stopped revert/cherry-pick (from the last first-page reply)
let sequencerError: string | undefined; // why the last revert/cherry-pick/continue/abort/edit/new branch was refused
let keepNotice = false; // the next first page answers a watcher refresh: keep sequencerError
let details: CommitDetails | undefined; // the details last shown in the pane
let editing: string | undefined; // the commit whose message dialog waits for its details
let renamed: { from: string; to: string } | undefined; // an edited commit's new hash, for the next first page to select
let seeking: string | undefined; // Go to Parent Commit: the parent hash pages are loading for
let listFiltered = false; // the shown list answers a filtered request (its empty state says so)
let seq = 0; // the latest loadCommits request; replies to older ones are dropped
let refs: string[] = []; // the Branch dropdown's choices, from the last refs reply
let authors: { me?: string; authors: string[] } = { authors: [] }; // the User dropdown's choices, from the last authors reply

const isHead = (c: Commit) => c.refs.some((r) => r === 'HEAD' || r.startsWith('HEAD -> '));

/** One commit selected, and it is HEAD or reachable from it through the loaded commits' parents. */
function canEdit(): boolean {
  const target = selectedHash();
  const head = commits.find(isHead);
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

/** Go to Parent: the selected commit's first parent hash; undefined for a root, several selected, or a parent the finished log never showed. */
function parentOf(): string | undefined {
  const c = selected.size === 1 ? commits[[...selected][0]!] : undefined;
  const p = c?.parents[0];
  return p && (!done || commits.some((x) => x.hash === p)) ? p : undefined;
}

/** Go to Child: the nearest row above the selected one that has it as a parent; -1 when none is loaded. */
function childOf(): number {
  if (selected.size !== 1) return -1;
  const i = [...selected][0]!;
  for (let k = i - 1; k >= 0; k--) if (commits[k]!.parents.includes(commits[i]!.hash)) return k;
  return -1;
}

function goChild(list: HTMLElement): void {
  select(list, childOf());
}

/** Selects the first parent, loading pages until it shows up. */
function goParent(list: HTMLElement): void {
  const p = parentOf();
  if (!p) return;
  const i = commits.findIndex((c) => c.hash === p);
  if (i >= 0) return select(list, i);
  seeking = p;
  if (!loading) loadMore();
}

/** Opens the message dialog for the selected commit once its details (the full message) are here. */
function editMessage(): void {
  editing = selectedHash();
  if (details && details.hash === editing) showEditor(details);
}

/** A modal dialog with the full message; Save (or Cmd/Ctrl+Enter) posts editMessage, Esc or Cancel closes it. */
function showEditor(d: CommitDetails): void {
  editing = undefined;
  document.querySelector('.edit-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.className = 'edit-dialog';
  dialog.setAttribute('aria-label', 'Edit Commit Message');
  const box = document.createElement('textarea');
  box.className = 'edit-message';
  box.value = d.message;
  box.spellcheck = false;
  const button = (text: string, cls: string) => Object.assign(document.createElement('button'), { textContent: text, className: cls });
  const save = button('Save', 'edit-save');
  const cancel = button('Cancel', 'edit-cancel');
  const update = () => {
    save.disabled = !box.value.trim() || box.value === d.message;
  };
  const apply = () => {
    if (save.disabled) return;
    dialog.close();
    post({ type: 'editMessage', hash: d.hash, message: box.value });
  };
  box.addEventListener('input', update);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      apply();
    }
  });
  save.addEventListener('click', apply);
  cancel.addEventListener('click', () => dialog.close());
  // Esc closes a modal <dialog> natively.
  dialog.addEventListener('close', () => {
    dialog.remove();
    document.querySelector<HTMLElement>('.commits')?.focus();
  });
  const buttons = document.createElement('div');
  buttons.className = 'edit-buttons';
  buttons.append(cancel, save);
  dialog.append(cell('edit-title', `Edit Commit Message — ${d.hash.slice(0, 8)}`), box, buttons);
  update();
  document.body.append(dialog);
  dialog.showModal();
  box.focus();
}

/** Asks for a page of commits with the current filter. */
function load(skip: number, limit: number): void {
  loading = true;
  post({ type: 'loadCommits', skip, limit, seq: ++seq, ...(filtered() ? { filter: layout.filter } : {}) });
}

/** Reloads every loaded commit (at least a page); the skip-0 reply keeps the selection. */
function refresh(): void {
  // ponytail: reloads all loaded rows in one request; fine for tens of thousands, page it if that gets slow.
  load(0, Math.max(PAGE, commits.length));
}

const loadMore = () => load(commits.length, PAGE);

/** Sets the search text (trimmed; empty clears it) and, if it changed, saves it and reloads from the first page. */
function setText(value: string): void {
  const text = value.trim() || undefined;
  if (text === layout.filter?.text) return;
  layout.filter = { ...layout.filter, text };
  applyFilter();
}

const noGraph = () => !!(layout.filter?.text || layout.filter?.authors?.length);

/** Saves the filter, relabels the toolbar and reloads from the first page. The list changes only when the reply arrives (one repaint). */
function applyFilter(): void {
  save();
  updateDropdowns();
  load(0, PAGE);
}

/** The toolbar's search box: runs 300 ms after typing stops, at once on Enter; Escape or its ✕ clears it. */
function searchBox(): HTMLInputElement {
  const box = Object.assign(document.createElement('input'), {
    type: 'search', className: 'search', placeholder: 'Search message or hash', value: layout.filter?.text ?? '', spellcheck: false,
  });
  box.setAttribute('aria-label', 'Search commits');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => {
    clearTimeout(timer);
    setText(box.value);
  };
  box.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(now, 300);
  });
  box.addEventListener('search', now); // Chromium: the ✕ (and Enter, Escape)
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') box.value = '';
    if (e.key === 'Enter' || e.key === 'Escape') now();
  });
  return box;
}

/** A ref's name as shown: `HEAD`, `main`, `origin/main`. */
const shortRef = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, '');

/** Sets one filter field (an empty list clears it), saves and reloads. */
function setFilter(key: 'branches' | 'authors', values: string[]): void {
  layout.filter = { ...layout.filter, [key]: values.length ? values : undefined };
  applyFilter();
}

/**
 * A toolbar dropdown: a button (`label()`), a ✕ that clears it, and a popover with a narrow-as-you-type box above
 * checkboxes for `items()`. Ticking calls `set` with the ticked values in item order. Shared by the Branch and User filters
 * and the Columns menu (`plain`: no narrow box, no ✕).
 */
function dropdown(cls: string, label: () => string, items: () => { value: string; text: string }[], ticked: () => string[], set: (values: string[]) => void, plain = false): HTMLElement {
  const el = document.createElement('span');
  el.className = `dropdown ${cls}`;
  const button = Object.assign(document.createElement('button'), { className: 'dropdown-button' });
  button.setAttribute('aria-haspopup', 'true');
  const clear = Object.assign(document.createElement('button'), { className: 'dropdown-clear', textContent: '✕', title: 'Clear' });
  const pop = Object.assign(document.createElement('div'), { className: 'popover', hidden: true });
  const narrow = Object.assign(document.createElement('input'), { type: 'text', className: 'popover-filter', placeholder: 'Filter', spellcheck: false });
  const list = Object.assign(document.createElement('div'), { className: 'popover-list' });
  narrow.hidden = plain;
  pop.append(narrow, list);
  const renderList = () => {
    const q = narrow.value.trim().toLowerCase();
    const on = new Set(ticked());
    list.replaceChildren(...items().filter((i) => i.text.toLowerCase().includes(q)).map((i) => {
      const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: i.value, checked: on.has(i.value) });
      box.addEventListener('change', () => {
        const now = new Set(ticked());
        if (box.checked) now.add(box.value);
        else now.delete(box.value);
        set([...new Set(items().map((x) => x.value).filter((v) => now.has(v)))]); // Set: User lists my name twice (me, and among the authors)
      });
      const row = Object.assign(document.createElement('label'), { className: 'popover-item', title: i.value });
      row.append(box, i.text);
      return row;
    }));
  };
  const update = () => {
    button.textContent = label();
    clear.hidden = plain || !ticked().length;
    if (!pop.hidden) renderList();
  };
  button.addEventListener('click', () => {
    pop.hidden = !pop.hidden;
    if (pop.hidden) return;
    narrow.value = '';
    renderList();
    (plain ? list.querySelector('input') : narrow)?.focus();
  });
  clear.addEventListener('click', () => set([]));
  narrow.addEventListener('input', renderList);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') pop.hidden = true;
  });
  el.addEventListener('update', update);
  el.append(button, clear, pop);
  update();
  return el;
}

/** Relabels the toolbar dropdowns (after the filter or their choices change). */
const updateDropdowns = () => document.querySelectorAll('.dropdown').forEach((d) => d.dispatchEvent(new Event('update')));

function branchDropdown(): HTMLElement {
  const ticked = () => layout.filter?.branches ?? [];
  return dropdown('branch-filter', () => {
    const b = ticked();
    return b.length === 0 ? 'Branch' : b.length === 1 ? `Branch: ${shortRef(b[0]!)}` : `Branch: ${b.length} selected`;
  }, () => refs.map((r) => ({ value: r, text: shortRef(r) })), ticked, (values) => setFilter('branches', values));
}

function userDropdown(): HTMLElement {
  const ticked = () => layout.filter?.authors ?? [];
  return dropdown('user-filter', () => {
    const a = ticked();
    return a.length === 0 ? 'User' : a.length === 1 ? `User: ${a[0] === authors.me ? 'me' : a[0]}` : `User: ${a.length} selected`;
  }, () => [...(authors.me ? [{ value: authors.me, text: 'me' }] : []), ...authors.authors.map((a) => ({ value: a, text: a }))],
  ticked, (values) => setFilter('authors', values));
}

const COLUMNS = [['graph', 'Graph'], ['author', 'Author'], ['date', 'Date'], ['hash', 'Hash']] as const;

/** Hides the columns the user unticked (`off-<col>` on `.main`), then refits the rest. */
function applyColumns(main: HTMLElement): void {
  for (const [col] of COLUMNS) main.classList.toggle(`off-${col}`, !!layout.hidden?.includes(col));
  const list = main.querySelector<HTMLElement>('.commits');
  if (list) fitColumns(list);
}

/** The toolbar's Columns menu: a checkbox per optional column; Subject always shows. */
function columnChooser(): HTMLElement {
  return dropdown('column-chooser', () => 'Columns', () => COLUMNS.map(([value, text]) => ({ value, text })),
    () => COLUMNS.map(([c]) => c).filter((c) => !layout.hidden?.includes(c)), (shown) => {
      const hidden = COLUMNS.map(([c]) => c).filter((c) => !shown.includes(c));
      layout.hidden = hidden.length ? hidden : undefined;
      save();
      applyColumns(document.querySelector<HTMLElement>('.main')!);
      updateDropdowns();
    }, true);
}

/** Clears every filter and reloads. */
function clearFilters(): void {
  const box = document.querySelector<HTMLInputElement>('.search');
  if (box) box.value = '';
  layout.filter = {};
  applyFilter();
}

/** Renders only the rows in (and just around) the viewport; requests the next page near the end. */
function renderRows(list: HTMLElement): void {
  const rows = list.querySelector<HTMLElement>('.rows')!;
  const first = Math.max(0, Math.floor(list.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(commits.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW_HEIGHT) + OVERSCAN);
  const els: HTMLElement[] = [];
  for (let i = first; i < last; i++) {
    const c = commits[i]!;
    const row = document.createElement('div');
    const head = isHead(c);
    row.className = `row${selected.has(i) ? ' selected' : ''}${head ? ' head' : ''}${c.parents.length > 1 ? ' merge' : ''}`;
    row.dataset.index = String(i);
    row.style.top = `${i * ROW_HEIGHT}px`;
    row.title = c.hash;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(selected.has(i)));
    const title = cell('title', '');
    title.append(cell('subject', c.subject), labels(c.refs));
    const date = cell('date', formatDate(c.authorDate));
    date.title = new Date(c.authorDate).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
    row.append(graphCell(graphRows[i]!, head), title, cell('author', c.authorName), date, cell('hash', c.hash.slice(0, 8)));
    els.push(row);
  }
  if (!commits.length && listFiltered) {
    const link = Object.assign(document.createElement('button'), { className: 'clear-filters', textContent: 'Clear filters' });
    link.addEventListener('click', clearFilters);
    const empty = cell('empty', 'No commits match the filters. ');
    empty.append(link);
    els.push(empty);
  }
  rows.replaceChildren(...els);
  // The header's graph gap matches the top row's graph, so Subject starts where its subject does.
  const graphWidth = `${(graphRows[Math.floor(list.scrollTop / ROW_HEIGHT)]?.width ?? 0) * LANE}px`;
  const headGraph = list.parentElement?.querySelector<HTMLElement>('.head-graph');
  if (headGraph && headGraph.style.width !== graphWidth) {
    headGraph.style.width = graphWidth;
    fitColumns(list);
  }
  if (!loading && !done && last >= commits.length - PREFETCH) loadMore();
}

const range = (a: number, b: number) => Array.from({ length: Math.abs(a - b) + 1 }, (_, k) => Math.min(a, b) + k);

/** Plain: select only i. toggle (Cmd/Ctrl): add/remove i. extend (Shift): anchor..i. */
function select(list: HTMLElement, i: number, mode: 'plain' | 'toggle' | 'extend' = 'plain'): void {
  if (i < 0 || i >= commits.length) return;
  if (mode === 'plain' && selected.size === 1 && selected.has(i)) return;
  editing = undefined; // a dialog still waiting for its details is dropped once the selection changes
  seeking = undefined; // so is a Go to Parent still loading pages
  if (mode === 'extend' && anchor >= 0) selected = new Set(range(anchor, i));
  else if (mode === 'toggle') {
    if (!selected.delete(i)) selected.add(i);
    anchor = i;
  } else {
    selected = new Set([i]);
    anchor = i;
  }
  lead = i;
  // Keep the selected row in view (the virtual-list version of scrollIntoView({block:'nearest'})).
  const top = i * ROW_HEIGHT;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
  renderRows(list);
  showSelection();
}

/** Points the details pane at the selection: details + files for one, count + combined files for several. */
function showSelection(): void {
  const info = document.querySelector<HTMLElement>('.info')!;
  const files = document.querySelector<HTMLElement>('.files')!;
  const hashes = [...selected].sort((a, b) => a - b).map((k) => commits[k]!.hash);
  filesKey = JSON.stringify(hashes.length === 1 ? hashes[0] : hashes);
  if (hashes.length === 1) {
    post({ type: 'commitDetails', hash: hashes[0] });
    post({ type: 'changedFiles', hash: hashes[0] });
    post({ type: 'branchesContaining', hash: hashes[0] });
    return;
  }
  info.replaceChildren(...(hashes.length ? [cell('selection-count', `${hashes.length} commits selected`)] : []));
  files.replaceChildren();
  if (hashes.length) post({ type: 'changedFiles', hash: hashes });
}

/** The row context menu, in Rider's order: Copy, Cherry-Pick (no merges) │ Checkout, Compare with Local (one commit only) │ Reset Current Branch to Here… (one commit), Revert (no merges), Undo Commit… (HEAD only, not a merge or the root) │ Edit Commit Message… (one commit in HEAD) │ New Branch…, New Tag… │ Go to Child / Parent Commit. Inapplicable items are disabled. */
function showMenu(list: HTMLElement, x: number, y: number): void {
  hideMenu();
  const picked = [...selected].sort((a, b) => a - b).map((i) => commits[i]!);
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  const item = (text: string, msg: unknown, disabled = false) => { // msg: posted, or a function to call
    const el = document.createElement('button');
    el.className = 'menu-item';
    el.setAttribute('role', 'menuitem');
    el.textContent = text;
    el.disabled = disabled;
    if (!disabled) {
      el.addEventListener('click', () => {
        hideMenu();
        if (typeof msg === 'function') msg();
        else post(msg);
      });
    }
    return el;
  };
  const separator = () => Object.assign(document.createElement('div'), { className: 'menu-separator', role: 'separator' });
  const hasMerge = picked.some((c) => c.parents.length > 1);
  const hashes = picked.map((c) => c.hash);
  menu.append(item('Copy Revision Number', copyMessage()),
    item(picked.length === 1 ? 'Cherry-Pick' : `Cherry-Pick ${picked.length} Commits`, { type: 'cherryPick', hash: hashes }, hasMerge), separator(),
    item('Checkout', { type: 'checkout', hash: picked[0]!.hash }, picked.length !== 1),
    item('Compare with Local', { type: 'compareWithLocal', hash: picked[0]!.hash }, picked.length !== 1), separator());
  menu.append(item('Reset Current Branch to Here…', { type: 'reset', hash: picked[0]!.hash }, picked.length !== 1),
    item(picked.length === 1 ? 'Revert Commit' : `Revert ${picked.length} Commits`,
    { type: 'revert', hash: hashes }, hasMerge),
    item('Undo Commit…', { type: 'undoCommit', hash: picked[0]!.hash }, !(picked.length === 1 && isHead(picked[0]!) && picked[0]!.parents.length === 1)), separator(),
    item('Edit Commit Message…', editMessage, !canEdit()), separator(),
    item('New Branch…', { type: 'newBranch', hash: picked[0]!.hash }, picked.length !== 1),
    item('New Tag…', { type: 'newTag', hash: picked[0]!.hash }, picked.length !== 1), separator(),
    item('Go to Child Commit', () => { list.focus(); goChild(list); }, childOf() < 0), // focus back: ←/→ go on from there
    item('Go to Parent Commit', () => { list.focus(); goParent(list); }, !parentOf()));
  document.body.append(menu);
  menu.querySelector<HTMLElement>('.menu-item:not(:disabled)')?.focus();
}
/** Copy the selected hashes, list order (newest first). */
const copyMessage = () => ({ type: 'copyRevision', hash: [...selected].sort((a, b) => a - b).map((i) => commits[i]!.hash) });
const hideMenu = () => document.querySelector('.menu')?.remove();

const selectedHash = () => (selected.size === 1 ? commits[[...selected][0]!]?.hash : undefined);

function field(label: string, value: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'field';
  el.append(cell('label', label), cell(`value ${label.toLowerCase()}-value`, value));
  return el;
}

/** The banner above a combined list: the different-branches error, or the skipped-commits warning. */
function banner(gap = 0, error?: string): HTMLElement[] {
  if (error) return [cell('banner banner-error', error)];
  if (gap) return [cell('banner banner-gap', `Selection isn't contiguous: changes from ${gap} commits in between are included.`)];
  return [];
}

function renderFiles(el: HTMLElement, hash: string | string[], files: ChangedFile[], gap?: number, error?: string): void {
  el.replaceChildren(...banner(gap, error), ...treeRows(fileTree(files), hash, 0));
}

/** Tree rows, indented by depth: a folder is a header (twisty, name, file count) above its children; all start expanded. */
function treeRows(nodes: TreeNode[], hash: string | string[], depth: number): HTMLElement[] {
  return nodes.map((n) => {
    if (n.kind === 'file') return fileRow(n.file, n.name, hash, depth);
    const group = document.createElement('div');
    group.className = 'folder-group';
    const head = document.createElement('div');
    head.className = 'folder';
    head.tabIndex = 0;
    head.title = n.path;
    head.style.paddingLeft = `${depth * 16}px`;
    head.setAttribute('aria-expanded', 'true');
    head.append(cell('twisty', '▾'), cell('folder-name', n.name), cell('count', String(n.count)));
    const toggle = () => head.setAttribute('aria-expanded', String(!group.classList.toggle('collapsed')));
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') toggle();
    });
    const children = document.createElement('div');
    children.className = 'folder-children';
    children.append(...treeRows(n.children, hash, depth + 1));
    group.append(head, children);
    return group;
  });
}

function fileRow(f: ChangedFile, name: string, hash: string | string[], depth: number): HTMLElement {
  const row = document.createElement('div');
  row.className = 'file';
  row.tabIndex = 0;
  row.title = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
  row.style.paddingLeft = `${depth * 16 + 14}px`; // + twisty width: names line up with folder names
  row.append(cell(`status status-${f.status}`, f.status), cell('path', name));
  if (f.binary) {
    row.append(cell('binary', 'Binary file changed'));
    return row;
  }
  // Combined lists: the file carries base/target and the extension diffs those; hash is then just the newest commit.
  const open = (preview: boolean) => post({ type: 'openDiff', hash: typeof hash === 'string' ? hash : hash[0], file: f, preview });
  row.addEventListener('click', () => open(true));
  row.addEventListener('dblclick', () => open(false));
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open(true);
  });
  return row;
}

/** "In N branches" plus a Hide/Show toggle for the names; empty until the reply for the shown commit arrives. */
function renderBranches(el: HTMLElement, hash: string): void {
  if (branches?.hash !== hash) {
    el.replaceChildren();
    return;
  }
  const n = branches.names.length;
  el.replaceChildren(cell('branch-count', `In ${n} ${n === 1 ? 'branch' : 'branches'}`));
  if (!n) return;
  const toggle = document.createElement('button');
  toggle.className = 'branches-toggle';
  toggle.textContent = showBranches ? 'Hide' : 'Show';
  toggle.addEventListener('click', () => {
    showBranches = !showBranches;
    renderBranches(el, hash);
  });
  el.append(toggle);
  if (showBranches) el.append(cell('branch-list', branches.names.join(', ')));
}

function renderDetails(pane: HTMLElement, d: CommitDetails): void {
  const cut = d.message.indexOf('\n\n');
  const body = document.createElement('pre');
  body.className = 'message-body';
  body.textContent = cut < 0 ? '' : d.message.slice(cut + 2);
  const date = new Date(d.authorDate);
  const when = `${date.toLocaleDateString()} at ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  // Labels: the same icons as the row, each with its full name (the pane has room for all of them).
  const refs = cell('detail-refs', '');
  refs.append(...parseRefs(commits[[...selected][0]!]?.refs ?? []).map((r) => {
    const label = cell('detail-ref', '');
    label.append(refIcon(r.kind), cell('ref-name', r.name));
    return label;
  }));
  const inBranches = document.createElement('div');
  inBranches.className = 'in-branches';
  renderBranches(inBranches, d.hash);
  const hash = field('Hash', d.hash);
  const copy = document.createElement('button');
  copy.className = 'copy';
  copy.textContent = 'Copy';
  copy.title = 'Copy full hash';
  copy.addEventListener('click', () => post({ type: 'copy', text: d.hash }));
  hash.append(copy);
  pane.replaceChildren(
    cell('message-subject', cut < 0 ? d.message : d.message.slice(0, cut)),
    body,
    cell('commit-line', `${d.hash.slice(0, 8)} ${d.authorName} <${d.authorEmail}> on ${when}`),
    refs,
    inBranches,
    field('Parents', d.parents.join(' ') || '(none)'),
    hash,
  );
}

export function render(root: HTMLElement, msg: Message): void {
  if (msg.type === 'error') {
    // The text comes from src/core: a plain state message, or git's error text for kind 'git'.
    root.replaceChildren(cell(`message state-${msg.kind}`, msg.message));
    return;
  }
  if (msg.type === 'changedFiles') {
    const el = root.querySelector<HTMLElement>('.files');
    if (el && JSON.stringify(msg.hash) === filesKey) renderFiles(el, msg.hash, msg.files, msg.gap, msg.error);
    return;
  }
  if (msg.type === 'details') {
    const pane = root.querySelector<HTMLElement>('.info');
    // Ignore late replies for a commit that is no longer selected.
    if (!pane || msg.details.hash !== selectedHash()) return;
    details = msg.details;
    renderDetails(pane, msg.details);
    if (editing === msg.details.hash) showEditor(msg.details);
    return;
  }
  if (msg.type === 'branches') {
    // Ignore late replies for a commit that is no longer selected.
    if (msg.hash !== selectedHash()) return;
    branches = { hash: msg.hash, names: msg.branches };
    const el = root.querySelector<HTMLElement>('.in-branches');
    if (el) renderBranches(el, msg.hash);
    return;
  }
  if (msg.type === 'sequencerError') {
    sequencerError = msg.message;
    renderNotice(root);
    return;
  }
  if (msg.type === 'refresh') {
    keepNotice ||= msg.external === true;
    refresh();
    return;
  }
  if (msg.type === 'edited') {
    renamed = { from: msg.hash, to: msg.newHash };
    refresh();
    return;
  }
  if (msg.type === 'refs') {
    refs = msg.refs;
    // A saved branch that no longer exists is dropped silently.
    const branches = layout.filter?.branches;
    const kept = branches?.filter((b) => refs.includes(b));
    if (branches && kept!.length < branches.length) setFilter('branches', kept!);
    else updateDropdowns();
    return;
  }
  if (msg.type === 'authors') {
    authors = msg;
    // A saved author no longer in the history is dropped silently (me stays: it's listed even before my first commit).
    const saved = layout.filter?.authors;
    const kept = saved?.filter((a) => a === msg.me || msg.authors.includes(a));
    if (saved && kept!.length < saved.length) setFilter('authors', kept!);
    else updateDropdowns();
    return;
  }
  if (msg.seq !== undefined && msg.seq < seq) return; // a reply to a request since replaced (e.g. an older search)
  loading = false;
  done = msg.commits.length < (msg.limit ?? PAGE);
  const existing = root.querySelector<HTMLElement>('.commits');
  if (msg.skip > 0) {
    // Next page: append if it continues the list we have; drop anything else (e.g. a page for an old list).
    if (!existing || msg.skip !== commits.length) return;
    commits = commits.concat(msg.commits);
    const g = graph(msg.commits, lanes);
    graphRows = graphRows.concat(g.rows);
    lanes = g.state;
    existing.querySelector<HTMLElement>('.spacer')!.style.height = `${commits.length * ROW_HEIGHT}px`;
    renderRows(existing);
    if (seeking) {
      const i = commits.findIndex((c) => c.hash === seeking);
      if (i >= 0) select(existing, i);
      else if (done) seeking = undefined;
      else if (!loading) loadMore(); // renderRows may have asked already
    }
    return;
  }
  seeking = undefined; // a first page replaces the list; the user can press → again
  // A refresh (or any first page): keep the selected commits that are still in the list, by hash.
  // An edited commit is kept selected under its new hash.
  const rename = (h: string) => (h === renamed?.from ? renamed.to : h);
  const before = [...selected].map((i) => rename(commits[i]!.hash));
  const hashAt = (i: number) => rename(commits[i]?.hash ?? '');
  const wasRenamed = renamed !== undefined;
  renamed = undefined;
  const [anchorHash, leadHash] = [hashAt(anchor), hashAt(lead)];
  commits = msg.commits;
  ({ rows: graphRows, state: lanes } = graph(commits));
  const index = new Map(commits.map((c, i) => [c.hash, i]));
  selected = new Set(before.flatMap((h) => (index.has(h) ? [index.get(h)!] : [])));
  anchor = index.get(anchorHash) ?? -1;
  lead = index.get(leadHash) ?? -1;
  stopped = msg.stopped;
  if (!keepNotice) sequencerError = undefined;
  keepNotice = false;
  const list = existing ?? build(root);
  // Every list-level change for a filter lands here, with the rows, so a filter change repaints once.
  listFiltered = filtered();
  list.parentElement!.classList.toggle('no-graph', noGraph()); // a text- or user-filtered list's commits aren't connected; a branch filter keeps the graph
  renderNotice(root);
  list.querySelector<HTMLElement>('.spacer')!.style.height = `${commits.length * ROW_HEIGHT}px`;
  renderRows(list);
  fitColumns(list); // the graph gap may have appeared or gone
  // Same commits still selected: the pane already shows them. Otherwise point it at what's left (or clear it).
  if (selected.size !== before.length || !existing || wasRenamed) showSelection();
}

/** Above the list: a refused revert/cherry-pick's reason, and the stopped-sequence banner with Continue and Abort. */
function renderNotice(root: HTMLElement): void {
  const el = root.querySelector<HTMLElement>('.notice');
  if (!el) return;
  el.replaceChildren(...(sequencerError ? [cell('banner banner-error sequencer-error', sequencerError)] : []));
  if (!stopped) return;
  const op = stopped.op === 'revert' ? 'Revert' : 'Cherry-pick';
  const banner = cell('banner sequencer-banner', `${op} stopped at ${stopped.at.slice(0, 8)}: resolve the conflicts, then Continue or Abort`);
  for (const [label, type] of [['Continue', 'sequencerContinue'], ['Abort', 'sequencerAbort']] as const) {
    const button = document.createElement('button');
    button.className = `banner-button ${type}`;
    button.textContent = label;
    button.addEventListener('click', () => post({ type }));
    banner.append(button);
  }
  el.append(banner);
}

const COLUMN_MIN = 40; // px
export const SUBJECT_MIN = 200; // px, the subject column (subject + labels)

/** Hides author, then date (of those the user left ticked), while the subject would be narrower than SUBJECT_MIN; keeps the header clear of the list's scrollbar. */
function fitColumns(list: HTMLElement): void {
  const main = list.parentElement!;
  const header = main.querySelector<HTMLElement>('.list-header')!;
  header.style.paddingRight = `${16 + list.offsetWidth - list.clientWidth}px`;
  const subject = header.querySelector<HTMLElement>('.head-subject')!;
  main.classList.remove('hide-author', 'hide-date');
  for (const col of ['author', 'date'] as const) {
    if (layout.hidden?.includes(col)) continue; // already hidden by choice: narrowing hides the next ticked one
    if (subject.getBoundingClientRect().width < SUBJECT_MIN) main.classList.add(`hide-${col}`);
  }
}

/** The header above the list: Subject, then Author, Date and Hash, each with a draggable left border (double-click resets). */
function listHeader(main: HTMLElement, list: HTMLElement): HTMLElement {
  const header = document.createElement('div');
  header.className = 'list-header';
  const subject = cell('head-subject', 'Subject');
  header.append(cell('head-graph', ''), subject);
  const apply = (col: Exclude<Column, 'graph'>) => {
    const w = layout.columns?.[col];
    if (w) main.style.setProperty(`--col-${col}`, `${w}px`);
    else main.style.removeProperty(`--col-${col}`);
  };
  for (const [col, label] of [['author', 'Author'], ['date', 'Date'], ['hash', 'Hash']] as const) {
    const head = document.createElement('div');
    head.className = `head-${col}`;
    const border = splitter('vertical', (e) => {
      // The border sits mid-gap, 6px left of the column. Right of the column is fixed, so the subject gives or takes what the column does; it keeps SUBJECT_MIN.
      const box = head.getBoundingClientRect();
      const max = box.width + subject.getBoundingClientRect().width - SUBJECT_MIN;
      (layout.columns ??= {})[col] = Math.round(Math.max(COLUMN_MIN, Math.min(max, box.right - e.clientX - 6)));
      apply(col);
      fitColumns(list);
    }, save);
    border.className = 'col-border';
    border.title = 'Drag to resize; double-click to reset';
    border.addEventListener('dblclick', () => {
      delete layout.columns?.[col];
      apply(col);
      fitColumns(list);
      save();
    });
    head.append(cell('head-label', label), border);
    header.append(head);
    apply(col);
  }
  return header;
}

/** Builds the list, the refresh button and the details pane. */
function build(root: HTMLElement): HTMLElement {
  const list = document.createElement('div');
  list.className = 'commits';
  list.tabIndex = 0;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Commits');
  // ponytail: one tall spacer gives the scrollbar its full height; fine up to Chromium's ~33M px max (~1.5M rows).
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  const rows = document.createElement('div');
  rows.className = 'rows';
  list.append(spacer, rows);
  list.addEventListener('scroll', () => renderRows(list));
  list.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.row');
    if (row) select(list, Number(row.dataset.index), e.shiftKey ? 'extend' : e.ctrlKey || e.metaKey ? 'toggle' : 'plain');
  });
  list.addEventListener('contextmenu', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.row');
    if (!row) return;
    e.preventDefault();
    const i = Number(row.dataset.index);
    if (!selected.has(i)) select(list, i);
    showMenu(list, e.clientX, e.clientY);
  });
  list.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 'c' && (e.ctrlKey || e.metaKey) && selected.size) {
      e.preventDefault();
      post(copyMessage());
      return;
    }
    if (e.key === 'F2') {
      e.preventDefault();
      if (canEdit()) editMessage();
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      if (e.key === 'ArrowLeft') goChild(list);
      else goParent(list);
      return;
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    select(list, lead < 0 ? 0 : lead + step, e.shiftKey && lead >= 0 ? 'extend' : 'plain');
  });
  const pane = document.createElement('div');
  pane.className = 'details';
  const info = document.createElement('div');
  info.className = 'info';
  const files = document.createElement('div');
  files.className = 'files';
  if (layout.paneWidth) pane.style.width = `${layout.paneWidth}px`;
  if (layout.filesHeight) files.style.height = `${layout.filesHeight}px`;
  // Files on top, details below; CSS max-width/max-height keep a saved size inside a smaller window.
  pane.append(files, splitter('horizontal', (e) => {
    layout.filesHeight = Math.max(40, Math.round(e.clientY - pane.getBoundingClientRect().top));
    files.style.height = `${layout.filesHeight}px`;
  }, save), info);
  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';
  const button = document.createElement('button');
  button.className = 'refresh';
  button.textContent = '↻ Refresh';
  button.title = 'Reload the history';
  button.addEventListener('click', refresh);
  toolbar.append(searchBox(), branchDropdown(), userDropdown(), button, columnChooser());
  const main = document.createElement('div');
  main.className = 'main';
  const notice = document.createElement('div');
  notice.className = 'notice';
  main.append(toolbar, notice, listHeader(main, list), list);
  applyColumns(main);
  new ResizeObserver(() => fitColumns(list)).observe(list);
  root.replaceChildren(main, splitter('vertical', (e) => {
    layout.paneWidth = Math.max(150, Math.round(root.getBoundingClientRect().right - e.clientX));
    pane.style.width = `${layout.paneWidth}px`;
  }, save), pane);
  return list;
}

/** A draggable bar: calls move while the pointer drags it, done when released. */
function splitter(orientation: 'vertical' | 'horizontal', move: (e: PointerEvent) => void, done: () => void): HTMLElement {
  const el = document.createElement('div');
  el.className = `splitter splitter-${orientation}`;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', orientation);
  // ponytail: mouse only; add arrow-key resizing if keyboard users need it.
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', () => {
      el.removeEventListener('pointermove', move);
      done();
    }, { once: true });
  });
  return el;
}

const app = document.getElementById('app');
if (app) {
  window.addEventListener('message', (e: MessageEvent<Message>) => render(app, e.data));
  window.addEventListener('mousedown', (e) => {
    if (!(e.target as HTMLElement).closest('.menu')) hideMenu();
    const open = (e.target as HTMLElement).closest('.dropdown');
    document.querySelectorAll<HTMLElement>('.popover').forEach((p) => {
      if (p.parentElement !== open) p.hidden = true;
    });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideMenu();
  });
  window.addEventListener('resize', () => {
    const list = app.querySelector<HTMLElement>('.commits');
    if (list) renderRows(list);
  });
  load(0, PAGE);
}
