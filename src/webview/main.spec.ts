import { expect, test } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import type { ChangedFile, Commit, ErrorKind, Ref } from '../core/git';
import type { ToExtension, ToWebview } from '../core/protocol';

const page = pathToFileURL(resolve('out/webview/index.html')).href;

// Refs as core sends them.
const HEAD: Ref = { kind: 'head', name: 'HEAD', full: 'HEAD' };
const branch = (name: string): Ref => ({ kind: 'branch', name, full: `refs/heads/${name}` });
const current = (name: string): Ref => ({ ...branch(name), current: true });
const remote = (name: string): Ref => ({ kind: 'remote', name, full: `refs/remotes/${name}` });
const tag = (name: string): Ref => ({ kind: 'tag', name, full: `refs/tags/${name}` });

const commits: Commit[] = Array.from({ length: 25 }, (_, i) => ({
  hash: `${String(i).padStart(2, '0')}${'abcdef0123456789'.repeat(3)}abcdef01`,
  parents: [],
  subject: i === 0 ? 'Fix parser | handle pipes' : `Commit number ${i}`,
  authorName: i % 2 ? 'Alice' : 'Bob',
  authorEmail: 'a@example.com',
  authorDate: new Date(Date.now() - (i + 1) * 3 * 3600_000).toISOString(),
  refs: [],
}));

/** Waits two frames, so ResizeObserver callbacks (the column hiding) have run. */
/** Posts a message to the webview, as the extension would. */
const toWebview = (p: import('@playwright/test').Page, msg: ToWebview) => p.evaluate((m) => window.postMessage(m, '*'), msg);
/**
 * Reloads keeping the webview state. Chromium commits sessionStorage writes asynchronously, so a plain reload right after
 * a save can still read the state a setup's init script seeded; this re-seeds the current state after that script.
 */
const reloadKeepingState = async (p: import('@playwright/test').Page) => {
  await p.addInitScript((st) => st !== null && sessionStorage.setItem('state', st), await p.evaluate(() => sessionStorage.getItem('state')));
  await p.reload();
};
const settled = (p: import('@playwright/test').Page) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

test('renders a page of commits', async ({ page: p }) => {
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const rows = p.locator('.row');
  await expect(rows).toHaveCount(25);
  const first = rows.first();
  await expect(first.locator('.subject')).toHaveText('Fix parser | handle pipes');
  await expect(first.locator('.author')).toHaveText('Bob');
  await expect(first.locator('.date')).toHaveText(/^(Today|Yesterday) \d/); // 3 hours ago
  await expect(first.locator('.hash')).toHaveText('00abcdef');
  // Saved for the agent to Read and inspect visually.
  await p.screenshot({ path: 'test-results/screenshots/list.png' });
});

test('inside VS Code it asks for the first page once on load', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  await expect(p.locator('.row')).toHaveCount(25);
  const posted = await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  expect(posted).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }]);
  await p.screenshot({ path: 'test-results/screenshots/list-initial-load.png' });
});

test('rows show branch and tag labels as icons + the first name, and mark the HEAD commit, attached or detached', async ({ page: p }) => {
  const labelled = commits.slice(0, 5).map((c, i) => ({
    ...c,
    refs: [
      [current('main'), remote('origin/main')],
      [branch('feature'), tag('v1')], [], [HEAD, tag('v0.9')], [remote('origin/chore/x')],
    ][i]!,
  }));
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits: labelled });
  const rows = p.locator('.row');
  const kinds = (i: number) => rows.nth(i).locator('.ref').evaluateAll((els) => els.map((e) => e.getAttribute('class')));
  expect(await kinds(0)).toEqual(['ref ref-head', 'ref ref-branch', 'ref ref-remote']); // the current branch gets the HEAD marker
  await expect(rows.nth(0).locator('.ref-name')).toHaveText('main');
  await expect(rows.nth(0).locator('.refs')).toHaveAttribute('title', 'HEAD, main, origin/main');
  expect(await kinds(1)).toEqual(['ref ref-branch', 'ref ref-tag']);
  await expect(rows.nth(1).locator('.ref-name')).toHaveText('feature');
  await expect(rows.nth(2).locator('.ref')).toHaveCount(0);
  // Detached: bare HEAD.
  expect(await kinds(3)).toEqual(['ref ref-head', 'ref ref-tag']);
  await expect(rows.nth(3).locator('.ref-name')).toHaveText('v0.9');
  await expect(rows.nth(4).locator('.ref-name')).toHaveText('origin/chore/x');
  await expect(p.locator('.row.head')).toHaveCount(2);
  await expect(rows.nth(0)).toHaveClass(/\bhead\b/);
  await expect(rows.nth(3)).toHaveClass(/\bhead\b/);
  // Each kind looks different.
  const look = (sel: string) => p.locator(sel).first().evaluate((e) => {
    const s = getComputedStyle(e.firstElementChild!);
    return [s.fill, s.stroke].join();
  });
  const looks = await Promise.all(['.ref-head', '.ref-branch', '.ref-remote', '.ref-tag'].map(look));
  expect(new Set(looks).size).toBe(4);
  await p.screenshot({ path: 'test-results/screenshots/labels.png' });
  await p.screenshot({ path: 'test-results/screenshots/009-refs.png' }); // labels from core's Ref values
});

test.describe('fixed clock, en-US, UTC', () => {
  test.use({ locale: 'en-US', timezoneId: 'UTC' });

  test('dates are Rider-style: Today/Yesterday + time, else short date + time; full timestamp in the tooltip', async ({ page: p }) => {
    await p.clock.setFixedTime(new Date('2026-11-26T15:00:00Z'));
    await p.goto(page);
    const dated = ['2026-11-26T14:21:00Z', '2026-11-25T16:54:00Z', '2026-11-24T18:20:00Z', '2025-01-02T09:05:00Z']
      .map((d, i) => ({ ...commits[i]!, authorDate: d }));
    await toWebview(p, { type: 'commits', skip: 0, commits: dated });
    const dates = p.locator('.date');
    await expect(dates.nth(0)).toHaveText(/^Today 2:21\sPM$/);
    await expect(dates.nth(1)).toHaveText(/^Yesterday 4:54\sPM$/);
    await expect(dates.nth(2)).toHaveText(/^11\/24\/26, 6:20\sPM$/);
    await expect(dates.nth(3)).toHaveText(/^1\/2\/25, 9:05\sAM$/);
    await expect(dates.nth(0)).toHaveAttribute('title', /November 26, 2026/);
  });
});

test('narrow widths: columns line up, labels never cover the subject, author hides then date', async ({ page: p }) => {
  const mixed = commits.slice(0, 6).map((c, i) => ({
    ...c,
    subject: i % 2 ? 'A rather long subject line that will need to be truncated somewhere' : c.subject,
    refs: i === 0 ? [current('chore/sdk-airgile-bumps'), remote('origin/chore/sdk-airgile-bumps')]
      : i === 2 ? [remote('origin/feature/identity-platform-auth')] : [],
    parents: i === 4 ? ['a', 'b'] : [],
  }));
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits: mixed });
  const lefts = (sel: string) => p.locator(`.row ${sel}`).evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  const visible = (sel: string) => p.locator(`.row ${sel}`).first().isVisible();
  for (const width of [1200, 800, 600, 420]) {
    await p.setViewportSize({ width, height: 300 });
    await settled(p);
    for (const sel of ['.author', '.date', '.hash']) {
      if (!(await visible(sel))) continue;
      expect(new Set(await lefts(sel)).size, `${sel} at ${width}px`).toBe(1);
    }
    // The subject keeps real space and the labels sit after it, not on top.
    const boxes = await p.locator('.row').evaluateAll((rows) => rows.map((r) => {
      const subject = r.querySelector('.subject')!.getBoundingClientRect();
      const refs = r.querySelector('.refs')!.getBoundingClientRect();
      const hash = r.querySelector('.hash')!.getBoundingClientRect();
      return { subject: subject.width, overlap: subject.right > refs.left + 0.5, hashRight: hash.right, rowRight: r.getBoundingClientRect().right };
    }));
    for (const b of boxes) {
      expect(b.subject).toBeGreaterThan(40);
      expect(b.overlap).toBe(false);
      expect(b.rowRight - b.hashRight).toBeGreaterThanOrEqual(12); // clear of an overlay scrollbar
    }
    await p.screenshot({ path: `test-results/screenshots/width-${width}.png` });
  }
  // The list is 60% of the page (the pane takes 40%).
  for (const [width, author, date] of [[1200, true, true], [900, false, true], [700, false, false]] as const) {
    await p.setViewportSize({ width, height: 300 });
    await settled(p);
    const listWidth = await p.locator('.commits').evaluate((e) => e.clientWidth);
    expect([await visible('.author'), await visible('.date')], `list ${listWidth}px`).toEqual([author, date]);
  }
  // Merge commits are dimmed.
  const color = (i: number) => p.locator('.row .subject').nth(i).evaluate((e) => getComputedStyle(e).color);
  expect(await color(4)).not.toBe(await color(2));
});

test('the hash column has a fixed width and the standalone page has neutral colours', async ({ page: p }) => {
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const hash = await p.locator('.hash').first().evaluate((e) => {
    const s = getComputedStyle(e);
    return { shrink: s.flexShrink, grow: s.flexGrow, width: s.width };
  });
  expect(hash.shrink).toBe('0');
  expect(hash.grow).toBe('0');
  expect(parseFloat(hash.width)).toBeGreaterThan(0);
  const body = await p.evaluate(() => {
    const s = getComputedStyle(document.body);
    return { color: s.color, background: s.backgroundColor };
  });
  expect(body).toEqual({ color: 'rgb(51, 51, 51)', background: 'rgb(255, 255, 255)' });
});

test('click selects a row, Down moves the selection, and the pane shows the posted details', async ({ page: p }) => {
  await p.setViewportSize({ width: 900, height: 200 });
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.slice(1));
  const rows = p.locator('.row');

  await rows.nth(0).click();
  await expect(rows.nth(0)).toHaveClass(/selected/);
  await p.keyboard.press('ArrowDown');
  await expect(rows.nth(1)).toHaveClass(/selected/);
  await expect(rows.nth(0)).not.toHaveClass(/selected/);
  await expect(p.locator('.row.selected')).toHaveCount(1);
  expect(await posted()).toEqual([
    { type: 'commitDetails', hash: commits[0]!.hash },
    { type: 'changedFiles', hash: commits[0]!.hash },
    { type: 'branchesContaining', hash: commits[0]!.hash },
    { type: 'commitDetails', hash: commits[1]!.hash },
    { type: 'changedFiles', hash: commits[1]!.hash },
    { type: 'branchesContaining', hash: commits[1]!.hash },
  ]);

  // A late reply for the previously selected commit is ignored.
  const details = (c: Commit, message: string) => ({
    hash: c.hash, parents: [commits[2]!.hash, commits[3]!.hash], subject: c.subject,
    authorName: c.authorName, authorEmail: 'alice@example.com', authorDate: '2024-03-05T14:07:00Z', message,
  });
  await toWebview(p, { type: 'details', details: details(commits[0]!, 'stale') });
  await toWebview(p, { type: 'details', details:
    details(commits[1]!, 'Commit number 1\n\nA body that spans\ntwo lines.') });
  const pane = p.locator('.details');
  await expect(pane.locator('.message-subject')).toHaveText('Commit number 1');
  await expect(pane.locator('.message-body')).toHaveText('A body that spans\ntwo lines.');
  await expect(pane.locator('.commit-line')).toContainText('Alice <alice@example.com> on ');
  await expect(pane.locator('.hash-value')).toHaveText(commits[1]!.hash);
  await expect(pane.locator('.parents-value')).toHaveText(`${commits[2]!.hash} ${commits[3]!.hash}`);
  await p.screenshot({ path: 'test-results/screenshots/details-basic.png' });

  await pane.locator('button.copy').click();
  expect((await posted()).at(-1)).toEqual({ type: 'copy', text: commits[1]!.hash });

  // Moving past the bottom of the viewport keeps the selection visible; Up moves back.
  await rows.nth(1).click();
  for (let i = 0; i < 20; i++) await p.keyboard.press('ArrowDown');
  // The list is virtual (rows above the viewport aren't in the DOM), so find rows by their commit index.
  const row = (i: number) => p.locator(`.row[data-index="${i}"]`);
  await expect(row(21)).toHaveClass(/selected/);
  await expect(row(21)).toBeInViewport({ ratio: 1 });
  await p.keyboard.press('ArrowUp');
  await expect(row(20)).toHaveClass(/selected/);
  await p.screenshot({ path: 'test-results/screenshots/scrolled.png' });
});

test.describe('details pane, en-US, UTC', () => {
  test.use({ locale: 'en-US', timezoneId: 'UTC' });

  test('Rider-style details: bold subject, body, hash/author/date line, labels, In N branches with Hide/Show, parents and Copy', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 400 });
    await p.addInitScript(() => {
      const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
      w.posted = [];
      w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
    });
    await p.goto(page);
    const labelled = commits.map((c, i) => (i === 1 ? { ...c, refs: [current('main'), remote('origin/main'), tag('v1.0')] } : c));
    await toWebview(p, { type: 'commits', skip: 0, commits: labelled });
    const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
    const send = (m: ToWebview) => toWebview(p, m);
    const rows = p.locator('.row');
    const pane = p.locator('.details .info');
    const c1 = commits[1]!;

    // Selecting a single commit asks for its branches automatically.
    await rows.nth(0).click();
    await rows.nth(1).click();
    expect((await posted()).filter((m) => m.type === 'branchesContaining'))
      .toEqual([{ type: 'branchesContaining', hash: commits[0]!.hash }, { type: 'branchesContaining', hash: c1.hash }]);
    await send({ type: 'details', details: {
      hash: c1.hash, parents: [commits[2]!.hash], subject: 'Commit number 1', authorName: 'Alice', authorEmail: 'alice@example.com',
      authorDate: '2024-03-05T14:07:00Z', message: 'Commit number 1\n\nBody line one\nline two',
    } });

    await expect(pane.locator('.message-subject')).toHaveText('Commit number 1');
    await expect(pane.locator('.message-subject')).toHaveCSS('font-weight', '700');
    await expect(pane.locator('.message-body')).toHaveText('Body line one\nline two');
    await expect(pane.locator('.commit-line')).toHaveText(/^01abcdef Alice <alice@example\.com> on 3\/5\/2024 at 2:07\sPM$/);

    // Labels: the row's icons, one per ref, each with its name.
    const refs = pane.locator('.detail-ref');
    await expect(refs.locator('.ref-name')).toHaveText(['HEAD', 'main', 'origin/main', 'v1.0']);
    await expect(refs.locator('svg')).toHaveClass(['ref ref-head', 'ref ref-branch', 'ref ref-remote', 'ref ref-tag']);
    const fill = (sel: string) => p.locator(sel).first().evaluate((e) => getComputedStyle(e).fill);
    expect(await fill('.detail-ref .ref-remote path')).toBe(await fill('.row .ref-remote path'));

    // A reply for the older selection is dropped; the current one shows the count, collapsed.
    const branchesEl = pane.locator('.in-branches');
    await send({ type: 'branches', hash: commits[0]!.hash, branches: ['stale'] });
    await expect(branchesEl).toBeEmpty();
    await send({ type: 'branches', hash: c1.hash, branches: ['main', 'origin/main', 'feature'] });
    await expect(branchesEl.locator('.branch-count')).toHaveText('In 3 branches');
    await expect(branchesEl.locator('.branches-toggle')).toHaveText('Show');
    await expect(branchesEl.locator('.branch-list')).toHaveCount(0);
    await branchesEl.locator('.branches-toggle').click();
    await expect(branchesEl.locator('.branches-toggle')).toHaveText('Hide');
    await expect(branchesEl.locator('.branch-list')).toHaveText('main, origin/main, feature');

    // Parents and the full-hash Copy button are kept.
    await expect(pane.locator('.parents-value')).toHaveText(commits[2]!.hash);
    await expect(pane.locator('.hash-value')).toHaveText(c1.hash);
    await p.screenshot({ path: 'test-results/screenshots/details.png' });
    await pane.locator('button.copy').click();
    expect((await posted()).at(-1)).toEqual({ type: 'copy', text: c1.hash });
    await branchesEl.locator('.branches-toggle').click();
    await expect(branchesEl.locator('.branch-list')).toHaveCount(0);
    await expect(branchesEl.locator('.branches-toggle')).toHaveText('Show');

    // The branches reply may beat the details reply; it still shows once the details arrive.
    await rows.nth(2).click();
    await send({ type: 'branches', hash: commits[2]!.hash, branches: ['main'] });
    await send({ type: 'details', details: { ...commits[2]!, message: 'Commit number 2' } });
    await expect(pane.locator('.in-branches .branch-count')).toHaveText('In 1 branch');
    await expect(pane.locator('.message-body')).toHaveText('');
    await expect(pane.locator('.detail-ref')).toHaveCount(0);
  });
});

