import type { ChangedFile, CommitDetails, Ref } from '../core/git';
import type { ToExtension, ToWebview } from '../core/protocol';
import { fileTree, type TreeNode } from '../core/fileTree';
import type { GraphRow } from '../core/graph';
import { fileIcon, folderIcon } from './fileIcon';
import { atHead, createHistoryModel, type HistoryView, type Intent, type Layout, type Pane } from './historyModel';

// main.ts only renders the model's view() and maps DOM events to its intents; the model holds all state.
declare function acquireVsCodeApi(): { postMessage(msg: ToExtension): void; getState?(): Layout | undefined; setState?(s: Layout): void };
// Standalone (browser/Playwright) there is no VS Code API; tests post messages directly.
const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : undefined;
const model = createHistoryModel(vscode?.getState?.() ?? {});
const view = () => model.view();
/** Posts what the model asks for, stores the layout and repaints. */
function dispatch({ posts }: { posts: ToExtension[] }): void {
  for (const m of posts) vscode?.postMessage(m);
  vscode?.setState?.(view().layout);
  const app = document.getElementById('app');
  if (app) paint(app);
}
const act = (intent: Intent) => dispatch(model.act(intent));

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

/** The labels to draw: the current branch is preceded by a HEAD marker. */
const withHead = (refs: Ref[]) => refs.flatMap((r) => (r.current ? [{ kind: 'head' as const, name: 'HEAD' }, r] : [r]));

