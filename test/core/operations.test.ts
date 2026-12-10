import { afterEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { currentBranch } from '../../src/core/git';
import { fakePrompts } from './fakePrompts';
import { commandArgs, NotifyError, operations, runOperation } from '../../src/core/operations';
import { createTestRepo, type TestRepo } from './testRepo';

let repo: TestRepo;
afterEach(() => repo?.dispose());
const rev = async (ref: string) => (await repo.git('rev-parse', '--verify', ref)).trim();
/** Makes `main`'s upstream `origin/main` at `hash`, so commits up to it count as pushed. */
const pushedUpTo = async (hash: string) => {
  await repo.git('update-ref', 'refs/remotes/origin/main', hash);
  await repo.git('remote', 'add', 'origin', 'https://example.invalid/r.git');
  await repo.git('config', 'branch.main.remote', 'origin');
  await repo.git('config', 'branch.main.merge', 'refs/heads/main');
};

it('checkout of a commit with two branches asks pickBranch; cancelling replies nothing and changes nothing', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  await repo.commit('B');
  await repo.git('branch', 'x', a);
  await repo.git('branch', 'y', a);
  const { prompts, calls } = fakePrompts({ pickBranch: async () => undefined });
  expect(await runOperation(repo.dir, 'checkout', { hash: a }, prompts)).toBeUndefined();
  expect(calls).toEqual([['pickBranch', ['x', 'y']]]);
  expect(await currentBranch(repo.dir)).toBe('main');

  const picked = fakePrompts({ pickBranch: async () => 'y' });
  expect(await runOperation(repo.dir, 'checkout', { hash: a }, picked.prompts)).toEqual({ type: 'refresh' });
  expect(await currentBranch(repo.dir)).toBe('y');
});

it('checkout blocked by local changes asks confirmStash; yes stashes, moves HEAD and warns when the pop conflicts', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  await repo.commit('B', { files: { 'f.txt': 'b\n' } });
  await writeFile(join(repo.dir, 'f.txt'), 'dirty\n');
  const warned: string[] = [];
  const { prompts, calls } = fakePrompts({ confirmStash: async () => true, warn: (m) => warned.push(m) });
  expect(await runOperation(repo.dir, 'checkout', { hash: a }, prompts)).toEqual({ type: 'refresh' });
  expect(calls.map(([name]) => name)).toEqual(['confirmStash', 'warn']);
  expect(calls[0]![1]).toMatch(/f\.txt/);
  expect(await rev('HEAD')).toBe(a);
  expect(await repo.git('show', 'stash@{0}:f.txt')).toBe('dirty\n');
  expect(warned).toHaveLength(1);
});

it('checkout: no to Stash & Checkout replies nothing and touches nothing; any other refusal is thrown', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  const b = await repo.commit('B', { files: { 'f.txt': 'b\n' } });
  await writeFile(join(repo.dir, 'f.txt'), 'dirty\n');
  const { prompts } = fakePrompts({ confirmStash: async () => false });
  expect(await runOperation(repo.dir, 'checkout', { hash: a }, prompts)).toBeUndefined();
  expect(await rev('HEAD')).toBe(b);
  expect(await readFile(join(repo.dir, 'f.txt'), 'utf8')).toBe('dirty\n');
  expect(await repo.git('stash', 'list')).toBe('');
  await expect(runOperation(repo.dir, 'checkout', { hash: 'not-a-hash' }, prompts)).rejects.toThrow(NotifyError);
});

it('revert of a merge replies with a refusal', async () => {
  repo = await createTestRepo();
  await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  await repo.git('checkout', '-q', '-b', 'side');
  await repo.commit('S', { files: { 's.txt': 's\n' } });
  await repo.git('checkout', '-q', 'main');
  await repo.commit('M', { files: { 'm.txt': 'm\n' } });
  const merge = await repo.merge('side');
  const reply = await runOperation(repo.dir, 'revert', { hashes: [merge] }, fakePrompts().prompts);
  expect(reply?.type).toBe('refusal');
  expect(reply).toMatchObject({ message: expect.stringMatching(/merge/) });
  expect(await rev('HEAD')).toBe(merge);
});

it('edit message on a pushed commit asks confirmForcePush; no replies nothing, yes replies edited', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  await pushedUpTo(a);
  const { prompts, calls } = fakePrompts({ confirmForcePush: async () => false });
  expect(await runOperation(repo.dir, 'editMessage', { hash: a, message: 'x' }, prompts)).toBeUndefined();
  expect(calls).toEqual([['confirmForcePush', a, 'Edit']]);
  expect(await rev('HEAD')).toBe(a);

  const yes = fakePrompts({ confirmForcePush: async () => true });
  const reply = await runOperation(repo.dir, 'editMessage', { hash: a, message: 'x' }, yes.prompts);
  expect(reply).toEqual({ type: 'edited', hash: a, newHash: await rev('HEAD') });
  expect(await repo.git('log', '-1', '--format=%B')).toBe('x\n\n');
});