test('the selected commit lists its changed files with status letters, rename arrow and binary flag', async ({ page: p }) => {
  await p.setViewportSize({ width: 900, height: 300 });
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  await p.locator('.row').nth(2).click();
  const posted = await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  expect(posted).toContainEqual({ type: 'changedFiles', hash: commits[2]!.hash });

  const files: ChangedFile[] = [
    { status: 'A', path: 'src/added.ts', binary: false },
    { status: 'M', path: 'README.md', binary: false },
    { status: 'D', path: 'old/removed.txt', binary: false },
    { status: 'R', oldPath: 'src/before.ts', path: 'src/after.ts', binary: false },
    { status: 'A', path: 'assets/logo.png', binary: true },
  ];
  // A reply for another commit is ignored.
  await toWebview(p, { type: 'changedFiles', hash: 'deadbeef', files: files.slice(0, 1) });
  await toWebview(p, { type: 'changedFiles', hash: commits[2]!.hash, files });
  const rows = p.locator('.details .file');
  await expect(rows).toHaveCount(5);
  // Tree order: folders (assets, old, src) first, then root files.
  await expect(rows.locator('.status')).toHaveText(['A', 'D', 'A', 'R', 'M']);
  await expect(rows.locator('.path')).toHaveText(['logo.png', 'removed.txt', 'added.ts', 'before.ts → after.ts', 'README.md']);
  await expect(rows.nth(3)).toHaveAttribute('title', 'src/before.ts → src/after.ts');
  await expect(rows.nth(0).locator('.binary')).toHaveText('Binary file changed');
  await expect(p.locator('.details .binary')).toHaveCount(1);
  await p.screenshot({ path: 'test-results/screenshots/files.png' });
});

test('click opens a preview diff, double click pins it, Enter opens the focused file, binary opens nothing', async ({ page: p }) => {
  await p.setViewportSize({ width: 900, height: 300 });
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  await p.locator('.row').nth(1).click();
  const hash = commits[1]!.hash;
  const files: ChangedFile[] = [
    { status: 'M', path: 'README.md', binary: false },
    { status: 'R', oldPath: 'src/before.ts', path: 'src/after.ts', binary: false },
    { status: 'A', path: 'assets/logo.png', binary: true },
  ];
  await toWebview(p, { type: 'changedFiles', hash, files });
  const all = p.locator('.details .file');
  await expect(all).toHaveCount(3);
  const rows = { nth: (i: number) => all.filter({ hasText: ['README.md', 'after.ts', 'logo.png'][i]! }) }; // files[i]'s row
  const clear = () => p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);

  await clear();
  await rows.nth(0).click();
  expect(await posted()).toEqual([{ type: 'openDiff', hash, file: files[0], preview: true }]);

  await clear();
  await rows.nth(1).dblclick();
  expect((await posted()).at(-1)).toEqual({ type: 'openDiff', hash, file: files[1], preview: false });

  await clear();
  await rows.nth(1).focus();
  await p.keyboard.press('Enter');
  expect(await posted()).toEqual([{ type: 'openDiff', hash, file: files[1], preview: true }]);

  await clear();
  await rows.nth(2).click();
  await rows.nth(2).dblclick();
  await rows.nth(2).focus();
  await p.keyboard.press('Enter');
  expect(await posted()).toEqual([]);
  await expect(rows.nth(2).locator('.binary')).toHaveText('Binary file changed');
  await p.screenshot({ path: 'test-results/screenshots/files-diff.png' });
});

test('Ctrl-click toggles, Shift-click selects a range, Shift+Down extends; the pane shows the count and the combined files', async ({ page: p }) => {
  await p.setViewportSize({ width: 900, height: 400 });
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const rows = p.locator('.row');
  const selectedIndices = () => p.locator('.row.selected').evaluateAll((els) => els.map((e) => Number((e as HTMLElement).dataset.index)));
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const clear = () => p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
  const h = (...i: number[]) => i.map((k) => commits[k]!.hash);

  await rows.nth(1).click();
  await rows.nth(3).click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedIndices()).toEqual([1, 3]);
  await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedIndices()).toEqual([3]);
  await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedIndices()).toEqual([1, 3]);

  // Shift-click: range from the anchor (the last clicked row, 1) to the clicked row, replacing the selection.
  await clear();
  await rows.nth(4).click({ modifiers: ['Shift'] });
  expect(await selectedIndices()).toEqual([1, 2, 3, 4]);
  expect(await posted()).toEqual([{ type: 'changedFiles', hashes: h(1, 2, 3, 4) } satisfies ToExtension]);
  await expect(p.locator('.details .info')).toHaveText('4 commits selected');

  await clear();
  await p.keyboard.press('Shift+ArrowDown');
  expect(await selectedIndices()).toEqual([1, 2, 3, 4, 5]);
  await expect(p.locator('.details .info')).toHaveText('5 commits selected');
  await p.keyboard.press('Shift+ArrowUp');
  await p.keyboard.press('Shift+ArrowUp');
  expect(await selectedIndices()).toEqual([1, 2, 3]);
  expect((await posted()).at(-1)).toEqual({ type: 'changedFiles', hashes: h(1, 2, 3) } satisfies ToExtension);

  // The combined reply is shown; opening a file posts the file with its base/target range.
  const files: ChangedFile[] = [
    { status: 'M', path: 'README.md', binary: false, base: h(4)[0], target: h(1)[0] },
    { status: 'A', path: 'src/new.ts', binary: false, base: h(3)[0], target: h(2)[0] },
  ];
  await toWebview(p, { type: 'changedFiles', hash: h(1, 2, 3, 4), files });
  await expect(p.locator('.details .file')).toHaveCount(0); // reply for an older selection is dropped
  await toWebview(p, { type: 'changedFiles', hash: h(1, 2, 3), files });
  await expect(p.locator('.details .file .path')).toHaveText(['new.ts', 'README.md']);
  await p.screenshot({ path: 'test-results/screenshots/multi-select.png' });
  await clear();
  await p.locator('.details .file').filter({ hasText: 'README.md' }).click();
  expect(await posted()).toEqual([{ type: 'openDiff', hash: h(1)[0], file: files[0], preview: true }]);

  // A plain click goes back to one commit with its details.
  await clear();
  await rows.nth(2).click();
  expect(await selectedIndices()).toEqual([2]);
  expect(await posted()).toEqual([
    { type: 'commitDetails', hash: h(2)[0] }, { type: 'changedFiles', hash: h(2)[0] }, { type: 'branchesContaining', hash: h(2)[0] },
  ]);
});

test('combined results show the non-contiguous banner, the different-branches banner, and no banner for a gap of 0', async ({ page: p }) => {
  await p.setViewportSize({ width: 900, height: 400 });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const rows = p.locator('.row');
  await rows.nth(1).click();
  await rows.nth(4).click({ modifiers: ['ControlOrMeta'] });
  const hs = [commits[1]!.hash, commits[4]!.hash];
  const files: ChangedFile[] = [{ status: 'M', path: 'README.md', binary: false, base: commits[5]!.hash, target: hs[0] }];
  const reply = (extra: { gap?: number; error?: string }) => toWebview(p, { type: 'changedFiles', hash: hs, files, ...extra });
  const banner = p.locator('.details .files .banner');

  await reply({ gap: 2 });
  await expect(banner).toHaveText("Selection isn't contiguous: changes from 2 commits in between are included.");
  await expect(p.locator('.details .file .path')).toHaveText(['README.md']);
  await p.screenshot({ path: 'test-results/screenshots/gap-banner.png' });

  await reply({ gap: 0 });
  await expect(p.locator('.details .file .path')).toHaveText(['README.md']);
  await expect(banner).toHaveCount(0);

  await toWebview(p,
    { type: 'changedFiles', hash: hs, files: [], gap: 0, error: "Selected commits are on different branches; can't combine" });
  await expect(banner).toHaveText("Selected commits are on different branches; can't combine");
  await expect(p.locator('.details .file')).toHaveCount(0);
  await expect(p.locator('.row')).toHaveCount(25); // the list stays; only the pane shows the error
  await p.screenshot({ path: 'test-results/screenshots/branches-banner.png' });
});

const states: { kind: ErrorKind; message: string }[] = [
  { kind: 'no-folder', message: 'No folder open' },
  { kind: 'not-repo', message: 'Not a git repository' },
  { kind: 'no-commits', message: 'Repository has no commits' },
  { kind: 'git-not-found', message: 'git not found on PATH' },
  { kind: 'git', message: "fatal: unable to read tree 1234abcd\nfatal: bad object HEAD" },
];
for (const state of states) {
  test(`the ${state.kind} state replaces the list with its message`, async ({ page: p }) => {
    await p.goto(page);
    await toWebview(p, { type: 'commits', skip: 0, commits });
    await expect(p.locator('.row')).toHaveCount(25);
    await toWebview(p, { type: 'error', ...state });
    await expect(p.locator('.row')).toHaveCount(0);
    await expect(p.locator('#app')).toHaveText(state.message, { useInnerText: true });
    await expect(p.locator(`.message.state-${state.kind}`)).toBeVisible();
    await p.screenshot({ path: `test-results/screenshots/state-${state.kind}.png` });
  });
}

test('right-click on a row offers Checkout, which posts checkout(hash); double-click and multi-selection don\'t', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const checkouts = async () => (await posted()).filter((m) => m.type === 'checkout');
  const rows = p.locator('.row');
  const menu = p.locator('.menu');

  // Double-click selects but never checks out.
  await rows.nth(1).dblclick();
  await expect(rows.nth(1)).toHaveClass(/selected/);
  expect(await checkouts()).toEqual([]);

  // Right-click an unselected row: it becomes the single selection and the menu offers Checkout.
  await rows.nth(2).click({ button: 'right' });
  await expect(rows.nth(2)).toHaveClass(/selected/);
  await expect(menu.locator('.menu-item')).toHaveText(['Copy Revision Number', 'Cherry-Pick', 'Checkout', 'Compare with Local', 'Reset Current Branch to Here…', 'Revert Commit', 'Undo Commit…', 'Edit Commit Message…', 'New Branch…', 'New Tag…', 'Go to Child Commit', 'Go to Parent Commit']);
  await p.screenshot({ path: 'test-results/screenshots/context-menu.png' });
  await p.screenshot({ path: 'test-results/screenshots/012-menu.png' }); // unchanged by the operations table
  await menu.getByText('Checkout').click();
  await expect(menu).toHaveCount(0);
  expect(await checkouts()).toEqual([{ type: 'checkout', hash: commits[2]!.hash }]);

  // Escape and clicking elsewhere close the menu without posting.
  await rows.nth(2).click({ button: 'right' });
  await p.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await rows.nth(2).click({ button: 'right' });
  await rows.nth(16).click(); // clear of the menu, which now covers rows 3-13
  await expect(menu).toHaveCount(0);
  await rows.nth(5).click();

  // Several selected: Checkout shown but disabled.
  await rows.nth(6).click({ modifiers: ['Shift'] });
  await rows.nth(5).click({ button: 'right' });
  await expect(p.locator('.row.selected')).toHaveCount(2);
  await expect(menu.locator('.menu-item')).toHaveText(['Copy Revision Number', 'Cherry-Pick 2 Commits', 'Checkout', 'Compare with Local', 'Reset Current Branch to Here…', 'Revert 2 Commits', 'Undo Commit…', 'Edit Commit Message…', 'New Branch…', 'New Tag…', 'Go to Child Commit', 'Go to Parent Commit']);
  await expect(menu.getByText('Checkout')).toBeDisabled();
  await menu.getByText('Checkout').dispatchEvent('click');
  expect(await checkouts()).toHaveLength(1);
});

test('a 50k-commit history renders only the visible rows and pages in more at the bottom, one request at a time', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  // Build the fixture in the page: `count` commits starting at index `skip`.
  const postPage = (skip: number, count: number) => p.evaluate(([skip, count]) => {
    const commits = Array.from({ length: count }, (_, k) => {
      const i = skip + k;
      return {
        hash: i.toString(16).padStart(8, '0').padEnd(40, 'a'), parents: [], subject: `Commit ${i}`, authorName: 'Alice',
        authorEmail: 'a@example.com', authorDate: '2024-01-01T00:00:00Z', refs: [],
      };
    });
    window.postMessage({ type: 'commits', skip, commits }, '*');
  }, [skip, count] as const);
  const loads = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.filter((m) => m.type === 'loadCommits'));
  const scrollTo = (top: number | 'bottom') => p.locator('.commits').evaluate((el, top) => {
    el.scrollTop = top === 'bottom' ? el.scrollHeight : top;
  }, top);
  const row = (i: number) => p.locator(`.row[data-index="${i}"]`);

  await postPage(0, 50_000);
  await expect(row(0).locator('.subject')).toHaveText('Commit 0');
  expect(await p.locator('.row').count()).toBeLessThan(200);

  await scrollTo(25_000 * 22);
  await expect(row(25_000)).toBeInViewport();
  expect(await p.locator('.row').count()).toBeLessThan(200);
  expect(await loads()).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }]);
  await p.screenshot({ path: 'test-results/screenshots/mid-scroll.png' });

  // Scrolling around the end while the request is in flight doesn't send it again.
  for (const [top, visible] of [['bottom', 49_999], [49_900 * 22, 49_900], ['bottom', 49_999]] as const) {
    await scrollTo(top);
    await expect(row(visible)).toBeInViewport();
  }
  expect(await loads()).toEqual([
    { type: 'loadCommits', skip: 0, limit: 1000, seq: 1 },
    { type: 'loadCommits', skip: 50_000, limit: 1000, seq: 2 },
  ]);
  expect(await p.locator('.row').count()).toBeLessThan(200);

  // A full page appends and the next request continues from it.
  await postPage(50_000, 1000);
  await scrollTo('bottom');
  await expect(row(50_999).locator('.subject')).toHaveText('Commit 50999');
  expect((await loads()).at(-1)).toEqual({ type: 'loadCommits', skip: 51_000, limit: 1000, seq: 3 });

  // A short page means the end: no more requests.
  await postPage(51_000, 10);
  await scrollTo('bottom');
  await expect(row(51_009)).toBeInViewport();
  await scrollTo(0);
  await scrollTo('bottom');
  expect(await loads()).toHaveLength(3);
});

