import { afterEach, expect, it } from 'vitest';
import { listCommits, listRefs, type LogFilter } from '../../src/core/git';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());

const hashes = async (filter: LogFilter) => (await listCommits(repo.dir, { filter })).map((c) => c.hash);

/** main: A, M1, M2 (fix on main); feature (from A): F1, F2 (fix on feature); other (from A): O1. */
async function branches() {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  await repo.git('checkout', '-q', '-b', 'feature');
  const f1 = await repo.commit('F1');
  const f2 = await repo.commit('F2 fix');
  await repo.git('checkout', '-q', '-b', 'other', a);
  const o1 = await repo.commit('O1');
  await repo.git('checkout', '-q', 'main');
  const m1 = await repo.commit('M1');
  const m2 = await repo.commit('M2 fix');
  return { a, f1, f2, o1, m1, m2 };
}

it('a branch filter lists only commits reachable from the ticked branches', async () => {
  const { a, f1, f2, m1, m2 } = await branches();
  expect(await hashes({ branches: ['refs/heads/main'] })).toEqual([m2, m1, a]);
  expect(await hashes({ branches: ['refs/heads/feature'] })).toEqual([f2, f1, a]);
  expect(new Set(await hashes({ branches: ['refs/heads/main', 'refs/heads/feature'] }))).toEqual(new Set([m2, m1, f2, f1, a]));
  expect(await hashes({ branches: ['HEAD'] })).toEqual([m2, m1, a]);
  expect(await hashes({ branches: [] })).toHaveLength(6);
});

it('branches combine with text search, and with a hash match only if it is reachable', async () => {
  const { a, f2, m2 } = await branches();
  expect(await hashes({ branches: ['refs/heads/main'], text: 'fix' })).toEqual([m2]);
  expect(new Set(await hashes({ branches: ['refs/heads/main', 'refs/heads/feature'], text: 'FIX' }))).toEqual(new Set([m2, f2]));
  expect(await hashes({ branches: ['refs/heads/main'], text: f2.slice(0, 8) })).toEqual([]);
  expect(await hashes({ branches: ['refs/heads/feature'], text: a.slice(0, 8) })).toEqual([a]);
});

it('deleted or unknown branches are ignored; if none is left the filter is off', async () => {
  const { a, m1, m2 } = await branches();
  expect(await hashes({ branches: ['refs/heads/main', 'refs/heads/gone'] })).toEqual([m2, m1, a]);
  expect(await hashes({ branches: ['refs/heads/gone'] })).toHaveLength(6);
  expect(await hashes({ branches: ['--all', 'main..feature'] })).toHaveLength(6); // only listRefs names reach git
});

it('a branch named like a file in the repo still works (refs go before --)', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { src: 'x' } });
  await repo.git('checkout', '-q', '-b', 'src');
  const b = await repo.commit('B', { files: { src: 'y' } });
  await repo.git('checkout', '-q', 'main');
  await repo.commit('C');
  expect(await hashes({ branches: ['refs/heads/src'] })).toEqual([b, a]);
});

it('listRefs gives HEAD, then local branches, then remote-tracking branches, without remote HEAD pointers', async () => {
  const { a } = await branches();
  await repo.git('update-ref', 'refs/remotes/origin/main', a);
  await repo.git('update-ref', 'refs/remotes/origin/dev', a);
  await repo.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await repo.git('tag', 'v1', a);
  expect((await listRefs(repo.dir)).map((r) => [r.kind, r.name, r.full])).toEqual([
    ['head', 'HEAD', 'HEAD'], ['branch', 'feature', 'refs/heads/feature'], ['branch', 'main', 'refs/heads/main'], ['branch', 'other', 'refs/heads/other'],
    ['remote', 'origin/dev', 'refs/remotes/origin/dev'], ['remote', 'origin/main', 'refs/remotes/origin/main'],
  ]);
});