const SVG = 'http://www.w3.org/2000/svg';
function refIcon(kind: Ref['kind']): Element {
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
function labels(refs: Ref[]): HTMLElement {
  const parsed = withHead(refs);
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
    if (l.broken) path.setAttribute('stroke-dasharray', '3 2'); // hidden commits in between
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

const OVERSCAN = 10; // rows rendered above and below the viewport

/** True when `deps` differ from those `el` was last rendered with (kept on the element), and records them: skips repainting what didn't change. */
function changed(el: Element, ...deps: unknown[]): boolean {
  const e = el as Element & { deps?: unknown[] };
  if (e.deps?.length === deps.length && e.deps.every((d, i) => d === deps[i])) return false;
  e.deps = deps;
  return true;
}

/** A modal dialog with the full message; Save (or Cmd/Ctrl+Enter) posts editMessage, Esc or Cancel closes it. */
function showEditor(d: CommitDetails): void {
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
    act({ type: 'saveMessage', hash: d.hash, message: box.value });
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

/** The toolbar's search box: runs 300 ms after typing stops, at once on Enter; Escape or its ✕ clears it. A trimmed, unchanged text does nothing. */
function searchBox(): HTMLInputElement {
  const box = Object.assign(document.createElement('input'), {
    type: 'search', className: 'search', placeholder: 'Search message or hash', value: view().filter.text ?? '', spellcheck: false,
  });
  box.setAttribute('aria-label', 'Search commits');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const now = () => {
    clearTimeout(timer);
    const text = box.value.trim() || undefined;
    if (text !== view().filter.text) act({ type: 'filter', filter: { ...view().filter, text } });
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

/** Sets one filter field (an empty list clears it) and reloads. */
const setFilter = (key: 'branches' | 'authors', values: string[]) => act({ type: 'filter', filter: { ...view().filter, [key]: values.length ? values : undefined } });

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
  const ticked = () => view().filter.branches ?? [];
  return dropdown('branch-filter', () => {
    const b = ticked();
    return b.length === 0 ? 'Branch' : b.length === 1 ? `Branch: ${view().refs.find((r) => r.full === b[0])?.name ?? b[0]}` : `Branch: ${b.length} selected`;
  }, () => view().refs.map((r) => ({ value: r.full, text: r.name })), ticked, (values) => setFilter('branches', values));
}

function userDropdown(): HTMLElement {
  const ticked = () => view().filter.authors ?? [];
  return dropdown('user-filter', () => {
    const a = ticked();
    return a.length === 0 ? 'User' : a.length === 1 ? `User: ${a[0] === view().authors.me ? 'me' : a[0]}` : `User: ${a.length} selected`;
  }, () => {
    const { me, authors } = view().authors;
    return [...(me ? [{ value: me, text: 'me' }] : []), ...authors.map((a) => ({ value: a, text: a }))];
  }, ticked, (values) => setFilter('authors', values));
}

const COLUMNS = [['graph', 'Graph'], ['author', 'Author'], ['date', 'Date'], ['hash', 'Hash']] as const;

/** The layout's sizes and column choices: `off-<col>` on `.main` hides the columns the user unticked. */
function applyLayout(root: HTMLElement, main: HTMLElement): void {
  const l = view().layout;
  for (const [col] of COLUMNS) main.classList.toggle(`off-${col}`, !!l.hidden?.includes(col));
  for (const col of ['author', 'date', 'hash'] as const) {
    const w = l.columns?.[col];
    if (w) main.style.setProperty(`--col-${col}`, `${w}px`);
    else main.style.removeProperty(`--col-${col}`);
  }
  if (l.paneWidth) root.querySelector<HTMLElement>('.details')!.style.width = `${l.paneWidth}px`;
  if (l.filesHeight) root.querySelector<HTMLElement>('.files')!.style.height = `${l.filesHeight}px`;
}

/** The toolbar's Columns menu: a checkbox per optional column; Subject always shows. */
function columnChooser(): HTMLElement {
  return dropdown('column-chooser', () => 'Columns', () => COLUMNS.map(([value, text]) => ({ value, text })),
    () => COLUMNS.map(([c]) => c).filter((c) => !view().layout.hidden?.includes(c)), (shown) => {
      const hidden = COLUMNS.map(([c]) => c).filter((c) => !shown.includes(c));
      act({ type: 'layout', layout: { hidden: hidden.length ? hidden : undefined } });
    }, true);
}

/** Clears every filter and reloads. */
function clearFilters(): void {
  const box = document.querySelector<HTMLInputElement>('.search');
  if (box) box.value = '';
  act({ type: 'filter', filter: {} });
}

/** Renders only the rows in (and just around) the viewport, and tells the model which (it asks for the next page near the end). */
function renderRows(list: HTMLElement): void {
  const v = view();
  const rows = list.querySelector<HTMLElement>('.rows')!;
  const first = Math.max(0, Math.floor(list.scrollTop / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(v.commits.length, Math.ceil((list.scrollTop + list.clientHeight) / ROW_HEIGHT) + OVERSCAN);
  const els: HTMLElement[] = [];
  for (let i = first; i < last; i++) {
    const c = v.commits[i]!;
    const row = document.createElement('div');
    const head = atHead(c);
    const on = v.selected.has(i);
    row.className = `row${on ? ' selected' : ''}${head ? ' head' : ''}${c.parents.length > 1 ? ' merge' : ''}`;
    row.dataset.index = String(i);
    row.style.top = `${i * ROW_HEIGHT}px`;
    row.title = c.hash;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(on));
    const title = cell('title', '');
    title.append(cell('subject', c.subject), labels(c.refs));
    const date = cell('date', formatDate(c.authorDate));
    date.title = new Date(c.authorDate).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
    row.append(graphCell(v.graphRows[i]!, head), title, cell('author', c.authorName), date, cell('hash', c.hash.slice(0, 8)));
    els.push(row);
  }
  if (!v.commits.length && v.listFiltered) {
    const link = Object.assign(document.createElement('button'), { className: 'clear-filters', textContent: 'Clear filters' });
    link.addEventListener('click', clearFilters);
    const empty = cell('empty', 'No commits match the filters. ');
    empty.append(link);
    els.push(empty);
  }
  rows.replaceChildren(...els);
  // The header's graph gap matches the top row's graph, so Subject starts where its subject does.
  const graphWidth = `${(v.graphRows[Math.floor(list.scrollTop / ROW_HEIGHT)]?.width ?? 0) * LANE}px`;
  const headGraph = list.parentElement?.querySelector<HTMLElement>('.head-graph');
  if (headGraph && headGraph.style.width !== graphWidth) {
    headGraph.style.width = graphWidth;
    fitColumns(list);
  }
  // Only a page request can come back, and nothing shows it: post it without repainting.
  for (const m of model.act({ type: 'visible', first, last }).posts) vscode?.postMessage(m);
}

/** The row context menu, built from the model's items; separators between groups, inapplicable items disabled. */
function showMenu(list: HTMLElement, x: number, y: number): void {
  hideMenu();
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.append(...view().menu.map((m) => {
    if (m === 'separator') return Object.assign(document.createElement('div'), { className: 'menu-separator', role: 'separator' });
    const el = document.createElement('button');
    el.className = 'menu-item';
    el.setAttribute('role', 'menuitem');
    el.textContent = m.label;
    el.disabled = !m.enabled;
    if (m.enabled) {
      el.addEventListener('click', () => {
        hideMenu();
        if (m.command === 'child' || m.command === 'parent') list.focus(); // focus back: ←/→ go on from there
        act({ type: 'command', command: m.command });
      });
    }
    return el;
  }));
  document.body.append(menu);
  menu.querySelector<HTMLElement>('.menu-item:not(:disabled)')?.focus();
}
const hideMenu = () => document.querySelector('.menu')?.remove();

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

/** VS Code puts these classes on body and changes them when the theme changes. */
const isLight = () => document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
function iconImg(name: string): HTMLImageElement {
  const img = document.createElement('img');
  img.className = 'icon';
  img.alt = '';
  img.src = `material-icons/${name}.svg`;
  return img;
}
// A theme switch re-renders the files pane, so icons pick their light or dark variants.
new MutationObserver(() => {
  const files = document.querySelector<HTMLElement>('.files');
  if (files) renderFiles(files, view().files);
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

function renderFiles(el: HTMLElement, f: HistoryView['files']): void {
  el.replaceChildren(...(f ? [...banner(f.gap, f.error), ...treeRows(fileTree(f.files), 0)] : []));
}

/** Tree rows, indented by depth: a folder is a header (twisty, name, file count) above its children; all start expanded. */
function treeRows(nodes: TreeNode[], depth: number): HTMLElement[] {
  return nodes.map((n) => {
    if (n.kind === 'file') return fileRow(n.file, n.name, depth);
    const group = document.createElement('div');
    group.className = 'folder-group';
    const head = document.createElement('div');
    head.className = 'folder';
    head.tabIndex = 0;
    head.title = n.path;
    head.style.paddingLeft = `${depth * 16}px`;
    head.setAttribute('aria-expanded', 'true');
    const icon = iconImg(folderIcon(n.name, true, isLight()));
    head.append(cell('twisty', '▾'), icon, cell('folder-name', n.name), cell('count', String(n.count)));
    const toggle = () => {
      const open = !group.classList.toggle('collapsed');
      head.setAttribute('aria-expanded', String(open));
      icon.src = `material-icons/${folderIcon(n.name, open, isLight())}.svg`;
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') toggle();
    });
    const children = document.createElement('div');
    children.className = 'folder-children';
    children.append(...treeRows(n.children, depth + 1));
    group.append(head, children);
    return group;
  });
}

const statusWords: Record<string, string> = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed' };

function fileRow(f: ChangedFile, name: string, depth: number): HTMLElement {
  const row = document.createElement('div');
  row.className = 'file';
  row.tabIndex = 0;
  row.title = `${statusWords[f.status] ?? f.status}: ${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}`;
  row.setAttribute('aria-label', row.title);
  row.style.paddingLeft = `${depth * 16 + 14}px`; // + twisty width: icons and names line up with folders'
  row.append(iconImg(fileIcon(f.path.split('/').at(-1)!, isLight())), cell(`path status-${f.status}`, name));
  if (f.binary) {
    row.append(cell('binary', 'Binary file changed'));
    return row;
  }
  const open = (preview: boolean) => act({ type: 'openDiff', file: f, preview });
  row.addEventListener('click', () => open(true));
  row.addEventListener('dblclick', () => open(false));
  row.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open(true);
  });
  return row;
}

type DetailsPane = Extract<Pane, { kind: 'details' }>;

/** "In N branches" plus a Hide/Show toggle for the names; empty until the reply for the shown commit arrives. */
function renderBranches(el: HTMLElement, p: DetailsPane): void {
  const b = p.branches;
  if (!b) return;
  if (b.error) {
    el.replaceChildren(cell('banner banner-error pane-error', b.error));
    return;
  }
  const n = b.names.length;
  el.replaceChildren(cell('branch-count', `In ${n} ${n === 1 ? 'branch' : 'branches'}`));
  if (!n) return;
  const toggle = document.createElement('button');
  toggle.className = 'branches-toggle';
  toggle.textContent = p.showBranches ? 'Hide' : 'Show';
  toggle.addEventListener('click', () => act({ type: 'toggleBranches' }));
  el.append(toggle);
  if (p.showBranches) el.append(cell('branch-list', b.names.join(', ')));
}

function renderPane(info: HTMLElement, p: Pane): void {
  if (p.kind === 'empty') info.replaceChildren();
  else if (p.kind === 'count') info.replaceChildren(cell('selection-count', `${p.n} commits selected`));
  else if (p.kind === 'error') info.replaceChildren(cell('banner banner-error pane-error', p.message));
  else renderDetails(info, p);
}

function renderDetails(pane: HTMLElement, p: DetailsPane): void {
  const d = p.details;
  const cut = d.message.indexOf('\n\n');
  const body = document.createElement('pre');
  body.className = 'message-body';
  body.textContent = cut < 0 ? '' : d.message.slice(cut + 2);
  const date = new Date(d.authorDate);
  const when = `${date.toLocaleDateString()} at ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  // Labels: the same icons as the row, each with its full name (the pane has room for all of them).
  const refs = cell('detail-refs', '');
  refs.append(...withHead(p.refs).map((r) => {
    const label = cell('detail-ref', '');
    label.append(refIcon(r.kind), cell('ref-name', r.name));
    return label;
  }));
  const inBranches = document.createElement('div');
  inBranches.className = 'in-branches';
  renderBranches(inBranches, p);
  const hash = field('Hash', d.hash);
  const copy = document.createElement('button');
  copy.className = 'copy';
  copy.textContent = 'Copy';
  copy.title = 'Copy full hash';
  copy.addEventListener('click', () => act({ type: 'copyHash' }));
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

/** Draws view(): each part only when what it shows changed (rows always: they follow the scroll position). */
function paint(root: HTMLElement): void {
  const v = view();
  if (v.error) {
    // The text comes from src/core: a plain state message, or git's error text for kind 'git'.
    if (changed(root, v.error)) root.replaceChildren(cell(`message state-${v.error.kind}`, v.error.message));
    return;
  }
  if (!v.ready) return;
  const list = root.querySelector<HTMLElement>('.commits') ?? build(root);
  const main = list.parentElement!;
  // Every list-level change for a filter lands in one paint, with the rows, so a filter change repaints once.
  const notice = main.querySelector<HTMLElement>('.notice')!;
  if (changed(notice, v.refusal, v.stopped)) renderNotice(notice, v);
  if (changed(main.querySelector('.toolbar')!, v.filter, v.refs, v.authors, v.layout.hidden)) updateDropdowns();
  applyLayout(root, main);
  list.querySelector<HTMLElement>('.spacer')!.style.height = `${v.commits.length * ROW_HEIGHT}px`;
  if (v.reveal && changed(list, v.reveal)) {
    // Keep the selected row in view (the virtual-list version of scrollIntoView({block:'nearest'})).
    const top = v.reveal.index * ROW_HEIGHT;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top + ROW_HEIGHT - list.clientHeight;
  }
  renderRows(list);
  fitColumns(list); // the graph gap may have appeared or gone
  const info = root.querySelector<HTMLElement>('.info')!;
  if (changed(info, v.pane)) renderPane(info, v.pane);
  const files = root.querySelector<HTMLElement>('.files')!;
  if (changed(files, v.files)) renderFiles(files, v.files);
  if (v.editor && changed(document.body, v.editor)) showEditor(v.editor.details);
}

/** Above the list: a refused operation's reason, and the stopped-sequence banner with Continue and Abort. */
function renderNotice(el: HTMLElement, v: HistoryView): void {
  el.replaceChildren(...(v.refusal ? [cell('banner banner-error refusal', v.refusal)] : []));
  if (!v.stopped) return;
  const op = v.stopped.op === 'revert' ? 'Revert' : 'Cherry-pick';
  const banner = cell('banner sequencer-banner', `${op} stopped at ${v.stopped.at.slice(0, 8)}: resolve the conflicts, then Continue or Abort`);
  for (const [label, type, intent] of [['Continue', 'sequencerContinue', 'continue'], ['Abort', 'sequencerAbort', 'abort']] as const) {
    const button = document.createElement('button');
    button.className = `banner-button ${type}`;
    button.textContent = label;
    button.addEventListener('click', () => act({ type: intent }));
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
    if (view().layout.hidden?.includes(col)) continue; // already hidden by choice: narrowing hides the next ticked one
    if (subject.getBoundingClientRect().width < SUBJECT_MIN) main.classList.add(`hide-${col}`);
  }
}

/** The header above the list: Subject, then Author, Date and Hash, each with a draggable left border (double-click resets). */
function listHeader(): HTMLElement {
  const header = document.createElement('div');
  header.className = 'list-header';
  const subject = cell('head-subject', 'Subject');
  header.append(cell('head-graph', ''), subject);
  for (const [col, label] of [['author', 'Author'], ['date', 'Date'], ['hash', 'Hash']] as const) {
    const head = document.createElement('div');
    head.className = `head-${col}`;
    const border = splitter('vertical', (e) => {
      // The border sits mid-gap, 6px left of the column. Right of the column is fixed, so the subject gives or takes what the column does; it keeps SUBJECT_MIN.
      const box = head.getBoundingClientRect();
      const max = box.width + subject.getBoundingClientRect().width - SUBJECT_MIN;
      const width = Math.round(Math.max(COLUMN_MIN, Math.min(max, box.right - e.clientX - 6)));
      act({ type: 'layout', layout: { columns: { ...view().layout.columns, [col]: width } } });
    });
    border.className = 'col-border';
    border.title = 'Drag to resize; double-click to reset';
    border.addEventListener('dblclick', () => {
      const columns = { ...view().layout.columns };
      delete columns[col];
      act({ type: 'layout', layout: { columns } });
    });
    head.append(cell('head-label', label), border);
    header.append(head);
  }
  return header;
}

/** Builds the list, the toolbar and the details pane. */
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
  const rowAt = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>('.row');
  list.addEventListener('click', (e) => {
    const row = rowAt(e);
    if (row) act({ type: 'select', index: Number(row.dataset.index), shift: e.shiftKey, meta: e.ctrlKey || e.metaKey });
  });
  list.addEventListener('contextmenu', (e) => {
    const row = rowAt(e);
    if (!row) return;
    e.preventDefault();
    act({ type: 'menu', index: Number(row.dataset.index) });
    showMenu(list, e.clientX, e.clientY);
  });
  list.addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 'c' && (e.ctrlKey || e.metaKey) && view().selected.size) {
      e.preventDefault();
      act({ type: 'command', command: 'copy' });
      return;
    }
    const command = e.key === 'F2' ? 'edit' : e.key === 'ArrowLeft' ? 'child' : e.key === 'ArrowRight' ? 'parent' : undefined;
    if (command) {
      e.preventDefault();
      act({ type: 'command', command });
      return;
    }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    act({ type: 'move', step, shift: e.shiftKey });
  });
  const pane = document.createElement('div');
  pane.className = 'details';
  const info = document.createElement('div');
  info.className = 'info';
  const files = document.createElement('div');
  files.className = 'files';
  // Files on top, details below; CSS max-width/max-height keep a saved size inside a smaller window.
  pane.append(files, splitter('horizontal', (e) => {
    act({ type: 'layout', layout: { filesHeight: Math.max(40, Math.round(e.clientY - pane.getBoundingClientRect().top)) } });
  }), info);
  const toolbar = document.createElement('div');
  toolbar.className = 'toolbar';
  const button = document.createElement('button');
  button.className = 'refresh';
  button.textContent = '↻ Refresh';
  button.title = 'Reload the history';
  button.addEventListener('click', () => act({ type: 'refresh' }));
  toolbar.append(searchBox(), branchDropdown(), userDropdown(), button, columnChooser());
  const main = document.createElement('div');
  main.className = 'main';
  const notice = document.createElement('div');
  notice.className = 'notice';
  main.append(toolbar, notice, listHeader(), list);
  new ResizeObserver(() => fitColumns(list)).observe(list);
  root.replaceChildren(main, splitter('vertical', (e) => {
    act({ type: 'layout', layout: { paneWidth: Math.max(150, Math.round(root.getBoundingClientRect().right - e.clientX)) } });
  }), pane);
  return list;
}

/** A draggable bar: calls move while the pointer drags it. */
function splitter(orientation: 'vertical' | 'horizontal', move: (e: PointerEvent) => void): HTMLElement {
  const el = document.createElement('div');
  el.className = `splitter splitter-${orientation}`;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', orientation);
  // ponytail: mouse only; add arrow-key resizing if keyboard users need it.
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', () => el.removeEventListener('pointermove', move), { once: true });
  });
  return el;
}

const app = document.getElementById('app');
if (app) {
  window.addEventListener('message', (e: MessageEvent<ToWebview>) => dispatch(model.receive(e.data)));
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
  act({ type: 'refresh' }); // the first page
}