test('a refresh keeps the selected commits that still exist and the pane on them; the button and the refresh message reload', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const postPage = (c: Commit[]) => toWebview(p, { type: 'commits', skip: 0, limit: 1000, commits: c });
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const clearPosted = () => p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
  await postPage(commits);
  const rows = p.locator('.row');
  await rows.nth(2).click();
  const details = { ...commits[2]!, message: 'Commit number 2\n\nbody' };
  await toWebview(p, { type: 'details', details });
  await toWebview(p, { type: 'changedFiles', hash: commits[2]!.hash, files: [{ status: 'M', path: 'a.txt', binary: false }] });
  await expect(p.locator('.details .message-body')).toHaveText('body');

  // The refresh button and the extension's refresh message both reload the first page.
  await clearPosted();
  await p.locator('button.refresh').click();
  await toWebview(p, { type: 'refresh' });
  await expect.poll(posted).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 2 }, { type: 'loadCommits', skip: 0, limit: 1000, seq: 3 }]);

  // A new commit on top: the selected commit moved down one row and stays selected; the pane stays on it.
  await clearPosted();
  const newer = { ...commits[0]!, hash: `ff${commits[0]!.hash.slice(2)}`, subject: 'New commit' };
  await postPage([newer, ...commits]);
  await expect(p.locator('.row.selected')).toHaveCount(1);
  await expect(p.locator('.row.selected .subject')).toHaveText('Commit number 2');
  await expect(p.locator('.row[data-index="3"]')).toHaveClass(/selected/);
  await expect(p.locator('.details .message-body')).toHaveText('body');
  await expect(p.locator('.details .file .path')).toHaveText(['a.txt']);
  expect(await posted()).toEqual([]);
  await p.screenshot({ path: 'test-results/screenshots/refresh-kept.png' });
  // Down still moves from the selected row.
  await p.locator('.commits').focus();
  await p.keyboard.press('ArrowDown');
  await expect(p.locator('.row.selected .subject')).toHaveText('Commit number 3');

  // Multi-selection: one of two selected commits disappears, so the pane follows the one that's left.
  await p.locator('.row[data-index="5"]').click({ modifiers: ['ControlOrMeta'] });
  await expect(p.locator('.row.selected')).toHaveCount(2);
  await clearPosted();
  await postPage(commits.filter((_, i) => i !== 4)); // drops "Commit number 4" (row 5 above)
  await expect(p.locator('.row.selected .subject')).toHaveText(['Commit number 3']);
  expect(await posted()).toEqual([
    { type: 'commitDetails', hash: commits[3]!.hash },
    { type: 'changedFiles', hash: commits[3]!.hash },
    { type: 'branchesContaining', hash: commits[3]!.hash },
  ]);

  // A page without the selected commit clears the selection and the pane.
  await clearPosted();
  await postPage(commits.filter((_, i) => i !== 3 && i !== 4));
  await expect(p.locator('.row.selected')).toHaveCount(0);
  await expect(p.locator('.details .info')).toBeEmpty();
  await expect(p.locator('.details .files')).toBeEmpty();
  expect(await posted()).toEqual([]);
});

test('a refresh after paging reloads every loaded commit in one request', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const many = Array.from({ length: 1500 }, (_, i) => ({ ...commits[0]!, hash: i.toString(16).padStart(40, '0'), subject: `C${i}` }));
  await toWebview(p, { type: 'commits', skip: 0, limit: 1000, commits: many.slice(0, 1000) });
  await toWebview(p, { type: 'commits', skip: 1000, limit: 1000, commits: many.slice(1000) });
  await p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
  await toWebview(p, { type: 'refresh' });
  await expect.poll(() => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .toEqual([{ type: 'loadCommits', skip: 0, limit: 1500, seq: 2 }]);
  // One commit was dropped meanwhile: 1499 < limit 1500 means that's the end, so scrolling to the bottom asks for nothing.
  await toWebview(p, { type: 'commits', skip: 0, limit: 1500, commits: many.slice(1) });
  await expect(p.locator('.spacer')).toHaveAttribute('style', /height: 32978px/);
  await p.locator('.commits').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(p.locator('.row[data-index="1498"]')).toBeVisible();
  expect(await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1500, seq: 2 }]);
});

test('changed files show as a tree: folders expanded, chains merged, counts, collapsible by click and Enter', async ({ page: p }) => {
  await p.setViewportSize({ width: 1000, height: 500 });
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  await p.locator('.row').nth(1).click();
  const hash = commits[1]!.hash;
  const files: ChangedFile[] = [
    { status: 'M', path: 'src/core/git.ts', binary: false },
    { status: 'A', path: 'src/core/fileTree.ts', binary: false },
    { status: 'R', oldPath: 'src/webview/old.ts', path: 'src/webview/main.ts', binary: false },
    { status: 'A', path: 'assets/img/logo.png', binary: true },
    { status: 'M', path: 'README.md', binary: false },
  ];
  await toWebview(p, { type: 'changedFiles', hash, files });
  const folders = p.locator('.details .files .folder');
  await expect(folders.locator('.folder-name')).toHaveText(['assets/img', 'src', 'core', 'webview']);
  await expect(folders.locator('.count')).toHaveText(['1', '3', '2', '1']);
  expect(await folders.evaluateAll((els) => els.map((e) => e.getAttribute('aria-expanded')))).toEqual(['true', 'true', 'true', 'true']);
  const visible = p.locator('.details .file:visible .path');
  await expect(visible).toHaveText(['logo.png', 'fileTree.ts', 'git.ts', 'old.ts → main.ts', 'README.md']);
  // Deeper rows are indented further.
  const x = (loc: ReturnType<typeof p.locator>) => loc.locator('.path, .folder-name').first().evaluate((e) => e.getBoundingClientRect().left);
  const [src, core, git] = [await x(folders.nth(1)), await x(folders.nth(2)), await x(p.locator('.file', { hasText: 'git.ts' }))];
  expect(core).toBeGreaterThan(src);
  expect(git).toBeGreaterThan(core);
  await p.screenshot({ path: 'test-results/screenshots/tree.png' });

  // Click collapses a folder (its whole subtree hides), click again expands; Enter does the same.
  await folders.nth(2).click();
  await expect(folders.nth(2)).toHaveAttribute('aria-expanded', 'false');
  await expect(visible).toHaveText(['logo.png', 'old.ts → main.ts', 'README.md']);
  await folders.nth(1).focus();
  await p.keyboard.press('Enter');
  await expect(visible).toHaveText(['logo.png', 'README.md']);
  await expect(folders.locator('.folder-name:visible')).toHaveText(['assets/img', 'src']);
  await p.keyboard.press('Enter');
  await folders.nth(2).click();
  await expect(visible).toHaveText(['logo.png', 'fileTree.ts', 'git.ts', 'old.ts → main.ts', 'README.md']);

  // Folders open no diff; files inside the tree still do.
  await p.evaluate(() => { (window as unknown as { posted: ToExtension[] }).posted = []; });
  await folders.nth(1).click();
  await folders.nth(1).click();
  await p.locator('.file', { hasText: 'main.ts' }).click();
  await p.locator('.file', { hasText: 'git.ts' }).dblclick();
  expect(await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).toEqual([
    { type: 'openDiff', hash, file: files[2], preview: true },
    { type: 'openDiff', hash, file: files[0], preview: true },
    { type: 'openDiff', hash, file: files[0], preview: true },
    { type: 'openDiff', hash, file: files[0], preview: false },
  ]);
});

test('files sit above the details; splitters resize the pane and the files, and their positions survive a reload', async ({ page: p }) => {
  await p.setViewportSize({ width: 1000, height: 500 });
  await p.addInitScript(() => {
    // Fake VS Code webview state: survives the reload like VS Code's does.
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({
      postMessage: (m: ToExtension) => w.posted.push(m),
      getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
      setState: (s: unknown) => sessionStorage.setItem('state', JSON.stringify(s)),
    });
  });
  await p.goto(page);
  const load = async () => {
    await toWebview(p, { type: 'commits', skip: 0, commits });
    await p.locator('.row').nth(1).click();
    await toWebview(p, { type: 'details', details: { ...commits[1]!, message: 'Commit number 1\n\nbody' } });
    await toWebview(p, { type: 'changedFiles', hash: commits[1]!.hash, files: [{ status: 'M', path: 'src/a.txt', binary: false }] });
    await expect(p.locator('.details .file')).toHaveCount(1);
  };
  await load();
  const box = async (sel: string) => (await p.locator(sel).boundingBox())!;
  // Files on top, splitter, then details; the vertical splitter sits between the list and the pane.
  const [files, hSplit, info] = [await box('.details .files'), await box('.splitter-horizontal'), await box('.details .info')];
  expect(files.y).toBeLessThan(hSplit.y);
  expect(hSplit.y).toBeLessThan(info.y);
  const [list, vSplit, pane] = [await box('.commits'), await box('.splitter-vertical'), await box('.details')];
  expect(list.x + list.width).toBeLessThanOrEqual(vSplit.x + vSplit.width);
  expect(vSplit.x).toBeLessThan(pane.x);
  expect(pane.width).toBeCloseTo(400, -1); // 40% default

  const drag = async (b: { x: number; y: number; width: number; height: number }, dx: number, dy: number) => {
    const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx / 2, y + dy / 2);
    await p.mouse.move(x + dx, y + dy);
    await p.mouse.up();
  };
  await drag(vSplit, -200, 0);
  await drag(await box('.splitter-horizontal'), 0, -100);
  const after = { pane: (await box('.details')).width, files: (await box('.details .files')).height, list: (await box('.commits')).width };
  expect(after.pane).toBeCloseTo(pane.width + 200, -1);
  expect(after.files).toBeCloseTo(files.height - 100, -1);
  expect(after.list).toBeCloseTo(list.width - 200, -1);
  await p.screenshot({ path: 'test-results/screenshots/splitters.png' });
  expect(await p.evaluate(() => JSON.parse(sessionStorage.getItem('state')!))).toEqual({ paneWidth: after.pane, filesHeight: after.files });

  // Reload the view: the saved positions come back.
  await p.reload();
  await load();
  expect((await box('.details')).width).toBe(after.pane);
  expect((await box('.details .files')).height).toBe(after.files);
  // A saved size bigger than a smaller window still leaves room for the list and the details.
  await p.setViewportSize({ width: 500, height: 200 });
  expect((await box('.commits')).width).toBeGreaterThanOrEqual(140);
  expect((await box('.details .info')).height).toBeGreaterThanOrEqual(35);
});

test('the graph: each row draws its lines and node as inline SVG, colours follow lines, HEAD is a ring; paging and refresh keep it consistent', async ({ page: p }) => {
  await p.setViewportSize({ width: 1000, height: 300 });
  await p.goto(page);
  const at = (i: number, hash: string, parents: string[], subject: string, refs: Ref[] = []): Commit =>
    ({ ...commits[i]!, hash: hash.repeat(40), parents: parents.map((h) => h.repeat(40)), subject, refs });
  const history = [
    at(0, 'm', ['b', 'f'], 'Merge feature', [current('main')]),
    at(1, 'b', ['a'], 'On main'),
    at(2, 'f', ['a'], 'On feature', [branch('feature')]),
    at(3, 'a', [], 'Root'),
  ];
  const [blue, orange] = ['#4c9be8', '#e8a33d']; // PALETTE[0], PALETTE[1]
  // Lane x centres 6 and 18 (12px lanes); row height 22, node centre at 11.
  const expected = [
    [['M6 11L6 22', blue], ['M6 11L18 22', orange]],
    [['M6 0L6 11', blue], ['M18 0L18 22', orange], ['M6 11L6 22', blue]],
    [['M6 0L6 22', blue], ['M18 0L18 11', orange], ['M18 11L18 22', orange]],
    [['M6 0L6 11', blue], ['M18 0L6 11', orange]],
  ];
  const drawn = () => p.locator('.row').evaluateAll((rows) => rows.map((r) =>
    [...r.querySelectorAll('.graph path')].map((e) => [e.getAttribute('d'), e.getAttribute('stroke')])));
  const nodes = () => p.locator('.row .graph circle').evaluateAll((els) => els.map((e) =>
    ({ cx: e.getAttribute('cx'), head: e.classList.contains('node-head'), fill: e.getAttribute('fill'), stroke: e.getAttribute('stroke'), paint: getComputedStyle(e).fill })));

  // Two pages: the feature line crosses the boundary in the same lane and colour.
  await toWebview(p, { type: 'commits', skip: 0, limit: 2, commits: history.slice(0, 2) });
  await toWebview(p, { type: 'commits', skip: 2, limit: 2, commits: history.slice(2) });
  await expect(p.locator('.row')).toHaveCount(4);
  expect(await drawn()).toEqual(expected);
  const n = await nodes();
  expect(n.map((x) => [x.cx, x.head])).toEqual([['6', true], ['6', false], ['18', false], ['6', false]]);
  // HEAD: a ring (lane-coloured stroke, background fill); others: filled dots in their lane's colour.
  expect(n[0]).toMatchObject({ stroke: blue, fill: null, paint: 'rgb(255, 255, 255)' });
  expect(n[2]).toMatchObject({ fill: orange });
  // The graph comes first in the row.
  expect(await p.locator('.row').first().evaluate((r) => r.firstElementChild!.getAttribute('class'))).toBe('graph');

  // A refresh with a new commit on top recomputes the graph: the old rows draw exactly as before.
  const top = at(4, 'c', ['m'], 'New on main', [current('main')]);
  await toWebview(p, { type: 'commits', skip: 0, limit: 1000, commits: [top, { ...history[0]!, refs: [] }, ...history.slice(1)] });
  await expect(p.locator('.row')).toHaveCount(5);
  expect((await drawn()).slice(1)).toEqual([[['M6 0L6 11', blue], ...expected[0]!], ...expected.slice(1)]);
  expect((await nodes()).map((x) => x.head)).toEqual([true, false, false, false, false]);

  // A wider fixture for the screenshot: crossing lines and an octopus merge.
  const wide = [
    at(0, '1', ['5', '2', '3'], 'Octopus merge', [current('main')]),
    at(1, '4', ['2'], 'Tip of topic', [remote('origin/topic')]),
    at(2, '2', ['6', '5'], 'Merge main into topic'),
    at(3, '3', ['6'], 'Fix on hotfix', [tag('v2')]),
    at(4, '5', ['6'], 'On main'),
    at(5, '6', [], 'Root'),
  ];
  await toWebview(p, { type: 'commits', skip: 0, limit: 1000, commits: wide });
  await expect(p.locator('.row').first().locator('.subject')).toHaveText('Octopus merge');
  await p.screenshot({ path: 'test-results/screenshots/graph.png' });
});

