import { afterEach, expect, it } from 'vitest';
import { historySnapshot, listAuthors, listCommits, listRefs, revert } from '../../src/core/git';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());
const hashes = (cs: { hash: string }[]) => cs.map((c) => c.hash);

/** main: A, M (by Ann); feature (from A): F. */
async function history() {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  await repo.git('checkout', '-q', '-b', 'feature');
  const f = await repo.commit('F');
  await repo.git('checkout', '-q', 'main');
  const m = await repo.commit('M', { author: 'Ann' });
  return { a, f, m };
}

it('no filter: every commit, the refs, the authors and an empty applied filter', async () => {
  await history();
  const snap = await historySnapshot(repo.dir);
  expect(snap).toEqual({
    commits: await listCommits(repo.dir),
    refs: await listRefs(repo.dir),
    authors: await listAuthors(repo.dir),
    appliedFilter: {},
  });
  expect(snap.commits).toHaveLength(3);
  expect('stopped' in snap).toBe(false);
});

it('drops a branch that does not exist; the commits use the remaining one', async () => {
  const { a, m } = await history();
  const snap = await historySnapshot(repo.dir, { filter: { branches: ['refs/heads/main', 'refs/heads/gone'], text: 'm' } });
  expect(snap.appliedFilter).toEqual({ branches: ['refs/heads/main'], text: 'm' });
  expect(hashes(snap.commits)).toEqual([m]);
  expect(hashes((await historySnapshot(repo.dir, { filter: { branches: ['refs/heads/main', 'refs/heads/gone'] } })).commits)).toEqual([m, a]);
  expect((await historySnapshot(repo.dir, { filter: { branches: ['refs/heads/gone'] } })).appliedFilter).toEqual({});
});

it('drops an author that does not appear in the history; me stays', async () => {
  const { m } = await history();
  const snap = await historySnapshot(repo.dir, { filter: { authors: ['Ann', 'Gone'] } });
  expect(snap.appliedFilter).toEqual({ authors: ['Ann'] });
  expect(hashes(snap.commits)).toEqual([m]);
  expect((await historySnapshot(repo.dir, { filter: { authors: ['Gone'] } })).appliedFilter).toEqual({});
  await repo.git('config', 'user.name', 'Me');
  expect((await historySnapshot(repo.dir, { filter: { authors: ['Me'] } })).appliedFilter).toEqual({ authors: ['Me'] });
});

it('reports a stopped revert', async () => {
  repo = await createTestRepo();
  await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  const b = await repo.commit('B', { files: { 'f.txt': 'b\n' } });
  await repo.commit('C', { files: { 'f.txt': 'c\n' } });
  expect(await revert(repo.dir, [b])).toBe(b);
  expect((await historySnapshot(repo.dir)).stopped).toEqual({ op: 'revert', at: b });
});

it('respects limit', async () => {
  const { m } = await history();
  expect(hashes((await historySnapshot(repo.dir, { limit: 1 })).commits)).toEqual([m]);
});
