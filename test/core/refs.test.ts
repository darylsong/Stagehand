import { afterEach, expect, it } from 'vitest';
import { branchesContaining, listCommits, listRefs, type Ref } from '../../src/core/git';
import { createTestRepo, type TestRepo } from './testRepo';

const repos: TestRepo[] = [];
afterEach(async () => { await Promise.all(repos.splice(0).map((r) => r.dispose())); });
const newRepo = async () => { const r = await createTestRepo(); repos.push(r); return r; };

it('a branch, a tag and HEAD on one commit parse into Ref values; the current branch is marked', async () => {
  const repo = await newRepo();
  const a = await repo.commit('A');
  await repo.git('branch', 'feature');
  await repo.git('tag', '-a', '-m', 'release', 'v1');
  await repo.git('tag', 'light');
  const [c] = await listCommits(repo.dir);
  expect(c!.hash).toBe(a);
  // Sorted: the decoration order is git's.
  expect([...c!.refs].sort((x, y) => (x.full < y.full ? -1 : 1))).toEqual([
    { kind: 'branch', name: 'feature', full: 'refs/heads/feature' },
    { kind: 'branch', name: 'main', full: 'refs/heads/main', current: true },
    { kind: 'tag', name: 'light', full: 'refs/tags/light' },
    { kind: 'tag', name: 'v1', full: 'refs/tags/v1' },
  ] satisfies Ref[]);
});

it('a detached HEAD gives one head ref, and no branch is current', async () => {
  const repo = await newRepo();
  const a = await repo.commit('A');
  await repo.commit('B');
  await repo.git('checkout', '-q', '--detach', a);
  const commits = await listCommits(repo.dir);
  expect(commits.find((c) => c.hash === a)!.refs).toEqual([{ kind: 'head', name: 'HEAD', full: 'HEAD' }]);
  expect(commits.flatMap((c) => c.refs).filter((r) => r.kind === 'head' || r.current)).toHaveLength(1);
});

it('a real remote with HEAD set: no HEAD pointer in commit refs, listRefs or branchesContaining', async () => {
  const origin = await newRepo();
  const a = await origin.commit('A');
  await origin.git('branch', 'dev');
  const repo = await newRepo();
  await repo.git('remote', 'add', 'origin', origin.dir);
  await repo.git('fetch', '-q', 'origin');
  await repo.git('remote', 'set-head', 'origin', 'main');
  expect((await repo.git('symbolic-ref', 'refs/remotes/origin/HEAD')).trim()).toBe('refs/remotes/origin/main'); // the pointer exists
  await repo.git('checkout', '-q', '-b', 'local', 'origin/main');

  const [c] = await listCommits(repo.dir);
  expect(c!.hash).toBe(a);
  expect(c!.refs.map((r) => [r.kind, r.full])).toEqual(
    expect.arrayContaining([['branch', 'refs/heads/local'], ['remote', 'refs/remotes/origin/main'], ['remote', 'refs/remotes/origin/dev']]),
  );
  expect(c!.refs).toHaveLength(3);
  const refs = await listRefs(repo.dir);
  expect(refs).toEqual([
    { kind: 'head', name: 'HEAD', full: 'HEAD' },
    { kind: 'branch', name: 'local', full: 'refs/heads/local' },
    { kind: 'remote', name: 'origin/dev', full: 'refs/remotes/origin/dev' },
    { kind: 'remote', name: 'origin/main', full: 'refs/remotes/origin/main' },
  ] satisfies Ref[]);
  expect((await branchesContaining(repo.dir, a)).sort()).toEqual(['local', 'origin/dev', 'origin/main']);
});