test('the menu offers Revert Commit / Revert N Commits, posting the selected hashes; disabled with a merge selected', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const withMerge = commits.map((c, i) => (i === 4 ? { ...c, parents: [commits[5]!.hash, commits[9]!.hash] } : c));
  await toWebview(p, { type: 'commits', skip: 0, commits: withMerge });
  const reverts = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).filter((m) => m.type === 'revert');
  const rows = p.locator('.row');
  const revertItem = p.locator('.menu .menu-item', { hasText: /^Revert/ });

  await rows.nth(1).click({ button: 'right' });
  await expect(revertItem).toHaveText('Revert Commit');
  await expect(revertItem).toBeEnabled();
  await revertItem.click();
  expect(await reverts()).toEqual([{ type: 'revert', hashes: [commits[1]!.hash] } satisfies ToExtension]);

  // Three selected (clicked out of order): list order, newest first.
  await rows.nth(3).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(2).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(2).click({ button: 'right' });
  await expect(revertItem).toHaveText('Revert 3 Commits');
  await p.screenshot({ path: 'test-results/screenshots/menu-revert.png' });
  await revertItem.click();
  expect((await reverts())[1]).toEqual({ type: 'revert', hashes: [1, 2, 3].map((i) => commits[i]!.hash) } satisfies ToExtension);
  await expect(p.locator('.row.selected')).toHaveCount(3); // selection unchanged by the click

  // A merge in the selection disables it; clicking posts nothing.
  await rows.nth(4).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(4).click({ button: 'right' });
  await expect(revertItem).toHaveText('Revert 4 Commits');
  await expect(revertItem).toBeDisabled();
  await revertItem.dispatchEvent('click'); // a disabled button ignores it
  await p.keyboard.press('Escape');
  await rows.nth(4).click();
  await rows.nth(4).click({ button: 'right' });
  await expect(revertItem).toHaveText('Revert Commit');
  await expect(revertItem).toBeDisabled();
  expect(await reverts()).toHaveLength(2);
});

test('a stopped revert shows a banner with Continue and Abort; it follows each first-page reply; refusals show their reason', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const send = (m: ToWebview) => toWebview(p, m);
  const banner = p.locator('.sequencer-banner');
  // As the extension sends it: a snapshot.
  await send({ type: 'snapshot', commits, refs: [], authors: { authors: [] }, appliedFilter: {}, stopped: { op: 'revert', at: commits[3]!.hash } });
  await expect(banner).toContainText(`Revert stopped at ${commits[3]!.hash.slice(0, 8)}: resolve the conflicts, then Continue or Abort`);
  await expect(banner.locator('button')).toHaveText(['Continue', 'Abort']);
  await p.screenshot({ path: 'test-results/screenshots/revert-banner.png' });
  await banner.getByText('Continue').click();
  await banner.getByText('Abort').click();
  expect((await posted()).slice(-2)).toEqual([{ type: 'sequencerContinue' }, { type: 'sequencerAbort' }]);

  // A refusal (e.g. unresolved conflicts) shows git's reason; the banner stays.
  await send({ type: 'refusal', message: 'error: you need to resolve your current index first' });
  await expect(p.locator('.refusal')).toHaveText('error: you need to resolve your current index first');
  await expect(banner).toHaveCount(1);

  // The next first-page reply decides: no `stopped` (resolved elsewhere) clears both.
  await send({ type: 'refresh' });
  await send({ type: 'commits', skip: 0, limit: 1000, commits });
  await expect(banner).toHaveCount(0);
  await expect(p.locator('.refusal')).toHaveCount(0);
  await send({ type: 'refusal', message: "Can't revert: 01abcdef isn't in the current branch" });
  await expect(p.locator('.refusal')).toHaveText("Can't revert: 01abcdef isn't in the current branch");
});

test('after a revert the refresh keeps the selection though the reverts push it down', async ({ page: p }) => {
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  await send({ type: 'commits', skip: 0, commits });
  await p.locator('.row').nth(1).click();
  await p.locator('.row').nth(2).click({ modifiers: ['Shift'] });
  const reverts = [0, 1].map((i) => ({ ...commits[0]!, hash: `ee${i}${'0'.repeat(37)}`, subject: `Revert "${i}"` }));
  await send({ type: 'refresh' });
  await send({ type: 'commits', skip: 0, limit: 1000, commits: [...reverts, ...commits] });
  await expect(p.locator('.row.selected .hash')).toHaveText([commits[1]!.hash.slice(0, 8), commits[2]!.hash.slice(0, 8)]);
});

test('menu in Rider order with separators; Copy Revision Number and Cmd/Ctrl+C post the selected hashes in list order', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const copies = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).filter((m) => m.type === 'copyRevision');
  const rows = p.locator('.row');
  const menu = p.locator('.menu');

  // Two selected, clicked newest-last: menu order, separators, Checkout disabled.
  await rows.nth(3).click();
  await rows.nth(1).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(1).click({ button: 'right' });
  const kinds = await menu.locator('> *').evaluateAll((els) => els.map((el) => el.className === 'menu-separator' ? '|' : el.textContent));
  expect(kinds).toEqual(['Copy Revision Number', 'Cherry-Pick 2 Commits', '|', 'Checkout', 'Compare with Local', '|', 'Reset Current Branch to Here…', 'Revert 2 Commits', 'Undo Commit…', '|', 'Edit Commit Message…', '|', 'New Branch…', 'New Tag…', '|', 'Go to Child Commit', 'Go to Parent Commit']);
  await expect(menu.getByText('Checkout')).toBeDisabled();
  await expect(menu.getByText('Copy Revision Number')).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-copy.png' });
  await menu.getByText('Copy Revision Number').click();
  await expect(menu).toHaveCount(0);
  const expected: ToExtension = { type: 'copyRevision', hashes: [commits[1]!.hash, commits[3]!.hash] };
  expect(await copies()).toEqual([expected]);

  // Cmd/Ctrl+C in the focused list does the same.
  await p.locator('.commits').focus();
  await p.keyboard.press('ControlOrMeta+c');
  expect(await copies()).toEqual([expected, expected]);
});

test('Compare with Local is enabled for one commit and posts its hash; disabled for two', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const compares = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).filter((m) => m.type === 'compareWithLocal');
  const rows = p.locator('.row');
  const item = p.locator('.menu').getByText('Compare with Local');

  await rows.nth(2).click({ button: 'right' });
  await expect(item).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-compare.png' });
  await item.click();
  await expect(p.locator('.menu')).toHaveCount(0);
  expect(await compares()).toEqual([{ type: 'compareWithLocal', hash: commits[2]!.hash }]);

  await rows.nth(3).click({ modifiers: ['Shift'] });
  await rows.nth(3).click({ button: 'right' });
  await expect(p.locator('.row.selected')).toHaveCount(2);
  await expect(item).toBeDisabled();
  await item.dispatchEvent('click');
  expect(await compares()).toHaveLength(1);
});

test('the menu offers Cherry-Pick / Cherry-Pick N Commits after Copy, posting the selected hashes; disabled with a merge; selection kept', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  const withMerge = commits.map((c, i) => (i === 4 ? { ...c, parents: [commits[5]!.hash, commits[9]!.hash] } : c));
  await send({ type: 'commits', skip: 0, commits: withMerge });
  const picks = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted)).filter((m) => m.type === 'cherryPick');
  const rows = p.locator('.row');
  const pickItem = p.locator('.menu .menu-item', { hasText: /^Cherry-Pick/ });

  await rows.nth(1).click({ button: 'right' });
  await expect(p.locator('.menu .menu-item').nth(1)).toHaveText('Cherry-Pick');
  await expect(pickItem).toBeEnabled();
  await pickItem.click();
  expect(await picks()).toEqual([{ type: 'cherryPick', hashes: [commits[1]!.hash] } satisfies ToExtension]);

  // Three selected (clicked out of order): list order; the core picks oldest first.
  await rows.nth(3).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(2).click({ modifiers: ['ControlOrMeta'] });
  await rows.nth(2).click({ button: 'right' });
  await expect(pickItem).toHaveText('Cherry-Pick 3 Commits');
  await p.screenshot({ path: 'test-results/screenshots/menu-cherry-pick.png' });
  await pickItem.click();
  expect((await picks())[1]).toEqual({ type: 'cherryPick', hashes: [1, 2, 3].map((i) => commits[i]!.hash) } satisfies ToExtension);
  await expect(p.locator('.row.selected')).toHaveCount(3);

  // The extension answers with refresh; the reload has the picked commits on top and keeps the selection.
  const picked = [0, 1, 2].map((i) => ({ ...commits[0]!, hash: `cc${i}${'0'.repeat(37)}`, subject: `picked ${i}` }));
  await send({ type: 'refresh' });
  await send({ type: 'commits', skip: 0, limit: 1000, commits: [...picked, ...withMerge] });
  await expect(p.locator('.row.selected .hash')).toHaveText([1, 2, 3].map((i) => commits[i]!.hash.slice(0, 8)));

  // A merge in the selection disables it; clicking posts nothing.
  await rows.nth(7).click({ modifiers: ['ControlOrMeta'] }); // the merge (index 4), now 3 rows down
  await rows.nth(7).click({ button: 'right' });
  await expect(pickItem).toHaveText('Cherry-Pick 4 Commits');
  await expect(pickItem).toBeDisabled();
  await pickItem.dispatchEvent('click');
  await p.keyboard.press('Escape');
  await rows.nth(7).click();
  await rows.nth(7).click({ button: 'right' });
  await expect(pickItem).toHaveText('Cherry-Pick');
  await expect(pickItem).toBeDisabled();
  expect(await picks()).toHaveLength(2);
});

test('the banner names the stopped operation (revert or cherry-pick); Continue/Abort post the generic messages', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const send = (m: ToWebview) => toWebview(p, m);
  const banner = p.locator('.sequencer-banner');
  await send({ type: 'commits', skip: 0, commits, stopped: { op: 'cherry-pick', at: commits[2]!.hash } });
  await expect(banner).toContainText(`Cherry-pick stopped at ${commits[2]!.hash.slice(0, 8)}: resolve the conflicts, then Continue or Abort`);
  await p.screenshot({ path: 'test-results/screenshots/cherry-pick-banner.png' });
  await banner.getByText('Continue').click();
  await banner.getByText('Abort').click();
  expect((await posted()).slice(-2)).toEqual([{ type: 'sequencerContinue' }, { type: 'sequencerAbort' }]);
  await send({ type: 'refusal', message: 'Commit or stash your changes before cherry-picking' });
  await expect(p.locator('.refusal')).toHaveText('Commit or stash your changes before cherry-picking');

  await send({ type: 'commits', skip: 0, commits, stopped: { op: 'revert', at: commits[5]!.hash } });
  await expect(banner).toContainText(`Revert stopped at ${commits[5]!.hash.slice(0, 8)}:`);
  await expect(p.locator('.refusal')).toHaveCount(0);
});

test('Edit Commit Message… (menu and F2) for one commit in HEAD; the dialog pre-fills, guards Save, and Cmd/Ctrl+Enter / Esc work; the edited commit stays selected', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  const posted = () => p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted);
  const edits = async () => (await posted()).filter((m) => m.type === 'editMessage');
  // Row 0: a child of HEAD (row 1). Row 3 merges row 4 and row 10. Row 12: a side commit HEAD doesn't reach.
  const history = commits.map((c, i) => ({
    ...c,
    refs: i === 1 ? [current('main')] : [],
    parents: i === 3 ? [commits[4]!.hash, commits[10]!.hash] : i === 11 ? [commits[13]!.hash] : i < 24 ? [commits[i + 1]!.hash] : [],
  }));
  await send({ type: 'commits', skip: 0, commits: history });
  const rows = p.locator('.row');
  const item = p.locator('.menu').getByText('Edit Commit Message…');
  const dialog = p.locator('.edit-dialog');
  const box = dialog.locator('textarea');
  const save = dialog.getByText('Save');
  const enabledFor = async (i: number) => {
    await rows.nth(i).click();
    await rows.nth(i).click({ button: 'right' });
    const enabled = await item.isEnabled();
    await p.keyboard.press('Escape');
    return enabled;
  };
  expect(await enabledFor(1)).toBe(true); // HEAD
  expect(await enabledFor(3)).toBe(true); // a merge
  expect(await enabledFor(10)).toBe(true); // reached only through the merge
  expect(await enabledFor(0)).toBe(false); // not in HEAD
  expect(await enabledFor(12)).toBe(false);
  await rows.nth(2).click();
  await rows.nth(3).click({ modifiers: ['Shift'] });
  await rows.nth(3).click({ button: 'right' });
  await expect(item).toBeDisabled();
  await item.dispatchEvent('click');
  await p.keyboard.press('Escape');
  // F2 does nothing where the menu item is disabled.
  await rows.nth(0).click();
  await p.keyboard.press('F2');
  await send({ type: 'details', details: { ...history[0]!, message: 'Commit number 0' } });
  await expect(p.locator('.info')).toContainText('Commit number 0');
  await expect(dialog).toHaveCount(0);
  // An edit still waiting for its details is dropped when the selection moves away and back.
  await rows.nth(4).click({ button: 'right' });
  await item.click();
  await rows.nth(5).click();
  await rows.nth(4).click();
  await send({ type: 'details', details: { ...history[4]!, message: 'Commit number 4' } });
  await expect(p.locator('.info')).toContainText('Commit number 4');
  await expect(dialog).toHaveCount(0);

  // The dialog opens once the commit's full message arrives.
  const message = 'Commit number 2\n\nThe body,\non two lines.';
  await rows.nth(2).click({ button: 'right' });
  await item.click();
  await expect(dialog).toHaveCount(0);
  await send({ type: 'details', details: { ...history[2]!, message } });
  await expect(dialog).toBeVisible();
  await expect(box).toHaveValue(message);
  await expect(box).toBeFocused();
  await expect(save).toBeDisabled(); // unchanged
  await box.fill('   \n');
  await expect(save).toBeDisabled(); // empty
  await box.fill('Reworded\n\nNew body');
  await expect(save).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/edit-message-dialog.png' });
  await p.keyboard.press('ControlOrMeta+Enter');
  await expect(dialog).toHaveCount(0);
  expect(await edits()).toEqual([{ type: 'editMessage', hash: commits[2]!.hash, message: 'Reworded\n\nNew body' }]);

  // F2 opens it from the list; Esc and Cancel close it without posting; Save posts.
  await p.locator('.commits').focus();
  await p.keyboard.press('F2');
  await expect(box).toHaveValue(message);
  await p.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await p.keyboard.press('F2');
  await box.fill('changed');
  await dialog.getByText('Cancel').click();
  await expect(dialog).toHaveCount(0);
  await p.keyboard.press('ControlOrMeta+Enter'); // closed: nothing to apply
  await p.keyboard.press('F2');
  await box.fill('Saved by click');
  await save.click();
  expect(await edits()).toEqual([
    { type: 'editMessage', hash: commits[2]!.hash, message: 'Reworded\n\nNew body' },
    { type: 'editMessage', hash: commits[2]!.hash, message: 'Saved by click' },
  ]);

  // The extension answers edited: the reload selects the commit under its new hash, and the pane follows it.
  const fresh = (i: number) => `ed${i}${'0'.repeat(37)}`;
  const rewritten = history.map((c, i) => (i <= 2 ? { ...c, hash: fresh(i), subject: i === 2 ? 'Saved by click' : c.subject } : c));
  await send({ type: 'edited', hash: commits[2]!.hash, newHash: fresh(2) });
  await expect.poll(async () => (await posted()).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 2 });
  await send({ type: 'commits', skip: 0, limit: 1000, commits: rewritten });
  await expect(p.locator('.row.selected .hash')).toHaveText([fresh(2).slice(0, 8)]);
  expect((await posted()).filter((m) => m.type === 'commitDetails').at(-1)).toEqual({ type: 'commitDetails', hash: fresh(2) });
});

