import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { listCommits, type LogFilter } from '../../src/core/git';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());

const hashes = async (filter: LogFilter, page: { skip?: number; limit?: number } = {}) =>
  (await listCommits(repo.dir, { ...page, filter })).map((c) => c.hash);

/** Writes an empty-tree commit on HEAD's parent chain whose message is `${message} <n>`, trying n until `want(hash)`. Returns the hash. */
function forge(message: string, want: (hash: string) => boolean, parent?: string): string {
  const tree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'; // the empty tree
  for (let n = 0; ; n++) {
    const body = `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author T <t@example.com> 1704067200 +0000\ncommitter T <t@example.com> 1704067200 +0000\n\n${message} ${n}\n`;
    const hash = createHash('sha1').update(`commit ${Buffer.byteLength(body)}\0${body}`).digest('hex');
    if (!want(hash)) continue;
    execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo.dir, input: body });
    return hash;
  }
}

it('matches the full message (subject or body), ignoring case', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('Fix the PARSER');
  await repo.commit('unrelated');
  const c = await repo.commit('Refactor\n\nthe parser was slow');
  const d = await repo.commit('parser: tidy');
  expect(await hashes({ text: 'parser' })).toEqual([d, c, a]);
  expect(await hashes({ text: 'PaRsEr' })).toEqual([d, c, a]);
  expect(await hashes({ text: 'was slow' })).toEqual([c]);
  expect(await hashes({})).toHaveLength(4);
  expect(await hashes({ text: '' })).toHaveLength(4);
});

it('matches regex characters literally', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('fix(core): x');
  await repo.commit('fix core');
  await repo.commit('fixcore');
  expect(await hashes({ text: 'fix(core)' })).toEqual([a]);
  expect(await hashes({ text: '.*' })).toEqual([]);
});

it('a unique hash prefix lists that commit first, once, then the message matches', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  const b = await repo.commit('B');
  const prefix = a.slice(0, 7);
  const c = await repo.commit(`Revert ${prefix}`);
  await repo.commit('D');
  expect(await hashes({ text: prefix })).toEqual([a, c]);
  expect(await hashes({ text: a.slice(0, 7).toUpperCase() })).toEqual([a, c]);
  expect(await hashes({ text: a })).toEqual([a]); // all 40 chars
  expect(await hashes({ text: b.slice(0, 4) })).toEqual([b]);
});

it('a hash prefix that is ambiguous, unknown, unlisted or not hex falls back to message matching, without error', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  const head = await repo.commit('B');
  const prefix = a.slice(0, 4);
  forge('twin', (h) => h.startsWith(prefix)); // a second commit object with a's 4-char prefix
  await expect(repo.git('rev-parse', '--verify', '-q', `${prefix}^{commit}`)).rejects.toThrow();
  const mention = await repo.commit(`mentions ${prefix}`);
  expect(await hashes({ text: prefix })).toEqual([mention]);
  expect(await hashes({ text: a.slice(0, 8) })).toEqual([a]); // longer prefix: unique again

  // Unlisted: a dangling commit (on no ref) isn't shown even though it resolves.
  const dangling = forge('dangling', () => true, head);
  expect((await repo.git('rev-parse', '--verify', '-q', `${dangling.slice(0, 8)}^{commit}`)).trim()).toBe(dangling);
  expect(await hashes({ text: dangling.slice(0, 8) })).toEqual([]);

  const unknown = ['0000', 'ffff', 'dead', 'beef'].find((x) => ![a, head, mention, dangling].some((h) => h.startsWith(x)))!;
  expect(await hashes({ text: unknown })).toEqual([]);
  expect(await hashes({ text: 'xyz1' })).toEqual([]);
  expect(await hashes({ text: 'abc' })).toEqual([]); // 3 chars: too short for a hash
});

it('paging a result led by a hash match has no duplicates or gaps, whichever match the hash commit sits between', async () => {
  repo = await createTestRepo();
  const word = 'c0de';
  await repo.commit(`${word} one`);
  await repo.commit('skip me');
  await repo.commit(`${word} two`);
  // The hash commit's own message also matches, so it is a message match in the middle of the list too.
  const hit = forge(word, (h) => h.startsWith(word), await repo.git('rev-parse', 'HEAD').then((s) => s.trim()));
  await repo.git('reset', '-q', '--hard', hit);
  await repo.commit(`${word} three`);
  await repo.commit('skip me too');
  await repo.commit(`${word} four`);

  const matches = (await repo.git('log', '--format=%H', '--topo-order', '-i', '-F', `--grep=${word}`, 'HEAD')).trim().split('\n');
  expect(matches).toHaveLength(5);
  expect(matches.indexOf(hit)).toBe(2);
  const all = await hashes({ text: word });
  expect(all).toEqual([hit, ...matches.filter((h) => h !== hit)]);
  for (const limit of [1, 2, 3]) {
    const pages: string[] = [];
    for (let skip = 0; skip < 8; skip += limit) pages.push(...await hashes({ text: word }, { skip, limit }));
    expect(pages, `limit ${limit}`).toEqual(all);
  }
  // A page cut short only at the end, so the caller can tell "end of list".
  expect(await hashes({ text: word }, { skip: 0, limit: 3 })).toHaveLength(3);
  expect(await hashes({ text: word }, { skip: 3, limit: 3 })).toHaveLength(2);
}, 30_000); // forge() brute-forces a 4-hex-digit hash prefix (~65k tries): too slow for the default 5s when files run in parallel