it('edit message on an unpushed commit asks nothing', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  const { prompts, calls } = fakePrompts();
  expect(await runOperation(repo.dir, 'editMessage', { hash: a, message: 'y' }, prompts)).toMatchObject({ type: 'edited', hash: a });
  expect(calls).toEqual([]);
});

it('new branch asks askRefName with a validate that rejects an invalid or taken name; then creates and switches', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A');
  await repo.commit('B');
  let validate: ((name: string) => Promise<string | undefined>) | undefined;
  const { prompts, calls } = fakePrompts({ askRefName: async (_kind, v) => ((validate = v), 'feat') });
  expect(await runOperation(repo.dir, 'newBranch', { hash: a }, prompts)).toEqual({ type: 'refresh' });
  expect(calls[0]!.slice(0, 2)).toEqual(['askRefName', 'branch']);
  expect(await validate!('a..b')).toBe('Not a valid branch name');
  expect(await validate!('feat')).toBe("A branch named 'feat' already exists");
  expect(await validate!('ok')).toBeUndefined();
  expect(await currentBranch(repo.dir)).toBe('feat');
  expect(await rev('HEAD')).toBe(a);

  expect(await runOperation(repo.dir, 'newTag', { hash: a }, fakePrompts({ askRefName: async () => undefined }).prompts)).toBeUndefined();
  expect(await repo.git('tag')).toBe('');
});

it('reset asks askResetMode; keep refused by git replies with git\'s reason; cancel replies nothing', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  const b = await repo.commit('B', { files: { 'f.txt': 'b\n' } });
  expect(await runOperation(repo.dir, 'reset', { hash: a }, fakePrompts({ askResetMode: async () => undefined }).prompts)).toBeUndefined();
  await writeFile(join(repo.dir, 'f.txt'), 'dirty\n');
  const { prompts, calls } = fakePrompts({ askResetMode: async () => 'keep' });
  const reply = await runOperation(repo.dir, 'reset', { hash: a }, prompts);
  expect(calls).toEqual([['askResetMode']]);
  expect(reply).toMatchObject({ type: 'refusal', message: expect.stringMatching(/f\.txt/) });
  expect(await rev('HEAD')).toBe(b);
});

it('undo commit on HEAD replies refresh; a pushed HEAD asks confirmForcePush first', async () => {
  repo = await createTestRepo();
  await repo.commit('A');
  const b = await repo.commit('B');
  const c = await repo.commit('C');
  const { prompts, calls } = fakePrompts();
  expect(await runOperation(repo.dir, 'undoCommit', { hash: c }, prompts)).toEqual({ type: 'refresh' });
  expect(calls).toEqual([]);
  expect(await rev('HEAD')).toBe(b);
  await repo.git('reset', '-q', '--soft', c);
  await pushedUpTo(c);
  const no = fakePrompts({ confirmForcePush: async () => false });
  expect(await runOperation(repo.dir, 'undoCommit', { hash: c }, no.prompts)).toBeUndefined();
  expect(no.calls).toEqual([['confirmForcePush', c, 'Undo']]);
  expect(await rev('HEAD')).toBe(c);
});

it('cherry-pick replies refresh; continue and abort with nothing in progress reply with a refusal', async () => {
  repo = await createTestRepo();
  const a = await repo.commit('A', { files: { 'f.txt': 'a\n' } });
  await repo.git('checkout', '-q', '-b', 'side');
  const s = await repo.commit('S', { files: { 's.txt': 's\n' } });
  await repo.git('checkout', '-q', 'main');
  const none = fakePrompts().prompts;
  expect(await runOperation(repo.dir, 'cherryPick', { hashes: [a] }, none)).toMatchObject({ type: 'refusal' }); // already in main
  expect(await runOperation(repo.dir, 'cherryPick', { hashes: [s] }, none)).toEqual({ type: 'refresh' });
  expect(await repo.git('log', '-1', '--format=%s')).toBe('S\n');
  expect(await runOperation(repo.dir, 'sequencerContinue', {}, none)).toMatchObject({ type: 'refusal' });
  expect(await runOperation(repo.dir, 'sequencerAbort', {}, none)).toMatchObject({ type: 'refusal' });
});

it('command arguments are the params in order', () => {
  expect(commandArgs('editMessage', ['h', 'm'])).toEqual({ hash: 'h', message: 'm' });
  expect(commandArgs('revert', [['h']])).toEqual({ hashes: ['h'] });
  expect(commandArgs('sequencerAbort', [])).toEqual({});
});

it('the table ids match package.json\'s operation commands, both ways', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string }[] } };
  // Commands that aren't operations: the history view's internals, and actions that don't change the repository.
  const notOperations = ['stagehand.showCurrentBranch', 'stagehand.copyRevision', 'stagehand.compareWithLocal'];
  const contributed = pkg.contributes.commands.map((c) => c.command)
    .filter((c) => !c.startsWith('stagehand.history.') && !notOperations.includes(c));
  expect(contributed.sort()).toEqual(Object.keys(operations).map((id) => `stagehand.${id}`).sort());
});