test('New Branch… / New Tag… are enabled for one commit and post its hash; disabled for two; a watcher refresh keeps the error', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  await send({ type: 'commits', skip: 0, commits });
  const posted = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .filter((m) => m.type === 'newBranch' || m.type === 'newTag');
  const rows = p.locator('.row');
  const menu = p.locator('.menu');

  await rows.nth(2).click({ button: 'right' });
  await expect(menu.getByText('New Branch…')).toBeEnabled();
  await expect(menu.getByText('New Tag…')).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-new-ref.png' });
  await menu.getByText('New Branch…').click();
  await expect(menu).toHaveCount(0);
  await rows.nth(2).click({ button: 'right' });
  await menu.getByText('New Tag…').click();
  expect(await posted()).toEqual([{ type: 'newBranch', hash: commits[2]!.hash }, { type: 'newTag', hash: commits[2]!.hash }]);

  await rows.nth(3).click({ modifiers: ['Shift'] });
  await rows.nth(3).click({ button: 'right' });
  await expect(p.locator('.row.selected')).toHaveCount(2);
  for (const text of ['New Branch…', 'New Tag…']) {
    await expect(menu.getByText(text)).toBeDisabled();
    await menu.getByText(text).dispatchEvent('click');
  }
  expect(await posted()).toHaveLength(2);
  await p.keyboard.press('Escape');

  // A failed switch: the error stays through the ref watcher's refresh (the new branch appears), and goes with the next one.
  const error = p.locator('.refusal');
  await send({ type: 'refusal', message: 'error: Your local changes would be overwritten by checkout' });
  await send({ type: 'refresh', external: true });
  await send({ type: 'commits', skip: 0, limit: 1000, commits });
  await expect(error).toHaveText('error: Your local changes would be overwritten by checkout');
  await send({ type: 'refresh' });
  await send({ type: 'commits', skip: 0, limit: 1000, commits });
  await expect(error).toHaveCount(0);
});

test('Reset Current Branch to Here… is enabled for one commit (any commit) and posts its hash; disabled for two', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  // HEAD on row 0; row 2 is not reachable from it (fixture commits have no parents): still enabled.
  await send({ type: 'commits', skip: 0, commits: commits.map((c, i) => (i === 0 ? { ...c, refs: [current('main')] } : c)) });
  const posted = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .filter((m) => m.type === 'reset');
  const rows = p.locator('.row');
  const menu = p.locator('.menu');
  const reset = menu.getByText('Reset Current Branch to Here…');

  await rows.nth(2).click({ button: 'right' });
  await expect(reset).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-reset.png' });
  await reset.click();
  await expect(menu).toHaveCount(0);
  expect(await posted()).toEqual([{ type: 'reset', hash: commits[2]!.hash }]);

  await rows.nth(3).click({ modifiers: ['Shift'] });
  await rows.nth(3).click({ button: 'right' });
  await expect(p.locator('.row.selected')).toHaveCount(2);
  await expect(reset).toBeDisabled();
  await reset.dispatchEvent('click');
  expect(await posted()).toHaveLength(1);
  await p.keyboard.press('Escape');

  // After the reset: the refresh keeps the commit selected; a --keep refusal shows git's reason above the list.
  await rows.nth(2).click();
  await send({ type: 'refusal', message: 'error: Entry \'f.txt\' not uptodate. Cannot merge.' });
  await expect(p.locator('.refusal')).toHaveText("error: Entry 'f.txt' not uptodate. Cannot merge.");
  await send({ type: 'refresh' });
  await send({ type: 'commits', skip: 0, limit: 1000, commits: commits.slice(2) });
  await expect(p.locator('.row.selected')).toHaveCount(1);
  await expect(rows.nth(0)).toHaveClass(/selected/);
});

test('Undo Commit… is enabled only on a non-merge, non-root HEAD row and posts its hash; disabled on a merge HEAD', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  const send = (m: ToWebview) => toWebview(p, m);
  const chain = commits.map((c, i) => ({ ...c, parents: i < 24 ? [commits[i + 1]!.hash] : [] }));
  const withHead = (i: number, extra: Partial<Commit> = {}) => chain.map((c, k) => (k === i ? { ...c, refs: [current('main')], ...extra } : c));
  const posted = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .filter((m) => m.type === 'undoCommit');
  const rows = p.locator('.row');
  const menu = p.locator('.menu');
  const undo = menu.getByText('Undo Commit…');
  const undoOn = async (row: number) => {
    await rows.nth(row).click();
    await rows.nth(row).click({ button: 'right' });
    const enabled = await undo.isEnabled();
    await p.keyboard.press('Escape');
    return enabled;
  };

  await send({ type: 'commits', skip: 0, commits: withHead(0) });
  expect(await undoOn(1)).toBe(false); // not HEAD
  expect(await undoOn(24)).toBe(false);
  await rows.nth(0).click();
  await rows.nth(0).click({ button: 'right' });
  await expect(undo).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-undo.png' });
  await undo.click();
  await expect(menu).toHaveCount(0);
  expect(await posted()).toEqual([{ type: 'undoCommit', hash: commits[0]!.hash }]);

  // Two selected, HEAD among them: disabled, clicking posts nothing.
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await rows.nth(1).click({ button: 'right' });
  await expect(undo).toBeDisabled();
  await undo.dispatchEvent('click');
  expect(await posted()).toHaveLength(1);
  await p.keyboard.press('Escape');

  // A merge HEAD, and a root HEAD (detached), are disabled.
  await send({ type: 'commits', skip: 0, commits: withHead(0, { parents: [commits[1]!.hash, commits[5]!.hash] }) });
  expect(await undoOn(0)).toBe(false);
  await send({ type: 'commits', skip: 0, commits: chain.map((c, k) => (k === 24 ? { ...c, refs: [HEAD] } : c)) });
  expect(await undoOn(24)).toBe(false);
  expect(await posted()).toHaveLength(1);
});

test.describe('resizable columns', () => {
  const stubState = (p: import('@playwright/test').Page) => p.addInitScript(() => {
    // Fake VS Code webview state: survives the reload like VS Code's does.
    (window as unknown as { acquireVsCodeApi: unknown }).acquireVsCodeApi = () => ({
      postMessage: () => {},
      getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
      setState: (s: unknown) => sessionStorage.setItem('state', JSON.stringify(s)),
    });
  });
  const load = async (p: import('@playwright/test').Page) => {
    await toWebview(p, { type: 'commits', skip: 0, commits });
    await expect(p.locator('.row').first()).toBeVisible();
  };
  const width = (p: import('@playwright/test').Page, sel: string) => p.locator(sel).evaluate((e) => e.getBoundingClientRect().width);
  const cols = { author: '.author', date: '.date', hash: '.hash', subject: '.title' };
  /** Widths of a column on the first and last rendered rows. */
  const rowWidths = (p: import('@playwright/test').Page, sel: string) => Promise.all([
    width(p, `.row:first-child ${sel}`), width(p, `.row:last-child ${sel}`)]);
  const drag = async (p: import('@playwright/test').Page, col: string, dx: number) => {
    const b = (await p.locator(`.head-${col} .col-border`).boundingBox())!;
    const [x, y] = [b.x + b.width / 2, b.y + b.height / 2];
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx / 2, y);
    await p.mouse.move(x + dx, y);
    await p.mouse.up();
  };

  test('a header row labels the columns, aligned with the first row', async ({ page: p }) => {
    await p.setViewportSize({ width: 1400, height: 400 });
    await p.goto(page);
    await load(p);
    await expect(p.locator('.list-header')).toHaveText('SubjectAuthorDateHash');
    for (const [head, sel] of [['subject', '.subject'], ['author', '.author'], ['date', '.date'], ['hash', '.hash']]) {
      const h = (await p.locator(`.head-${head}`).boundingBox())!;
      const r = (await p.locator(`.row:first-child ${sel}`).boundingBox())!;
      expect(Math.abs(h.x - r.x), head).toBeLessThanOrEqual(1);
    }
  });

  test('dragging a border resizes that column on every row; the subject takes the rest; min widths; double-click resets; widths survive a reload', async ({ page: p }) => {
    await p.setViewportSize({ width: 1400, height: 400 });
    await stubState(p);
    await p.goto(page);
    await load(p);
    for (const col of ['author', 'date', 'hash'] as const) {
      const [before, subject] = [await rowWidths(p, cols[col]), await rowWidths(p, cols.subject)];
      await drag(p, col, -60);
      const [after, subjectAfter] = [await rowWidths(p, cols[col]), await rowWidths(p, cols.subject)];
      for (const k of [0, 1]) {
        expect(after[k]! - before[k]!, col).toBeCloseTo(60, 0);
        expect(subject[k]! - subjectAfter[k]!, col).toBeCloseTo(60, 0);
      }
      expect(Math.abs((await width(p, `.head-${col}`)) - after[0]!)).toBeLessThanOrEqual(1);
    }
    await p.screenshot({ path: 'test-results/screenshots/001-column-resize.png' });
    const dragged = { author: await width(p, '.row:first-child .author'), date: await width(p, '.row:first-child .date'), hash: await width(p, '.row:first-child .hash') };
    expect(await p.evaluate(() => JSON.parse(sessionStorage.getItem('state')!).columns)).toEqual(dragged);

    // Reload: the dragged widths come back.
    await p.reload();
    await load(p);
    for (const col of ['author', 'date', 'hash'] as const) expect(await width(p, `.row:first-child .${col}`)).toBe(dragged[col]);

    // Far right: the column stops at 40px. Far left: the subject stops at its minimum.
    await drag(p, 'date', 600);
    expect(await rowWidths(p, '.date')).toEqual([40, 40]);
    await drag(p, 'author', -1000);
    for (const w of [...await rowWidths(p, cols.subject), await width(p, '.head-subject')]) expect(w).toBeCloseTo(200, 0); // stops at, not below, the minimum
    await expect(p.locator('.row:first-child .author')).toBeVisible();

    // Double-click resets to the default.
    await p.locator('.head-author .col-border').dblclick();
    expect(await rowWidths(p, '.author')).toEqual([140, 140]);
    await p.locator('.head-date .col-border').dblclick();
    expect(await rowWidths(p, '.date')).toEqual([140, 140]);
    expect(await p.evaluate(() => JSON.parse(sessionStorage.getItem('state')!).columns)).toEqual({ hash: dragged.hash });
  });

  test('narrowing hides author, then date, by the current widths; hash and subject stay', async ({ page: p }) => {
    await stubState(p);
    const widths = Array.from({ length: 25 }, (_, i) => 1400 - i * 40);
    /** The widest viewport at which each column is hidden. */
    const hidesAt = async () => {
      const at: Record<string, number> = {};
      for (const w of widths) {
        await p.setViewportSize({ width: w, height: 300 });
        await settled(p);
        await expect(p.locator('.row:first-child .subject')).toBeVisible();
        await expect(p.locator('.row:first-child .hash')).toBeVisible();
        await expect(p.locator('.head-hash')).toBeVisible();
        for (const col of ['author', 'date']) {
          const [row, head] = [await p.locator(`.row:first-child .${col}`).isVisible(), await p.locator(`.head-${col}`).isVisible()];
          expect(head, `${col} header at ${w}px`).toBe(row);
          if (!row) at[col] ??= w;
          else expect(at[col], `${col} reappeared at ${w}px`).toBeUndefined();
        }
        if (at.date) expect(at.author).toBeDefined(); // author hides first
      }
      return at;
    };
    await p.setViewportSize({ width: 1400, height: 300 });
    await p.goto(page);
    await load(p);
    const plain = await hidesAt();
    expect(plain.author).toBeGreaterThan(plain.date!);

    await p.setViewportSize({ width: 1400, height: 300 });
    await settled(p);
    await drag(p, 'author', -100);
    expect(await width(p, '.row:first-child .author')).toBe(240);
    const wide = await hidesAt();
    expect(wide.author).toBeGreaterThan(plain.author!);
  });
});

test('the vertical splitter is drawn above the horizontal one where their grab margins overlap', async ({ page: p }) => {
  await p.setViewportSize({ width: 1000, height: 500 });
  await p.goto(page);
  await toWebview(p, { type: 'commits', skip: 0, commits });
  const h = (await p.locator('.splitter-horizontal').boundingBox())!;
  const v = (await p.locator('.splitter-vertical').boundingBox())!;
  // The horizontal splitter's left end lies within the vertical one's 5px grab strip.
  const at = await p.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.className, [v.x + v.width - 1, h.y + h.height / 2]);
  expect(at).toBe('splitter splitter-vertical');
  // The context menu is drawn above both splitters.
  await p.locator('.row').nth(1).click({ button: 'right', position: { x: v.x - 20 - (await p.locator('.row').nth(1).boundingBox())!.x, y: 5 } });
  const menuAt = await p.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest('.menu') !== null, [v.x + 2, (await p.locator('.menu').boundingBox())!.y + 10]);
  expect(menuAt).toBe(true);
});

test('Go to Child / Parent Commit (menu and ←/→): first parent of a merge, nearest of two children, disabled at the root and with no loaded child', async ({ page: p }) => {
  await p.goto(page);
  // 0 C → B; 1 M merges A (first parent) and X; 2 X → B; 3 A → B; 4 B → R; 5 R is the root.
  const h = (i: number) => commits[i]!.hash;
  const parents = [[h(4)], [h(3), h(2)], [h(4)], [h(4)], [h(5)], []];
  const graphed = commits.slice(0, 6).map((c, i) => ({ ...c, parents: parents[i]! }));
  await toWebview(p, { type: 'commits', skip: 0, commits: graphed });
  const rows = p.locator('.row');
  const menu = p.locator('.menu');
  const selectedIndex = () => p.locator('.row.selected').getAttribute('data-index');

  await rows.nth(1).click();
  await p.keyboard.press('ArrowRight'); // merge → first parent A, not X right below it
  expect(await selectedIndex()).toBe('3');
  await p.keyboard.press('ArrowRight');
  expect(await selectedIndex()).toBe('4');
  await p.keyboard.press('ArrowLeft'); // B has children A, X and C: A is the nearest row above
  expect(await selectedIndex()).toBe('3');
  await p.keyboard.press('ArrowLeft');
  expect(await selectedIndex()).toBe('1');

  // The menu: in its own group after New Tag…; items select.
  await rows.nth(4).click({ button: 'right' });
  await expect(menu.getByText('Go to Child Commit')).toBeEnabled();
  await expect(menu.getByText('Go to Parent Commit')).toBeEnabled();
  await p.screenshot({ path: 'test-results/screenshots/menu-parent-child.png' });
  await menu.getByText('Go to Parent Commit').click();
  expect(await selectedIndex()).toBe('5');
  await rows.nth(5).click({ button: 'right' }); // the root: no parent
  await expect(menu.getByText('Go to Parent Commit')).toBeDisabled();
  await menu.getByText('Go to Child Commit').click();
  expect(await selectedIndex()).toBe('4');
  await p.keyboard.press('ArrowRight');
  await p.keyboard.press('ArrowRight'); // root: nothing happens
  expect(await selectedIndex()).toBe('5');

  // The top row has no loaded child.
  await rows.nth(0).click({ button: 'right' });
  await expect(menu.getByText('Go to Child Commit')).toBeDisabled();
  await expect(menu.getByText('Go to Parent Commit')).toBeEnabled();
  await p.keyboard.press('Escape');
  await p.locator('.commits').focus();
  await p.keyboard.press('ArrowLeft');
  expect(await selectedIndex()).toBe('0');

  // Two selected: both disabled, keys do nothing.
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await rows.nth(1).click({ button: 'right' });
  await expect(menu.getByText('Go to Child Commit')).toBeDisabled();
  await expect(menu.getByText('Go to Parent Commit')).toBeDisabled();
  await p.keyboard.press('Escape');
  await p.locator('.commits').focus();
  await p.keyboard.press('ArrowRight');
  await expect(p.locator('.row.selected')).toHaveCount(2);
});

