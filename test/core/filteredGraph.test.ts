import { afterEach, expect, it } from 'vitest';
import { listCommits, type LogFilter } from '../../src/core/git';
import { graph } from '../../src/core/graph';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());

/** hash -> graphParents for every listed commit, in list order. */
const edges = async (filter: LogFilter) => (await listCommits(repo.dir, { filter })).map((c) => [c.hash, c.graphParents]);
const solid = (hash: string) => ({ hash, broken: false });
const broken = (hash: string) => ({ hash, broken: true });

/** One line: a1 (Ann), b1 (Bob), a2 (Ann, fix), a3 (Ann), b2 (Bob, fix), a4 (Ann). */
async function line() {
  repo = await createTestRepo();
  const a1 = await repo.commit('a1', { author: 'Ann' });
  const b1 = await repo.commit('b1', { author: 'Bob' });
  const a2 = await repo.commit('a2 fix', { author: 'Ann' });
  const a3 = await repo.commit('a3', { author: 'Ann' });
  const b2 = await repo.commit('b2 fix', { author: 'Bob' });
  const a4 = await repo.commit('a4', { author: 'Ann' });
  return { a1, b1, a2, a3, b2, a4 };
}

it('an author filter: broken edges along the chain, solid between consecutive commits, none below a commit with no visible ancestor', async () => {
  const { a1, b1, a2, a3, b2, a4 } = await line();
  expect(await edges({ authors: ['Ann'] })).toEqual([[a4, [broken(a3)]], [a3, [solid(a2)]], [a2, [broken(a1)]], [a1, []]]);
  expect(await edges({ authors: ['Bob'] })).toEqual([[b2, [broken(b1)]], [b1, []]]); // below b1 only hidden a1
  expect((await listCommits(repo.dir, { filter: { authors: ['Ann'] } }))[0]!.parents).toEqual([b2]); // real parents untouched
});

it('a text filter, and text plus branches', async () => {
  const { a2, a3, b2 } = await line();
  expect(await edges({ text: 'fix' })).toEqual([[b2, [broken(a2)]], [a2, []]]);
  await repo.git('checkout', '-q', '-b', 'side', a3);
  const s = await repo.commit('s fix');
  await repo.git('checkout', '-q', 'main');
  expect(await edges({ text: 'fix', branches: ['refs/heads/side'] })).toEqual([[s, [broken(a2)]], [a2, []]]);
});

it('a hash match above its descendants: they skip it rather than draw an edge up into it, and the graph closes', async () => {
  repo = await createTestRepo();
  await repo.commit('a');
  const b1 = await repo.commit('b1');
  await repo.commit('c');
  const revert = await repo.commit(`revert ${b1.slice(0, 10)}`);
  await repo.commit('d');
  const again = await repo.commit(`again ${b1.slice(0, 10)}`);
  const commits = await listCommits(repo.dir, { filter: { text: b1.slice(0, 10) } });
  expect(commits.map((c) => [c.hash, c.graphParents])).toEqual([[b1, []], [again, [broken(revert)]], [revert, []]]); // hash match first
  const { rows, state } = graph(commits);
  expect(state.lanes).toEqual([]); // no lane left awaiting b1
  expect(rows[1]!.lines).toEqual([{ x1: 0, y1: 0.5, x2: 0, y2: 1, color: rows[1]!.color, broken: true }]);
  const paged = [];
  for (let skip = 0; skip < commits.length; skip++) paged.push(...await listCommits(repo.dir, { filter: { text: b1.slice(0, 10) }, skip, limit: 1 }));
  expect(paged).toEqual(commits);
});

it('paging with limit 1 gives the same graphParents as one page', async () => {
  await line();
  for (const filter of [{ authors: ['Ann'] }, { text: 'fix' }]) {
    const all = await listCommits(repo.dir, { filter });
    const paged = [];
    for (let skip = 0; skip < all.length; skip++) paged.push(...await listCommits(repo.dir, { filter, skip, limit: 1 }));
    expect(paged.map((c) => c.graphParents)).toEqual(all.map((c) => c.graphParents));
  }
});

it('no graphParents without a text or author filter', async () => {
  await line();
  for (const filter of [{}, { branches: ['refs/heads/main'] }]) {
    expect((await listCommits(repo.dir, { filter })).every((c) => !('graphParents' in c))).toBe(true);
  }
});

it('a merge whose sides reach different visible commits has two edges, first parent first', async () => {
  repo = await createTestRepo();
  await repo.commit('keep r');
  await repo.git('checkout', '-q', '-b', 'side');
  const s1 = await repo.commit('keep s1');
  await repo.commit('s2');
  await repo.git('checkout', '-q', 'main');
  const m1 = await repo.commit('keep m1');
  await repo.commit('m2');
  const m = await repo.merge('side', 'keep merge');
  expect((await edges({ text: 'keep' }))[0]).toEqual([m, [broken(m1), broken(s1)]]);
});

it('merge sides reaching the same visible commit give one edge, and a solid edge beats a broken one', async () => {
  repo = await createTestRepo();
  const r = await repo.commit('keep r');
  await repo.git('checkout', '-q', '-b', 'side');
  await repo.commit('s');
  await repo.git('checkout', '-q', 'main');
  await repo.commit('m1');
  const m = await repo.merge('side', 'keep merge');
  expect(await edges({ text: 'keep' })).toEqual([[m, [broken(r)]], [r, []]]); // m1 and s both reach r
  await repo.git('reset', '-q', '--hard', r);
  const direct = await repo.merge('side', 'keep direct'); // parents r (visible) and s (hidden, reaches r)
  expect(await edges({ text: 'keep' })).toEqual([[direct, [solid(r)]], [r, []]]);
});
