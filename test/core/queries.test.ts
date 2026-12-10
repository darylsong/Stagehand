import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historySnapshot } from '../../src/core/git';
import { answerQuery, isQuery } from '../../src/core/queries';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());
const missing = 'f'.repeat(40); // well-formed, but no such commit

/** main: A (adds a.txt), B (changes it). */
async function history() {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { 'a.txt': 'a\n' } });
  const b = await repo.commit('B', { files: { 'a.txt': 'b\n' } });
  return { a, b };
}

it('a first page is a snapshot echoing seq and limit', async () => {
  await history();
  const reply = await answerQuery(repo.dir, { type: 'loadCommits', skip: 0, limit: 1000, seq: 4, filter: { text: 'b' } });
  expect(reply).toEqual({ type: 'snapshot', seq: 4, limit: 1000, ...(await historySnapshot(repo.dir, { limit: 1000, filter: { text: 'b' } })) });
  expect(reply.type === 'snapshot' && reply.commits.map((c) => c.subject)).toEqual(['B']);
});

it('skip > 0 is a later page of commits echoing seq and limit', async () => {
  const { a } = await history();
  const reply = await answerQuery(repo.dir, { type: 'loadCommits', skip: 1, limit: 1, seq: 5 });
  expect(reply.type).toBe('commits');
  expect(reply).toMatchObject({ skip: 1, limit: 1, seq: 5 });
  expect(reply.type === 'commits' && reply.commits.map((c) => c.hash)).toEqual([a]);
  expect('stopped' in reply).toBe(false);
});

it('a first page in a directory that is not a repo is the whole-view error with its kind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stagehand-norepo-'));
  expect(await answerQuery(dir, { type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }))
    .toEqual({ type: 'error', kind: 'not-repo', message: 'Not a git repository' });
});

it('commitDetails gives the details, or the hash and an error for a missing commit', async () => {
  const { a } = await history();
  const ok = await answerQuery(repo.dir, { type: 'commitDetails', hash: a });
  expect(ok.type === 'details' && 'details' in ok && ok.details.message).toBe('A');
  const bad = await answerQuery(repo.dir, { type: 'commitDetails', hash: missing });
  expect(bad).toMatchObject({ type: 'details', hash: missing, error: expect.any(String) });
  expect('details' in bad).toBe(false);
});

it('branchesContaining gives the branches, or none and an error', async () => {
  const { a } = await history();
  expect(await answerQuery(repo.dir, { type: 'branchesContaining', hash: a })).toEqual({ type: 'branches', hash: a, branches: ['main'] });
  expect(await answerQuery(repo.dir, { type: 'branchesContaining', hash: missing }))
    .toEqual({ type: 'branches', hash: missing, branches: [], error: expect.stringMatching(/.+/) });
});

it('changedFiles with one hash gives its files, or none and an error', async () => {
  const { a } = await history();
  expect(await answerQuery(repo.dir, { type: 'changedFiles', hash: a }))
    .toEqual({ type: 'changedFiles', hash: a, files: [{ status: 'A', path: 'a.txt', binary: false }] });
  expect(await answerQuery(repo.dir, { type: 'changedFiles', hash: missing }))
    .toEqual({ type: 'changedFiles', hash: missing, files: [], error: expect.stringMatching(/.+/) });
});

it('changedFiles with several hashes gives the combined list, or none and an error', async () => {
  const { a, b } = await history();
  expect(await answerQuery(repo.dir, { type: 'changedFiles', hashes: [b, a] }))
    .toEqual({ type: 'changedFiles', hash: [b, a], files: [{ status: 'A', path: 'a.txt', binary: false, target: b }], gap: 0 });
  const bad = await answerQuery(repo.dir, { type: 'changedFiles', hashes: [missing, a] });
  expect(bad).toMatchObject({ type: 'changedFiles', hash: [missing, a], files: [], error: expect.stringMatching(/.+/) });
});

it('isQuery is true for the four reads only', () => {
  expect(isQuery({ type: 'loadCommits', skip: 0, limit: 1, seq: 1 })).toBe(true);
  expect(isQuery({ type: 'commitDetails', hash: 'x' })).toBe(true);
  expect(isQuery({ type: 'branchesContaining', hash: 'x' })).toBe(true);
  expect(isQuery({ type: 'changedFiles', hashes: ['x'] })).toBe(true);
  expect(isQuery({ type: 'checkout', hash: 'x' })).toBe(false);
  expect(isQuery({ type: 'openDiff', hash: 'x', file: { status: 'M', path: 'p', binary: false }, preview: true })).toBe(false);
});

it('the Command Palette hides exactly the commands that need a commit', async () => {
  const pkg = JSON.parse(await readFile(join(__dirname, '../../package.json'), 'utf8')) as {
    contributes: { commands: { command: string }[]; menus: { commandPalette: { command: string; when: string }[] } };
  };
  const palette = pkg.contributes.menus.commandPalette;
  expect(palette.every((m) => m.when === 'false')).toBe(true);
  expect(palette.map((m) => m.command).sort()).toEqual([
    'checkout', 'copyRevision', 'compareWithLocal', 'editMessage', 'newBranch', 'newTag', 'reset', 'undoCommit', 'revert', 'cherryPick', 'history.openDiff',
  ].map((c) => `stagehand.${c}`).sort());
  const hidden = new Set(palette.map((m) => m.command));
  expect(pkg.contributes.commands.map((c) => c.command).filter((c) => !hidden.has(c)).sort())
    .toEqual(['stagehand.sequencerAbort', 'stagehand.sequencerContinue', 'stagehand.showCurrentBranch']);
});