test('→ on a commit whose parent is not loaded yet loads pages until it is, then selects it and scrolls to it', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  // A chain of 70; row 0's first parent is row 60 (a long first-parent line next to a side branch).
  const chain = Array.from({ length: 70 }, (_, i) => ({ ...commits[1]!, hash: i.toString(16).padStart(40, '0'), subject: `C${i}` }));
  chain.forEach((c, i) => { c.parents = i === 0 ? [chain[60]!.hash, chain[1]!.hash] : i < 69 ? [chain[i + 1]!.hash] : []; });
  const send = (m: ToWebview) => toWebview(p, m);
  const pages = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .filter((m) => m.type === 'loadCommits');
  await send({ type: 'commits', skip: 0, limit: 40, commits: chain.slice(0, 40) });
  await expect.poll(pages).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, { type: 'loadCommits', skip: 40, limit: 1000, seq: 2 }]); // the usual prefetch
  await p.locator('.row').nth(0).click();
  await p.keyboard.press('ArrowRight');
  expect(await pages()).toHaveLength(2); // the page already on its way isn't asked twice
  await send({ type: 'commits', skip: 40, limit: 10, commits: chain.slice(40, 50) }); // not there yet: ask again
  await expect.poll(pages).toHaveLength(3);
  expect((await pages())[2]).toEqual({ type: 'loadCommits', skip: 50, limit: 1000, seq: 3 });
  await expect(p.locator('.row.selected')).toHaveAttribute('data-index', '0');
  await send({ type: 'commits', skip: 50, limit: 1000, commits: chain.slice(50) });
  const target = p.locator('.row[data-index="60"]');
  await expect(target).toHaveClass(/selected/);
  await expect(target).toBeInViewport();
  await expect(p.locator('.row.selected')).toHaveCount(1);
  await p.screenshot({ path: 'test-results/screenshots/paged-parent.png' });
});

test('→ far from the end of a long list asks for the next page itself, and again while the parent is still missing; disabled once the log ends without it', async ({ page: p }) => {
  await p.addInitScript(() => {
    const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
    w.posted = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: ToExtension) => w.posted.push(m) });
  });
  await p.goto(page);
  // A chain of 400; row 0's first parent is row 350. A first page of 300 at the top is far beyond the prefetch distance.
  const chain = Array.from({ length: 400 }, (_, i) => ({ ...commits[1]!, hash: i.toString(16).padStart(40, '0'), subject: `C${i}` }));
  chain.forEach((c, i) => { c.parents = i === 0 ? [chain[350]!.hash, chain[1]!.hash] : i < 399 ? [chain[i + 1]!.hash] : []; });
  const send = (m: ToWebview) => toWebview(p, m);
  const pages = async () => (await p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted))
    .filter((m) => m.type === 'loadCommits');
  await send({ type: 'commits', skip: 0, limit: 300, commits: chain.slice(0, 300) });
  await p.locator('.row').nth(0).click();
  expect(await pages()).toHaveLength(1); // only the initial request: no prefetch this far from the end
  await p.keyboard.press('ArrowRight');
  expect((await pages()).slice(1)).toEqual([{ type: 'loadCommits', skip: 300, limit: 1000, seq: 2 }]);
  await send({ type: 'commits', skip: 300, limit: 30, commits: chain.slice(300, 330) }); // not there yet
  await expect.poll(async () => (await pages()).slice(2)).toEqual([{ type: 'loadCommits', skip: 330, limit: 1000, seq: 3 }]);
  await expect(p.locator('.row.selected')).toHaveAttribute('data-index', '0');
  await send({ type: 'commits', skip: 330, limit: 1000, commits: chain.slice(330) });
  const target = p.locator('.row[data-index="350"]');
  await expect(target).toHaveClass(/selected/);
  await expect(target).toBeInViewport();

  // A finished log that never shows the parent (e.g. shallow): Go to Parent is disabled and → asks for nothing.
  const shallow = chain.slice(0, 5).map((c, i) => ({ ...c, parents: i < 4 ? [chain[i + 1]!.hash] : [chain[5]!.hash] }));
  await send({ type: 'commits', skip: 0, limit: 1000, commits: shallow });
  await p.locator('.row').nth(4).click({ button: 'right' });
  await expect(p.locator('.menu').getByText('Go to Parent Commit')).toBeDisabled();
  await p.keyboard.press('Escape');
  await p.locator('.commits').focus();
  const before = (await pages()).length;
  await p.keyboard.press('ArrowRight');
  expect(await pages()).toHaveLength(before);
  await expect(p.locator('.row.selected')).toHaveAttribute('data-index', '4');
});

test.describe('text search', () => {
  type Load = { type: string; skip: number; limit: number; seq: number; filter?: { text?: string } };
  const setup = async (p: import('@playwright/test').Page) => {
    await p.addInitScript(() => {
      // Fake VS Code: records posts; the webview state survives the reload like VS Code's does.
      const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
      w.posted = [];
      w.acquireVsCodeApi = () => ({
        postMessage: (m: ToExtension) => w.posted.push(m),
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
        setState: (s: unknown) => sessionStorage.setItem('state', JSON.stringify(s)),
      });
    });
    await p.clock.install();
    await p.goto(page);
  };
  const loads = (p: import('@playwright/test').Page) =>
    p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.filter((m) => m.type === 'loadCommits')) as Promise<Load[]>;
  const reply = (p: import('@playwright/test').Page, seq: number | undefined, c: Commit[]) =>
    toWebview(p, { type: 'commits', skip: 0, limit: 1000, seq, commits: c });
  // A linear history, so every row draws a graph.
  const linear = commits.map((c, i) => ({ ...c, parents: commits[i + 1] ? [commits[i + 1]!.hash] : [] }));
  const subjects = (p: import('@playwright/test').Page) => p.locator('.row .subject');

  test('runs 300 ms after typing stops, at once on Enter; Escape and the ✕ clear it', async ({ page: p }) => {
    await setup(p);
    await reply(p, 1, linear);
    await p.clock.pauseAt(Date.now() + 60_000); // installed time flows with real time; a slow machine could cross the 300 ms
    const box = p.locator('input.search');
    await box.pressSequentially('Fix');
    await p.clock.runFor(299);
    expect(await loads(p)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }]);
    await p.clock.runFor(1);
    expect((await loads(p)).slice(1)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { text: 'Fix' } }]);

    await box.pressSequentially(' parser');
    await box.press('Enter');
    expect((await loads(p)).slice(2)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 3, filter: { text: 'Fix parser' } }]);
    await p.clock.runFor(1000);
    expect(await loads(p)).toHaveLength(3); // Enter cancelled the pending search

    await box.press('Escape');
    await expect(box).toHaveValue('');
    expect((await loads(p)).slice(3)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 4 }]);

    await box.fill('Commit');
    await box.press('Enter');
    expect(await loads(p)).toHaveLength(5);
    const b = (await box.boundingBox())!;
    await p.mouse.click(b.x + b.width - 10, b.y + b.height / 2); // the native ✕ at the box's right end
    await expect(box).toHaveValue('');
    expect((await loads(p)).slice(5)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 6 }]);
  });

  test('graph kept while text is set; selection kept where still listed; late replies to older searches ignored; empty state clears', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 500 });
    await setup(p);
    await reply(p, 1, linear);
    await expect(p.locator('.graph').first()).toBeVisible();
    await p.locator('.row').nth(2).click();
    await p.locator('.row').nth(5).click({ modifiers: ['ControlOrMeta'] });
    await expect(p.locator('.row.selected')).toHaveCount(2);

    const box = p.locator('input.search');
    await box.fill('Commit number');
    await box.press('Enter');
    // Commit 2 is still listed, commit 5 isn't: only commit 2 stays selected.
    await reply(p, 2, [linear[1]!, linear[2]!, linear[3]!]);
    await expect(subjects(p)).toHaveText(['Commit number 1', 'Commit number 2', 'Commit number 3']);
    await expect(p.locator('.row.selected .subject')).toHaveText(['Commit number 2']);
    await expect(p.locator('.graph').first()).toBeVisible();
    await expect(p.locator('.head-graph')).toBeVisible();

    await box.fill('Commit number 7');
    await box.press('Enter');
    await box.fill('Commit number 9');
    await box.press('Enter');
    await reply(p, 4, [linear[9]!]);
    await expect(subjects(p)).toHaveText(['Commit number 9']);
    await reply(p, 3, [linear[7]!]); // late: the reply to the older search
    // Messages are handled in order: once this marker shows, the late reply has been handled (and dropped).
    await toWebview(p, { type: 'refusal', message: 'marker' });
    await expect(p.locator('.refusal')).toHaveText('marker');
    await expect(subjects(p)).toHaveText(['Commit number 9']);

    await box.fill('no such commit');
    await box.press('Enter');
    await reply(p, 5, []);
    await expect(p.locator('.empty')).toContainText('No commits match the filters');
    await p.screenshot({ path: 'test-results/screenshots/002-text-search-empty.png' });
    await p.locator('.empty .clear-filters').click();
    await expect(box).toHaveValue('');
    expect((await loads(p)).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 6 });
    await reply(p, 6, linear);
    await expect(p.locator('.row')).not.toHaveCount(0);
    await expect(p.locator('.empty')).toHaveCount(0);
    await expect(p.locator('.graph').first()).toBeVisible();
  });

  test('the search text survives a reload: the box holds it and the first request is filtered; refresh keeps it', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 400 });
    await setup(p);
    await reply(p, 1, linear);
    await p.locator('input.search').fill('parser');
    await p.locator('input.search').press('Enter');
    await p.reload();
    expect(await loads(p)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, filter: { text: 'parser' } }]);
    await reply(p, 1, [linear[0]!]);
    await expect(p.locator('input.search')).toHaveValue('parser');
    await expect(p.locator('.graph').first()).toBeVisible();
    // The refresh button and the ref watcher's refresh reload with the filter.
    await p.locator('button.refresh').click();
    await toWebview(p, { type: 'refresh', external: true });
    await expect.poll(async () => (await loads(p)).slice(1)).toEqual([
      { type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { text: 'parser' } },
      { type: 'loadCommits', skip: 0, limit: 1000, seq: 3, filter: { text: 'parser' } },
    ]);
    await reply(p, 3, [linear[0]!]);
    await p.screenshot({ path: 'test-results/screenshots/002-text-search.png' });
  });
});

