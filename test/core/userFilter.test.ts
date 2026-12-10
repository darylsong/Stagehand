import { afterEach, expect, it } from 'vitest';
import { git, listAuthors, listCommits, type LogFilter } from '../../src/core/git';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());

const hashes = async (filter: LogFilter) => (await listCommits(repo.dir, { filter })).map((c) => c.hash);

/** main: a (Ann), b (Annabel, fix), j (J. (Jay) Doe, fix), c (author Annabel, committer Ann), m (Test); side (from a): s (Ann, fix). */
async function authors() {
  repo = await createTestRepo();
  const a = await repo.commit('A', { author: 'Ann' });
  await repo.git('checkout', '-q', '-b', 'side');
  const s = await repo.commit('S fix', { author: 'Ann' });
  await repo.git('checkout', '-q', 'main');
  const b = await repo.commit('B fix', { author: 'Annabel' });
  const j = await repo.commit('J fix', { author: 'J. (Jay) Doe' });
  const date = '2024-01-02T00:00:00Z';
  await git(repo.dir, ['commit', '-q', '--allow-empty', '-m', 'C'], {
    GIT_AUTHOR_NAME: 'Annabel', GIT_COMMITTER_NAME: 'Ann', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
  });
  const c = (await repo.git('rev-parse', 'HEAD')).trim();
  const m = await repo.commit('M');
  return { a, s, b, j, c, m };
}

it('an author filter matches the exact author name, regex characters included, and ignores the committer', async () => {
  const { a, s, b, j, c } = await authors();
  expect(new Set(await hashes({ authors: ['Ann'] }))).toEqual(new Set([a, s])); // not Annabel, not c (committed by Ann)
  expect(await hashes({ authors: ['J. (Jay) Doe'] })).toEqual([j]);
  expect(await hashes({ authors: ['J'] })).toEqual([]);
  expect(await hashes({ authors: ['J. (Jay) D.e'] })).toEqual([]); // `.` is literal
  expect(await hashes({ authors: ['Annabel'] })).toEqual([c, b]);
});

it('several authors are ORed', async () => {
  const { a, s, j } = await authors();
  expect(new Set(await hashes({ authors: ['Ann', 'J. (Jay) Doe'] }))).toEqual(new Set([a, s, j]));
});

it('authors combine with branches and text (AND), and a hash match must be by a chosen author', async () => {
  const { a, s, b, j } = await authors();
  expect(await hashes({ authors: ['Ann'], branches: ['refs/heads/main'] })).toEqual([a]);
  expect(await hashes({ authors: ['Ann'], text: 'FIX' })).toEqual([s]);
  expect(new Set(await hashes({ authors: ['Annabel', 'J. (Jay) Doe'], text: 'fix', branches: ['refs/heads/main'] }))).toEqual(new Set([b, j]));
  expect(await hashes({ authors: ['Ann'], text: 'fix', branches: ['refs/heads/main'] })).toEqual([]);
  expect(await hashes({ authors: ['Ann'], text: b.slice(0, 8) })).toEqual([]);
  expect(await hashes({ authors: ['Annabel'], text: b.slice(0, 8) })).toEqual([b]);
});

it('text is still matched literally', async () => {
  repo = await createTestRepo();
  const x = await repo.commit('fix(core) [a] $x ^y a\\b');
  await repo.commit('other');
  for (const text of ['fix(core)', '[a]', '$x', '^y', 'a\\b']) expect(await hashes({ text })).toEqual([x]);
  expect(await hashes({ text: '.*' })).toEqual([]);
});

it('listAuthors gives user.name and every distinct author on any ref, sorted', async () => {
  await authors();
  await repo.git('checkout', '-q', 'side');
  await repo.commit('only on side', { author: 'bob' }); // lower case: byte order would put it after Test
  await repo.git('checkout', '-q', 'main');
  expect(await listAuthors(repo.dir)).toEqual({ me: 'Test', authors: ['Ann', 'Annabel', 'bob', 'J. (Jay) Doe', 'Test'] });
});