test.describe('branch filter', () => {
  type Load = { type: string; skip: number; limit: number; seq: number; filter?: { text?: string; branches?: string[] } };
  const refs = [HEAD, branch('feature'), branch('main'), remote('origin/main'), remote('origin/release')];
  const setup = async (p: import('@playwright/test').Page, state?: unknown) => {
    await p.addInitScript((s) => {
      // Fake VS Code: records posts; the webview state survives the reload like VS Code's does.
      if (s && !sessionStorage.getItem('state')) sessionStorage.setItem('state', JSON.stringify(s));
      const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
      w.posted = [];
      w.acquireVsCodeApi = () => ({
        postMessage: (m: ToExtension) => w.posted.push(m),
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
        setState: (st: unknown) => sessionStorage.setItem('state', JSON.stringify(st)),
      });
    }, state);
    await p.goto(page);
  };
  const loads = (p: import('@playwright/test').Page) =>
    p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.filter((m) => m.type === 'loadCommits')) as Promise<Load[]>;
  const send = toWebview;
  const linear = commits.map((c, i) => ({ ...c, parents: commits[i + 1] ? [commits[i + 1]!.hash] : [] }));
  type Snapshot = Extract<ToWebview, { type: 'snapshot' }>;
  // A first page as the extension sends it: by default it applies the filter of the request it answers unchanged.
  const reply = async (p: import('@playwright/test').Page, seq: number, more: Partial<Snapshot> = {}) => send(p, {
    type: 'snapshot', limit: 1000, seq, commits: linear, refs, authors: { authors: [] },
    appliedFilter: (await loads(p)).filter((l) => l.seq === seq).at(-1)?.filter ?? {}, ...more,
  });
  const stored = (p: import('@playwright/test').Page) => p.evaluate(() => JSON.parse(sessionStorage.getItem('state') ?? '{}').filter);

  test('lists refs, narrows as you type, ticks branches into the filter, labels the button and ✕ clears it', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 500 });
    await setup(p);
    await reply(p, 1);
    const button = p.locator('.branch-filter .dropdown-button');
    const clear = p.locator('.branch-filter .dropdown-clear');
    await expect(button).toHaveText('Branch');
    await expect(clear).toBeHidden();
    // After the search box.
    expect((await button.boundingBox())!.x).toBeGreaterThan((await p.locator('.search').boundingBox())!.x);

    await button.click();
    const items = p.locator('.branch-filter .popover-item');
    await expect(items).toHaveText(['HEAD', 'feature', 'main', 'origin/main', 'origin/release']);
    await expect(p.locator('.branch-filter .popover-filter')).toBeFocused();
    await p.locator('.branch-filter .popover-filter').fill('MAI');
    await expect(items).toHaveText(['main', 'origin/main']);

    await items.filter({ hasText: /^main$/ }).locator('input').check();
    expect((await loads(p)).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { branches: ['refs/heads/main'] } });
    await expect(button).toHaveText('Branch: main');
    await expect(clear).toBeVisible();
    await reply(p, 2);
    await expect(p.locator('.graph').first()).toBeVisible(); // a branch filter keeps the graph

    await p.locator('.branch-filter .popover-filter').fill('');
    await items.filter({ hasText: 'origin/release' }).locator('input').check();
    expect((await loads(p)).at(-1)!.filter).toEqual({ branches: ['refs/heads/main', 'refs/remotes/origin/release'] });
    await expect(button).toHaveText('Branch: 2 selected');
    await expect(p.locator('.branch-filter .popover-item input:checked')).toHaveCount(2);
    await reply(p, 3);
    await expect(p.locator('.graph').first()).toBeVisible();
    await p.screenshot({ path: 'test-results/screenshots/003-branch-filter.png' });

    // Unticking one leaves the other.
    await items.filter({ hasText: /^main$/ }).locator('input').uncheck();
    expect((await loads(p)).at(-1)!.filter).toEqual({ branches: ['refs/remotes/origin/release'] });
    await expect(button).toHaveText('Branch: origin/release');

    // Clicking elsewhere closes the popover; ✕ clears the filter.
    await p.locator('.row').nth(15).click();
    await expect(p.locator('.branch-filter .popover')).toBeHidden();
    await clear.click();
    expect((await loads(p)).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 5 });
    await expect(button).toHaveText('Branch');
    await expect(clear).toBeHidden();
  });

  test('combines with text search in one filter; Clear filters resets the button', async ({ page: p }) => {
    await setup(p);
    await reply(p, 1);
    await p.locator('.branch-filter .dropdown-button').click();
    await p.locator('.branch-filter .popover-item input').nth(1).check();
    await p.locator('input.search').fill('Fix');
    await p.locator('input.search').press('Enter');
    expect((await loads(p)).at(-1)!.filter).toEqual({ branches: ['refs/heads/feature'], text: 'Fix' });
    await reply(p, 3, { commits: [] });
    await p.locator('.clear-filters').click();
    expect((await loads(p)).at(-1)!.filter).toBeUndefined();
    await expect(p.locator('.branch-filter .dropdown-button')).toHaveText('Branch');
  });

  test('a saved branch that no longer exists: one request; the snapshot\'s applied filter relabels the button and is stored', async ({ page: p }) => {
    await setup(p, { filter: { branches: ['refs/heads/gone', 'refs/heads/main'] } });
    expect(await loads(p)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, filter: { branches: ['refs/heads/gone', 'refs/heads/main'] } }]);
    await reply(p, 1, { appliedFilter: { branches: ['refs/heads/main'] } });
    await expect(p.locator('.row')).toHaveCount(25);
    await expect(p.locator('.branch-filter .dropdown-button')).toHaveText('Branch: main');
    await expect(p.locator('.message')).toHaveCount(0); // no error state
    expect(await stored(p)).toEqual({ branches: ['refs/heads/main'] });
    expect(await loads(p)).toHaveLength(1); // no second request
    await p.screenshot({ path: 'test-results/screenshots/010-snapshot.png' });
    // Saved: a reload starts with just main.
    await reloadKeepingState(p);
    expect((await loads(p))[0]!.filter).toEqual({ branches: ['refs/heads/main'] });

    // All saved branches gone: the filter is off.
    await reply(p, 1, { refs: [HEAD], appliedFilter: {} });
    await expect(p.locator('.branch-filter .dropdown-button')).toHaveText('Branch');
    expect(await stored(p)).toEqual({});
    expect(await loads(p)).toHaveLength(1);
  });

  test('a stale snapshot (older seq) changes nothing', async ({ page: p }) => {
    await setup(p);
    await reply(p, 1);
    await p.locator('.branch-filter .dropdown-button').click();
    await p.locator('.branch-filter .popover-item').filter({ hasText: /^main$/ }).locator('input').check();
    expect((await loads(p)).at(-1)!.seq).toBe(2);
    await reply(p, 1, { commits: linear.slice(0, 3), refs: [HEAD], appliedFilter: {}, stopped: { op: 'revert', at: linear[0]!.hash } });
    await settled(p);
    await expect(p.locator('.row')).toHaveCount(25);
    await expect(p.locator('.branch-filter .dropdown-button')).toHaveText('Branch: main');
    await expect(p.locator('.branch-filter .popover-item')).toHaveCount(5);
    await expect(p.locator('.sequencer-banner')).toHaveCount(0);
    expect(await stored(p)).toEqual({ branches: ['refs/heads/main'] });
    await reply(p, 2, { commits: linear.slice(0, 5) });
    await expect(p.locator('.row')).toHaveCount(5);
  });
});

test.describe('user filter', () => {
  type Load = { type: string; skip: number; limit: number; seq: number; filter?: { text?: string; branches?: string[]; authors?: string[] } };
  const authors = { me: 'Test', authors: ['Ann', 'Annabel', 'bob', 'J. (Jay) Doe', 'Test'] };
  const setup = async (p: import('@playwright/test').Page, state?: unknown) => {
    await p.addInitScript((s) => {
      // Fake VS Code: records posts; the webview state survives the reload like VS Code's does.
      if (s && !sessionStorage.getItem('state')) sessionStorage.setItem('state', JSON.stringify(s));
      const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
      w.posted = [];
      w.acquireVsCodeApi = () => ({
        postMessage: (m: ToExtension) => w.posted.push(m),
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
        setState: (st: unknown) => sessionStorage.setItem('state', JSON.stringify(st)),
      });
    }, state);
    await p.goto(page);
  };
  const loads = (p: import('@playwright/test').Page) =>
    p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.filter((m) => m.type === 'loadCommits')) as Promise<Load[]>;
  const send = toWebview;
  const linear = commits.map((c, i) => ({ ...c, parents: commits[i + 1] ? [commits[i + 1]!.hash] : [] }));
  type Snapshot = Extract<ToWebview, { type: 'snapshot' }>;
  // A first page as the extension sends it: by default it applies the filter of the request it answers unchanged.
  const reply = async (p: import('@playwright/test').Page, seq: number, more: Partial<Snapshot> = {}) => send(p, {
    type: 'snapshot', limit: 1000, seq, commits: linear, refs: [HEAD, branch('main')], authors,
    appliedFilter: (await loads(p)).filter((l) => l.seq === seq).at(-1)?.filter ?? {}, ...more,
  });
  const stored = (p: import('@playwright/test').Page) => p.evaluate(() => JSON.parse(sessionStorage.getItem('state') ?? '{}').filter);

  test('lists me first, narrows, ticks authors into the filter, keeps the graph, labels the button and ✕ clears it', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 500 });
    await setup(p);
    await reply(p, 1);
    const button = p.locator('.user-filter .dropdown-button');
    const clear = p.locator('.user-filter .dropdown-clear');
    await expect(button).toHaveText('User');
    await expect(clear).toBeHidden();
    await expect(p.locator('.graph').first()).toBeVisible();
    // After the Branch dropdown.
    expect((await button.boundingBox())!.x).toBeGreaterThan((await p.locator('.branch-filter').boundingBox())!.x);

    await button.click();
    const items = p.locator('.user-filter .popover-item');
    await expect(items).toHaveText(['me', 'Ann', 'Annabel', 'bob', 'J. (Jay) Doe', 'Test']);
    await expect(p.locator('.user-filter .popover-filter')).toBeFocused();
    await p.locator('.user-filter .popover-filter').fill('ANN');
    await expect(items).toHaveText(['Ann', 'Annabel']);

    await items.filter({ hasText: /^Ann$/ }).locator('input').check();
    expect((await loads(p)).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { authors: ['Ann'] } });
    await expect(button).toHaveText('User: Ann');
    await expect(clear).toBeVisible();
    await reply(p, 2);
    await expect(p.locator('.row')).toHaveCount(25);
    await expect(p.locator('.graph').first()).toBeVisible(); // an author filter keeps the graph

    await p.locator('.user-filter .popover-filter').fill('');
    await items.filter({ hasText: /^J\. \(Jay\) Doe$/ }).locator('input').check();
    expect((await loads(p)).at(-1)!.filter).toEqual({ authors: ['Ann', 'J. (Jay) Doe'] });
    await expect(button).toHaveText('User: 2 selected');
    await reply(p, 3);
    await p.screenshot({ path: 'test-results/screenshots/004-user-filter.png' });

    // ✕ clears it.
    await clear.click();
    expect((await loads(p)).at(-1)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 4 });
    await expect(button).toHaveText('User');
    await expect(clear).toBeHidden();
    await reply(p, 4);
    await expect(p.locator('.graph').first()).toBeVisible();

    // me: my user.name, labelled "me"; my own name in the list is the same author. (The popover is still open.)
    await items.first().locator('input').check();
    expect((await loads(p)).at(-1)!.filter).toEqual({ authors: ['Test'] });
    await expect(button).toHaveText('User: me');
    await expect(items.filter({ hasText: /^Test$/ }).locator('input')).toBeChecked();
  });

  test('combines with the branch and text filters in one filter', async ({ page: p }) => {
    await setup(p);
    await reply(p, 1);
    await p.locator('.branch-filter .dropdown-button').click();
    await p.locator('.branch-filter .popover-item input').nth(1).check();
    await p.locator('.user-filter .dropdown-button').click();
    await p.locator('.user-filter .popover-item input').nth(1).check();
    await p.locator('input.search').fill('Fix');
    await p.locator('input.search').press('Enter');
    expect((await loads(p)).at(-1)!.filter).toEqual({ branches: ['refs/heads/main'], authors: ['Ann'], text: 'Fix' });
  });

  test('a saved author no longer in the history: one request; the snapshot\'s applied filter relabels the button and is stored', async ({ page: p }) => {
    await setup(p, { filter: { authors: ['Gone', 'Ann'] } });
    expect(await loads(p)).toEqual([{ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, filter: { authors: ['Gone', 'Ann'] } }]);
    await reply(p, 1, { appliedFilter: { authors: ['Ann'] } });
    await expect(p.locator('.row')).toHaveCount(25);
    await expect(p.locator('.graph').first()).toBeVisible();
    await expect(p.locator('.user-filter .dropdown-button')).toHaveText('User: Ann');
    expect(await stored(p)).toEqual({ authors: ['Ann'] });
    expect(await loads(p)).toHaveLength(1); // no second request
    await reloadKeepingState(p);
    expect((await loads(p))[0]!.filter).toEqual({ authors: ['Ann'] });

    // Every saved author gone: the filter is off.
    await reply(p, 1, { authors: { authors: [] }, appliedFilter: {} });
    await expect(p.locator('.user-filter .dropdown-button')).toHaveText('User');
    expect(await stored(p)).toEqual({});
    expect(await loads(p)).toHaveLength(1);
  });
});

test.describe('column chooser', () => {
  const setup = async (p: import('@playwright/test').Page, state?: unknown) => {
    await p.addInitScript((s) => {
      // Fake VS Code webview state: survives the reload like VS Code's does.
      if (s && !sessionStorage.getItem('state')) sessionStorage.setItem('state', JSON.stringify(s));
      (window as unknown as { acquireVsCodeApi: unknown }).acquireVsCodeApi = () => ({
        postMessage: () => {},
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
        setState: (st: unknown) => sessionStorage.setItem('state', JSON.stringify(st)),
      });
    }, state);
    await p.goto(page);
  };
  const linear = commits.map((c, i) => ({ ...c, parents: commits[i + 1] ? [commits[i + 1]!.hash] : [] }));
  const load = async (p: import('@playwright/test').Page) => {
    await toWebview(p, { type: 'commits', skip: 0, commits: linear });
    await expect(p.locator('.row').first()).toBeVisible();
    await settled(p);
  };
  const width = (p: import('@playwright/test').Page, sel: string) => p.locator(sel).first().evaluate((e) => e.getBoundingClientRect().width);
  const boxes = (p: import('@playwright/test').Page) => p.locator('.column-chooser .popover-item input')
    .evaluateAll((els) => els.map((e) => [(e as HTMLInputElement).value, (e as HTMLInputElement).checked]));
  const toggle = async (p: import('@playwright/test').Page, col: string) => {
    if (await p.locator('.column-chooser .popover').isHidden()) await p.locator('.column-chooser .dropdown-button').click();
    await p.locator(`.column-chooser input[value="${col}"]`).click();
    await settled(p);
  };
  const state = (p: import('@playwright/test').Page) => p.evaluate(() => JSON.parse(sessionStorage.getItem('state') ?? '{}'));
  /** Each shown header cell starts within 1px of the first row's matching cell. */
  const aligned = async (p: import('@playwright/test').Page) => {
    for (const [head, sel] of [['graph', '.graph'], ['subject', '.subject'], ['author', '.author'], ['date', '.date'], ['hash', '.hash']]) {
      const h = p.locator(`.head-${head}`);
      const r = p.locator(`.row:first-child ${sel}`);
      expect(await h.isVisible(), head).toBe(await r.isVisible());
      if (!(await r.isVisible())) continue;
      expect(Math.abs((await h.boundingBox())!.x - (await r.boundingBox())!.x), head).toBeLessThanOrEqual(1);
    }
  };

  test('unticking hides a column and its header, the subject takes the space; re-ticking restores the saved width; aligned throughout', async ({ page: p }) => {
    await p.setViewportSize({ width: 1400, height: 400 });
    await setup(p, { columns: { author: 180, date: 120, hash: 90 } });
    await load(p);
    await expect(p.locator('.column-chooser .dropdown-button')).toHaveText('Columns');
    await expect(p.locator('.column-chooser .dropdown-clear')).toBeHidden();
    await p.locator('.column-chooser .dropdown-button').click();
    await expect(p.locator('.column-chooser .popover-item')).toHaveText(['Graph', 'Author', 'Date', 'Hash']);
    expect(await boxes(p)).toEqual([['graph', true], ['author', true], ['date', true], ['hash', true]]);
    await aligned(p);
    for (const col of ['graph', 'author', 'date', 'hash']) {
      const [before, subject] = [await width(p, `.row .${col}`), await width(p, '.row .title')];
      expect(before, col).toBeGreaterThan(0);
      await toggle(p, col);
      await expect(p.locator(`.row .${col}`).first()).toBeHidden();
      expect(await p.locator(`.row .${col}`).evaluateAll((els) => els.filter((e) => (e as HTMLElement).offsetParent).length), col).toBe(0);
      await expect(p.locator(`.head-${col}`)).toBeHidden();
      expect(await width(p, '.row .title'), col).toBeGreaterThan(subject + before);
      expect((await boxes(p)).find(([v]) => v === col)![1]).toBe(false);
      expect((await state(p)).hidden).toEqual([col]);
      await aligned(p);
      await toggle(p, col);
      await expect(p.locator(`.head-${col}`)).toBeVisible();
      expect(await width(p, `.row .${col}`), col).toBe(before);
      expect(await width(p, '.row .title'), col).toBe(subject);
      expect((await state(p)).hidden).toBeUndefined();
      await aligned(p);
    }
    expect((await state(p)).columns).toEqual({ author: 180, date: 120, hash: 90 });
  });

  test('the hidden set survives a reload', async ({ page: p }) => {
    await p.setViewportSize({ width: 1400, height: 400 });
    await setup(p);
    await load(p);
    await toggle(p, 'graph');
    await toggle(p, 'date');
    expect((await state(p)).hidden).toEqual(['graph', 'date']);
    await p.reload();
    await load(p);
    for (const col of ['graph', 'date']) {
      await expect(p.locator(`.row .${col}`).first()).toBeHidden();
      await expect(p.locator(`.head-${col}`)).toBeHidden();
    }
    for (const col of ['author', 'hash']) await expect(p.locator(`.row .${col}`).first()).toBeVisible();
    await p.locator('.column-chooser .dropdown-button').click();
    expect(await boxes(p)).toEqual([['graph', false], ['author', true], ['date', false], ['hash', true]]);
    await aligned(p);
  });

  test('with Author hidden by choice, narrowing hides Date; widening brings Date back but not Author', async ({ page: p }) => {
    await p.setViewportSize({ width: 1400, height: 300 });
    await setup(p, { hidden: ['author'] });
    await load(p);
    await expect(p.locator('.row:first-child .date')).toBeVisible();
    let hidAt: number | undefined;
    for (let w = 1400; w >= 400 && !hidAt; w -= 40) {
      await p.setViewportSize({ width: w, height: 300 });
      await settled(p);
      await expect(p.locator('.row:first-child .author')).toBeHidden();
      if (await p.locator('.row:first-child .date').isHidden()) hidAt = w;
    }
    expect(hidAt).toBeDefined();
    await expect(p.locator('.head-date')).toBeHidden();
    await expect(p.locator('.row:first-child .hash')).toBeVisible();
    await aligned(p);
    await p.setViewportSize({ width: 1400, height: 300 });
    await settled(p);
    await expect(p.locator('.row:first-child .date')).toBeVisible();
    await expect(p.locator('.row:first-child .author')).toBeHidden();
    await expect(p.locator('.head-author')).toBeHidden();
    await aligned(p);
  });

  test('screenshot: menu open, Hash hidden', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 400 });
    await setup(p);
    await load(p);
    await toggle(p, 'hash');
    await expect(p.locator('.column-chooser .popover')).toBeVisible();
    // The menu sits inside the window, under its button.
    const pop = (await p.locator('.column-chooser .popover').boundingBox())!;
    expect(pop.x).toBeGreaterThanOrEqual(0);
    await p.screenshot({ path: 'test-results/screenshots/005-column-chooser.png' });
  });
});

test.describe('one-step filter repaint', () => {
  type Msg = Record<string, unknown>;
  const setup = async (p: import('@playwright/test').Page) => {
    await p.addInitScript(() => {
      const w = window as unknown as { posted: ToExtension[]; acquireVsCodeApi: unknown };
      w.posted = [];
      w.acquireVsCodeApi = () => ({
        postMessage: (m: ToExtension) => w.posted.push(m),
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? undefined,
        setState: (s: unknown) => sessionStorage.setItem('state', JSON.stringify(s)),
      });
    });
    await p.clock.install();
    await p.setViewportSize({ width: 1000, height: 500 });
    await p.goto(page);
  };
  const lastLoad = (p: import('@playwright/test').Page) =>
    p.evaluate(() => (window as unknown as { posted: ToExtension[] }).posted.filter((m) => m.type === 'loadCommits').at(-1)) as Promise<Msg>;
  const linear = commits.map((c, i) => ({ ...c, parents: commits[i + 1] ? [commits[i + 1]!.hash] : [] }));
  /** What the list shows: row subjects, whether the graph column shows, the header's graph gap and the empty state. */
  type View = { rows: string[]; graph: boolean; gap: number; empty: string };
  const viewJs = () => {
    const shown = (el: Element | null) => !!el && getComputedStyle(el).display !== 'none';
    return {
      rows: [...document.querySelectorAll('.row .subject')].map((e) => e.textContent ?? ''),
      graph: shown(document.querySelector('.row .graph')),
      gap: shown(document.querySelector('.head-graph')) ? document.querySelector('.head-graph')!.getBoundingClientRect().width : 0,
      empty: document.querySelector('.empty')?.textContent ?? '',
    };
  };
  const view = (p: import('@playwright/test').Page) => p.evaluate(`(${viewJs})()`) as Promise<View>;
  /**
   * Hands the reply (a snapshot applying its request's filter, with the dropdowns' choices) to the message handler synchronously
   * and reads the list straight after: everything changed in that one handler.
   */
  const replyThenView = (p: import('@playwright/test').Page, seq: number, c: Commit[]) => p.evaluate(`(() => {
    const appliedFilter = window.posted.filter((m) => m.type === 'loadCommits' && m.seq === ${seq}).at(-1)?.filter ?? {};
    const refs = ${JSON.stringify([HEAD, branch('main')])};
    const authors = { me: 'Test', authors: ['Alice', 'Bob'] };
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'snapshot', limit: 1000, seq: ${seq}, commits: ${JSON.stringify(c)}, refs, authors, appliedFilter } }));
    return (${viewJs})();
  })()`) as Promise<View>;
  const sub = (c: Commit[]) => c.map((x) => x.subject);

  test('search, User, Branch and Clear filters change nothing until the reply; the reply changes it all at once; late replies change nothing', async ({ page: p }) => {
    await setup(p);
    expect((await replyThenView(p, 1, linear)).graph).toBe(true);
    const full = await view(p);
    expect(full.rows).toEqual(sub(linear).slice(0, full.rows.length));
    expect(full.gap).toBeGreaterThan(0);

    // Search: after the 300 ms debounce the request is out, the list is untouched.
    await p.locator('input.search').pressSequentially('number 1');
    await p.clock.runFor(300);
    expect(await lastLoad(p)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { text: 'number 1' } });
    expect(await view(p)).toEqual(full);
    await p.screenshot({ path: 'test-results/screenshots/006-filter-pending.png' });
    const found = [linear[1]!, linear[10]!, linear[11]!];
    expect(await replyThenView(p, 2, found)).toEqual({ rows: sub(found), graph: true, gap: full.gap, empty: '' }); // filters keep the graph

    // Clear filters (from the empty state).
    await p.locator('input.search').fill('nothing');
    await p.locator('input.search').press('Enter');
    expect(await view(p)).toEqual({ rows: sub(found), graph: true, gap: full.gap, empty: '' }); // an empty reply's empty state waits for the reply too
    const empty = await replyThenView(p, 3, []);
    expect(empty).toEqual({ rows: [], graph: false, gap: 0, empty: 'No commits match the filters. Clear filters' });
    await p.locator('.clear-filters').click();
    expect(await lastLoad(p)).toEqual({ type: 'loadCommits', skip: 0, limit: 1000, seq: 4 });
    await p.locator('.commits').dispatchEvent('scroll'); // a re-render before the reply keeps the empty state
    expect(await view(p)).toEqual(empty);
    expect(await replyThenView(p, 4, linear)).toEqual(full);

    // User: ticking an author.
    await p.locator('.user-filter .dropdown-button').click();
    await p.locator('.user-filter .popover-item').filter({ hasText: /^Alice$/ }).locator('input').check();
    expect((await lastLoad(p)).filter).toEqual({ authors: ['Alice'] });
    expect(await view(p)).toEqual(full);
    const alice = linear.filter((c) => c.authorName === 'Alice');
    const aliceView = await replyThenView(p, 5, alice);
    expect(aliceView).toEqual({ rows: sub(alice).slice(0, full.rows.length), graph: true, gap: full.gap, empty: '' });
    // ✕: the rows come back with the reply, not before.
    await p.locator('.user-filter .dropdown-clear').click();
    expect(await view(p)).toEqual(aliceView);
    expect(await replyThenView(p, 6, linear)).toEqual(full);

    // Branch: the graph stays, the rows change with the reply.
    await p.locator('.branch-filter .dropdown-button').click();
    await p.locator('.branch-filter .popover-item').filter({ hasText: /^main$/ }).locator('input').check();
    expect((await lastLoad(p)).filter).toEqual({ branches: ['refs/heads/main'] });
    expect(await view(p)).toEqual(full);
    const tail = linear.slice(3);
    const branchView = await replyThenView(p, 7, tail);
    expect(branchView).toMatchObject({ rows: sub(tail).slice(0, full.rows.length), graph: true, empty: '' });

    // A late reply to an older request changes nothing.
    await p.locator('input.search').fill('number 2');
    await p.locator('input.search').press('Enter');
    await p.locator('input.search').fill('number 3');
    await p.locator('input.search').press('Enter');
    const three = [linear[3]!];
    const latest = await replyThenView(p, 9, three);
    expect(latest).toMatchObject({ rows: sub(three), graph: true, gap: full.gap });
    expect(await replyThenView(p, 8, [linear[2]!, linear[20]!])).toEqual(latest);
    expect(await replyThenView(p, 1, linear)).toEqual(latest);
  });
});

test.describe('graph for filtered results', () => {
  const setup = async (p: import('@playwright/test').Page, state: unknown) => {
    await p.addInitScript((s) => {
      const w = window as unknown as { acquireVsCodeApi: unknown };
      w.acquireVsCodeApi = () => ({
        postMessage: () => {},
        getState: () => JSON.parse(sessionStorage.getItem('state') ?? 'null') ?? s,
        setState: (st: unknown) => sessionStorage.setItem('state', JSON.stringify(st)),
      });
    }, state);
    await p.setViewportSize({ width: 1000, height: 300 });
    await p.goto(page);
  };
  const at = (i: number, hash: string, graphParents: [string, boolean][], subject: string): Commit => ({
    ...commits[i]!, hash: hash.repeat(40), parents: ['9'.repeat(40)], subject,
    graphParents: graphParents.map(([h, broken]) => ({ hash: h.repeat(40), broken })),
  });
  // M's sides both skip hidden commits; B's parent A is real; F skips hidden commits down to A.
  const filtered = [
    at(0, 'm', [['b', true], ['f', true]], 'Merge (sides hidden)'),
    at(1, 'b', [['a', false]], 'B, real child of A'),
    at(2, 'f', [['a', true]], 'F, hidden commits below'),
    at(3, 'a', [], 'A, no visible ancestor'),
  ];
  const send = (p: import('@playwright/test').Page, c: Commit[]) =>
    toWebview(p, { type: 'commits', skip: 0, limit: 1000, seq: 1, commits: c });
  /** Per row, per path: [d, stroke, dashed]. */
  const drawn = (p: import('@playwright/test').Page) => p.locator('.row').evaluateAll((rows) => rows.map((r) =>
    [...r.querySelectorAll('.graph path')].map((e) => [e.getAttribute('d'), e.getAttribute('stroke'), e.hasAttribute('stroke-dasharray')])));
  const [blue, orange] = ['#4c9be8', '#e8a33d'];

  test('broken edges are dashed in their lane colour on every row they pass; real-parent edges are solid; graph shows under text and user filters', async ({ page: p }) => {
    for (const filter of [{ text: 'hidden' }, { authors: ['Alice'] }, { text: 'x', authors: ['Alice'], branches: ['refs/heads/main'] }]) {
      await p.evaluate(() => sessionStorage.clear()).catch(() => {}); // nothing to clear before the first page
      await setup(p, { filter });
      await send(p, filtered);
      await expect(p.locator('.row')).toHaveCount(4);
      await expect(p.locator('input.search')).toHaveValue(filter.text ?? ''); // the filter is really on
      await expect(p.locator('.user-filter .dropdown-button')).toHaveText(filter.authors ? 'User: Alice' : 'User');
      await expect(p.locator('.row .graph').first()).toBeVisible();
      await expect(p.locator('.head-graph')).toBeVisible();
      expect(await drawn(p)).toEqual([
        [['M6 11L6 22', blue, true], ['M6 11L18 22', orange, true]],
        [['M6 0L6 11', blue, true], ['M18 0L18 22', orange, true], ['M6 11L6 22', blue, false]],
        [['M6 0L6 22', blue, false], ['M18 0L18 11', orange, true], ['M18 11L18 22', orange, true]],
        [['M6 0L6 11', blue, false], ['M18 0L6 11', orange, true]],
      ]);
    }
    await p.screenshot({ path: 'test-results/screenshots/007-filtered-graph.png' });

    // Unticking Graph in Columns still hides it under a filter.
    await p.locator('.column-chooser .dropdown-button').click();
    await p.locator('.column-chooser input[value="graph"]').click();
    await expect(p.locator('.row .graph').first()).toBeHidden();
    await expect(p.locator('.head-graph')).toBeHidden();
  });
});

test.describe('error outcomes', () => {
  test('the protocol rejects a misspelled type or a missing field when type-checked', () => {
    const bad: unknown[] = [
      // @ts-expect-error misspelled type
      { type: 'loadComits', skip: 0, limit: 1000, seq: 1 } satisfies ToExtension,
      // @ts-expect-error openDiff needs its file
      { type: 'openDiff', hash: 'abc', preview: true } satisfies ToExtension,
      // @ts-expect-error misspelled type
      { type: 'sequencerError', message: 'x' } satisfies ToWebview,
      // @ts-expect-error a details error needs its hash
      { type: 'details', error: 'x' } satisfies ToWebview,
    ];
    expect(bad).toHaveLength(4);
  });

  test.use({ locale: 'en-US', timezoneId: 'UTC' });

  test('a details or branches reply with an error shows it in the pane; the rows and toolbar stay', async ({ page: p }) => {
    await p.setViewportSize({ width: 1000, height: 400 });
    await p.goto(page);
    await toWebview(p, { type: 'commits', skip: 0, commits });
    const rows = p.locator('.row');
    const info = p.locator('.details .info');
    await rows.nth(1).click();
    // A reply for another commit is dropped.
    await toWebview(p, { type: 'details', hash: commits[0]!.hash, error: 'stale' });
    await expect(info.locator('.pane-error')).toHaveCount(0);
    await toWebview(p, { type: 'details', hash: commits[1]!.hash, error: "fatal: bad object 01abcdef" });
    await expect(info.locator('.pane-error')).toHaveText('fatal: bad object 01abcdef');
    await expect(rows).toHaveCount(25);
    await expect(p.locator('.toolbar')).toBeVisible();
    await expect(p.locator('.row.selected .subject')).toHaveText(['Commit number 1']);
    await p.screenshot({ path: 'test-results/screenshots/008-pane-error.png' });

    // Details arrive, then the branches lookup fails: its error replaces "In N branches".
    await rows.nth(2).click();
    await toWebview(p, { type: 'details', details: { ...commits[2]!, message: 'Commit number 2' } });
    await expect(info.locator('.message-subject')).toHaveText('Commit number 2');
    await toWebview(p, { type: 'branches', hash: commits[2]!.hash, branches: [], error: 'fatal: no such commit' });
    await expect(info.locator('.in-branches .pane-error')).toHaveText('fatal: no such commit');
    await expect(info.locator('.branch-count')).toHaveCount(0);
    await expect(info.locator('.message-subject')).toHaveText('Commit number 2');
    await expect(rows).toHaveCount(25);
  });

  test('a refusal shows in the notice bar; a ref-watcher refresh keeps it, a plain refresh clears it', async ({ page: p }) => {
    await p.goto(page);
    await toWebview(p, { type: 'commits', skip: 0, commits });
    const notice = p.locator('.notice .refusal');
    await toWebview(p, { type: 'refusal', message: "Can't revert: 01abcdef isn't in the current branch" });
    await expect(notice).toHaveText("Can't revert: 01abcdef isn't in the current branch");
    await expect(p.locator('.row')).toHaveCount(25);

    await toWebview(p, { type: 'refresh', external: true });
    await toWebview(p, { type: 'commits', skip: 0, commits });
    await expect(notice).toHaveText("Can't revert: 01abcdef isn't in the current branch");

    await toWebview(p, { type: 'refresh' });
    await toWebview(p, { type: 'commits', skip: 0, commits });
    await expect(notice).toHaveCount(0);
    await expect(p.locator('.row')).toHaveCount(25);
  });
});
