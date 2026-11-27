import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChangedFile, Commit, CommitDetails, Ref, ResetMode } from '../core/git';
import { CHERRY_PICK_DIRTY, gitError, REVERT_DIRTY, STASH_KEPT } from '../core/git';
import type { ToExtension, ToWebview } from '../core/protocol';
import { handleMessage, historyView, repoDir, vscodePrompts, watchRepo, webviewHtml } from '../extension/extension';
import { fakePrompts } from '../core/fakePrompts';
import type { Prompts } from '../core/operations';

// Workspace repo (.vscode-test.mjs): "init" adds file.txt ("old"), "modify" changes it to "new".
const commitNamed = async (subject: string) =>
  (await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { skip: 0, limit: 1000 })).find((c) => c.subject === subject)!;

suite('stagehand.showCurrentBranch', () => {
  test('returns the branch of the workspace repo', async () => {
    // Workspace is a temp repo created in .vscode-test.mjs on branch "integration-branch".
    const branch = await vscode.commands.executeCommand<string>('stagehand.showCurrentBranch');
    assert.strictEqual(branch, 'integration-branch');
  });
});

suite('stagehand.history', () => {
  test('the view can be focused', async () => {
    await vscode.commands.executeCommand('stagehand.history.focus');
  });

  test('loadCommits returns the workspace commits newest first', async () => {
    const commits = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { skip: 0, limit: 1000 });
    assert.deepStrictEqual(commits.map((c) => c.subject), ['modify', 'init']);
  });

  test('commitDetails returns the init commit with its full message', async () => {
    const init = await commitNamed('init');
    const details = await vscode.commands.executeCommand<CommitDetails>('stagehand.history.commitDetails', init!.hash);
    assert.strictEqual(details.subject, 'init');
    assert.strictEqual(details.message, 'init');
    assert.strictEqual(details.hash, init!.hash);
    assert.strictEqual(details.authorEmail, 't@t');
  });

  test('branchesContaining returns the branches that contain the init commit', async () => {
    const init = await commitNamed('init');
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.history.branchesContaining', init!.hash), ['integration-branch']);
  });

  test('changedFiles returns the file the init commit added', async () => {
    const init = await commitNamed('init');
    const files = await vscode.commands.executeCommand<ChangedFile[]>('stagehand.history.changedFiles', init!.hash);
    assert.deepStrictEqual(files, [{ status: 'A', path: 'file.txt', binary: false }]);
  });

  test('changedFiles with two hashes returns the combined list', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    const result = await vscode.commands.executeCommand('stagehand.history.changedFiles', [modify.hash, init.hash]);
    // init added file.txt and modify changed it: added overall, from nothing (init is a root) to modify.
    assert.deepStrictEqual(result, { files: [{ status: 'A', path: 'file.txt', binary: false, target: modify.hash }], gap: 0 });
  });

  const activeDiff = () => {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(tab?.input instanceof vscode.TabInputTextDiff, 'active tab is a diff');
    return { tab, input: tab.input };
  };
  const text = async (uri: vscode.Uri) => (await vscode.workspace.openTextDocument(uri)).getText();

  test('openDiff shows parent and commit content of a modified file in a preview diff tab', async () => {
    const modify = await commitNamed('modify');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('stagehand.history.openDiff', modify.hash, { status: 'M', path: 'file.txt', binary: false });
    const { tab, input } = activeDiff();
    assert.strictEqual(input.original.scheme, 'stagehand');
    assert.strictEqual(await text(input.original), 'old\n');
    assert.strictEqual(await text(input.modified), 'new\n');
    assert.strictEqual(tab.label, `file.txt (${modify.hash.slice(0, 8)})`);
    assert.strictEqual(tab.isPreview, true);
  });

  test('openDiff with preview false pins the tab; an added file has an empty left side', async () => {
    const init = await commitNamed('init');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('stagehand.history.openDiff', init.hash, { status: 'A', path: 'file.txt', binary: false }, false);
    const { tab, input } = activeDiff();
    assert.strictEqual(await text(input.original), '');
    assert.strictEqual(await text(input.modified), 'old\n');
    assert.strictEqual(tab.isPreview, false);
  });

  test('openDiff puts a rename\'s old path on the left and the new path on the right; a missing side is empty', async () => {
    // Synthetic rename on "modify": file.txt (exists in the parent) -> gone.txt (exists nowhere, so the right is empty).
    const modify = await commitNamed('modify');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('stagehand.history.openDiff', modify.hash, { status: 'R', oldPath: 'file.txt', path: 'gone.txt', binary: false });
    const { input } = activeDiff();
    assert.strictEqual(input.original.path, '/file.txt');
    assert.strictEqual(input.modified.path, '/gone.txt');
    assert.strictEqual(await text(input.original), 'old\n');
    assert.strictEqual(await text(input.modified), '');
  });

  test('openDiff of a combined-list file opens the base..target range diff', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const file = { status: 'M', path: 'file.txt', binary: false, base: init.hash, target: modify.hash };
    // The hash argument is ignored for a range: pass init so a single-commit diff would show '' on the left.
    await vscode.commands.executeCommand('stagehand.history.openDiff', init.hash, file);
    const { tab, input } = activeDiff();
    assert.strictEqual(await text(input.original), 'old\n');
    assert.strictEqual(await text(input.modified), 'new\n');
    assert.strictEqual(tab.label, `file.txt (${init.hash.slice(0, 8)}..${modify.hash.slice(0, 8)})`);
  });

  test('openDiff opens nothing for a binary file', async () => {
    const modify = await commitNamed('modify');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('stagehand.history.openDiff', modify.hash, { status: 'M', path: 'file.txt', binary: true });
    assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab, undefined);
  });
});

suite('webview message handling', () => {
  test('the protocol rejects a misspelled type or a missing field when type-checked', () => {
    const bad: unknown[] = [
      // @ts-expect-error misspelled type
      { type: 'comitDetails', hash: 'abc' } satisfies ToExtension,
      // @ts-expect-error revert needs hashes
      { type: 'revert' } satisfies ToExtension,
      // @ts-expect-error misspelled type
      { type: 'refusl', message: 'x' } satisfies ToWebview,
      // @ts-expect-error a refusal needs its message
      { type: 'refusal' } satisfies ToWebview,
    ];
    assert.strictEqual(bad.length, 4);
  });

  test('a first-page loadCommits replies with one snapshot: commits, refs, authors and the applied filter', async () => {
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, (r) => replies.push(r));
    assert.strictEqual(replies.length, 1);
    const reply = replies[0];
    assert.ok(reply?.type === 'snapshot');
    assert.strictEqual(reply.seq, 1);
    assert.strictEqual(reply.limit, 1000); // the webview tells "end of history" from a reply shorter than its limit
    assert.deepStrictEqual(reply.refs, [{ kind: 'head', name: 'HEAD', full: 'HEAD' }, { kind: 'branch', name: 'integration-branch', full: 'refs/heads/integration-branch' }]);
    assert.deepStrictEqual(reply.authors.authors, ['t']);
    assert.deepStrictEqual(reply.appliedFilter, {});
    assert.strictEqual(reply.stopped, undefined);
    assert.deepStrictEqual(reply.commits.map((c) => c.subject), ['modify', 'init']);
    // Labels and the HEAD marker reach the webview as structured refs: the tip carries the current branch.
    assert.deepStrictEqual(reply.commits.map((c) => c.refs), [[{ kind: 'branch', name: 'integration-branch', full: 'refs/heads/integration-branch', current: true }], []]);
  });

  test('a saved branch that is gone: one snapshot with appliedFilter {} and every commit; a later page replies with commits', async () => {
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 2, filter: { branches: ['refs/heads/gone'] } }, (r) => replies.push(r));
    assert.strictEqual(replies.length, 1);
    const snap = replies[0];
    assert.ok(snap?.type === 'snapshot');
    assert.strictEqual(snap.seq, 2);
    assert.strictEqual(snap.limit, 1000);
    assert.deepStrictEqual(snap.appliedFilter, {});
    assert.deepStrictEqual(snap.commits.map((c) => c.subject), ['modify', 'init']);
    const later: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 1000, limit: 1000, seq: 3 }, (r) => later.push(r));
    assert.deepStrictEqual(later, [{ type: 'commits', skip: 1000, limit: 1000, seq: 3, commits: [] }]);
    const page = later[0];
    assert.ok(page?.type === 'commits');
    assert.strictEqual(page.seq, 3);
    assert.strictEqual(page.limit, 1000);
    assert.ok(!('stopped' in page));
  });

  test('loadCommits includes commits reachable only from a remote-tracking branch or only from a tag', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repoDir() }).toString().trim();
    const tree = git('rev-parse', 'HEAD^{tree}');
    const remoteOnly = git('commit-tree', tree, '-p', 'HEAD', '-m', 'remote only');
    const tagOnly = git('commit-tree', tree, '-p', 'HEAD', '-m', 'tag only');
    git('update-ref', 'refs/remotes/origin/integration-remote', remoteOnly);
    git('tag', 'integration-tag-only', tagOnly);
    try {
      const replies: ToWebview[] = [];
      await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, (r) => replies.push(r));
      const reply = replies[0];
      assert.ok(reply?.type === 'snapshot');
      const { commits } = reply;
      const refsOf = (hash: string) => commits.find((c) => c.hash === hash)?.refs;
      assert.deepStrictEqual(refsOf(remoteOnly), [{ kind: 'remote', name: 'origin/integration-remote', full: 'refs/remotes/origin/integration-remote' }]);
      assert.deepStrictEqual(refsOf(tagOnly), [{ kind: 'tag', name: 'integration-tag-only', full: 'refs/tags/integration-tag-only' }]);
      assert.strictEqual(commits.length, 4);
    } finally {
      git('update-ref', '-d', 'refs/remotes/origin/integration-remote');
      git('tag', '-d', 'integration-tag-only');
    }
  });

  test('loadCommits with skip/limit replies with that page of the real log', async () => {
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 1, limit: 1, seq: 1 }, (r) => replies.push(r));
    const reply = replies[0];
    assert.ok(reply?.type === 'commits');
    assert.strictEqual(reply.skip, 1);
    assert.strictEqual(reply.seq, 1);
    assert.strictEqual(reply.limit, 1);
    assert.deepStrictEqual(reply.commits.map((c) => c.subject), ['init']);
  });

  test('loadCommits with a text filter returns exactly the commits whose message contains it; the reply echoes seq', async () => {
    const all = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', {});
    for (const text of ['MOD', 'i', 'nothing like this']) {
      const want = all.filter((c) => c.subject.toLowerCase().includes(text.toLowerCase())).map((c) => c.hash);
      const got = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { filter: { text } });
      assert.deepStrictEqual(got.map((c) => c.hash), want, text);
    }
    assert.ok(all.some((c) => c.subject === 'modify'));
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 7, filter: { text: 'modify' } }, (r) => replies.push(r));
    const reply = replies[0];
    assert.ok(reply?.type === 'snapshot');
    assert.strictEqual(reply.seq, 7);
    assert.deepStrictEqual(reply.commits.map((c) => c.subject), ['modify']);
  });

  test('a failure replies with an error message', async () => {
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, (r) => replies.push(r), async () => {
      throw new Error('boom');
    });
    assert.deepStrictEqual(replies, [{ type: 'error', kind: 'git', message: 'boom' }]);
  });

  test('in the integration repo, loadCommits through the real command reports no error', async () => {
    const replies: { type: string }[] = [];
    await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, (r) => replies.push(r));
    assert.deepStrictEqual(replies.map((r) => r.type), ['snapshot']);
  });

  test('stagehand.history.refs lists the branches; loadCommits with a branch filter returns exactly git rev-list <branch>', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repoDir() }).toString().trim();
    const tree = git('rev-parse', 'HEAD^{tree}');
    const side = git('commit-tree', tree, '-p', 'HEAD~1', '-m', 'side only');
    git('update-ref', 'refs/heads/integration-side', side);
    git('update-ref', 'refs/remotes/origin/integration-side', side);
    try {
      const refs = await vscode.commands.executeCommand<Ref[]>('stagehand.history.refs');
      assert.deepStrictEqual(refs.map((r) => [r.kind, r.full]), [
        ['head', 'HEAD'], ['branch', 'refs/heads/integration-branch'], ['branch', 'refs/heads/integration-side'], ['remote', 'refs/remotes/origin/integration-side'],
      ]);
      for (const branch of ['integration-branch', 'integration-side']) {
        const got = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { filter: { branches: [`refs/heads/${branch}`] } });
        assert.deepStrictEqual(got.map((c) => c.hash), git('rev-list', '--topo-order', branch).split('\n'), branch);
      }
      // Through the webview's message: the filter reaches the command.
      const replies: { type: string; commits?: Commit[] }[] = [];
      await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, filter: { branches: ['refs/heads/integration-side'] } }, (r) => replies.push(r));
      assert.deepStrictEqual(replies[0]!.commits!.map((c) => c.hash), git('rev-list', '--topo-order', 'integration-side').split('\n'));
    } finally {
      git('update-ref', '-d', 'refs/heads/integration-side');
      git('update-ref', '-d', 'refs/remotes/origin/integration-side');
    }
  });

  test('stagehand.history.authors lists the authors; loadCommits with an author filter returns only that author\'s commits', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=J. (Jay) Doe', '-c', 'user.email=j@t', ...args], { cwd: repoDir() }).toString().trim();
    const jay = git('commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'by jay');
    git('update-ref', 'refs/heads/integration-jay', jay);
    try {
      const { authors } = await vscode.commands.executeCommand<{ me?: string; authors: string[] }>('stagehand.history.authors');
      assert.deepStrictEqual(authors, ['J. (Jay) Doe', 't']);
      for (const author of authors) {
        const got = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { filter: { authors: [author] } });
        assert.ok(got.length > 0, author);
        assert.ok(got.every((c) => c.authorName === author), author);
      }
      // Through the webview's message: the filter reaches the command.
      const replies: { type: string; commits?: Commit[] }[] = [];
      await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1, filter: { authors: ['J. (Jay) Doe'] } }, (r) => replies.push(r));
      assert.deepStrictEqual(replies[0]!.commits!.map((c) => c.hash), [jay]);
    } finally {
      git('update-ref', '-d', 'refs/heads/integration-jay');
    }
  });

  test('loadCommits with an author filter gives graphParents: a broken edge past a hidden commit, none below the oldest', async () => {
    const as = (name: string) => (...args: string[]) =>
      execFileSync('git', ['-c', `user.name=${name}`, '-c', 'user.email=g@t', ...args], { cwd: repoDir() }).toString().trim();
    const tree = as('t')('rev-parse', 'HEAD^{tree}');
    const g1 = as('Graph Probe')('commit-tree', tree, '-p', 'HEAD', '-m', 'g1');
    const hidden = as('t')('commit-tree', tree, '-p', g1, '-m', 'hidden');
    const g2 = as('Graph Probe')('commit-tree', tree, '-p', hidden, '-m', 'g2');
    as('t')('update-ref', 'refs/heads/integration-graph', g2);
    try {
      const got = await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { filter: { authors: ['Graph Probe'] } });
      assert.deepStrictEqual(got.map((c) => [c.hash, c.graphParents]), [[g2, [{ hash: g1, broken: true }]], [g1, []]]);
      assert.deepStrictEqual(got[0]!.parents, [hidden]);
    } finally {
      as('t')('update-ref', '-d', 'refs/heads/integration-graph');
    }
  });

  test('an error kind thrown by a command survives executeCommand and reaches the webview', async () => {
    const cmd = vscode.commands.registerCommand('stagehand.test.throwNotRepo', () => {
      throw gitError('not-repo');
    });
    try {
      const replies: ToWebview[] = [];
      await handleMessage({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 }, (r) => replies.push(r), (_c, ...args) =>
        vscode.commands.executeCommand('stagehand.test.throwNotRepo', ...args));
      assert.deepStrictEqual(replies, [{ type: 'error', kind: 'not-repo', message: 'Not a git repository' }]);
    } finally {
      cmd.dispose();
    }
  });

  test('with no workspace folder the repo lookup fails with the no-folder kind', () => {
    assert.throws(() => repoDir([]), { kind: 'no-folder', message: 'No folder open' });
  });

  test('commitDetails replies with the details from the command', async () => {
    const init = await commitNamed('init');
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'commitDetails', hash: init!.hash }, (r) => replies.push(r));
    assert.strictEqual(replies.length, 1);
    const reply = replies[0];
    assert.ok(reply?.type === 'details' && 'details' in reply);
    assert.strictEqual(reply.details.hash, init!.hash);
    assert.strictEqual(reply.details.message, 'init');
  });

  test('branchesContaining replies with the hash and the branches from the command', async () => {
    const init = await commitNamed('init');
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'branchesContaining', hash: init!.hash }, (r) => replies.push(r));
    assert.deepStrictEqual(replies, [{ type: 'branches', hash: init!.hash, branches: ['integration-branch'] }]);
  });

  test('changedFiles replies with the hash and the files from the command', async () => {
    const replies: ToWebview[] = [];
    const calls: unknown[][] = [];
    const files = [{ status: 'A', path: 'a.txt', binary: false }];
    await handleMessage({ type: 'changedFiles', hash: 'abc123' }, (r) => replies.push(r), async (...args) => {
      calls.push(args);
      return files;
    });
    assert.deepStrictEqual(calls, [['stagehand.history.changedFiles', 'abc123']]);
    assert.deepStrictEqual(replies, [{ type: 'changedFiles', hash: 'abc123', files }]);
  });

  test('changedFiles through the real command replies with the files of init', async () => {
    const init = await commitNamed('init');
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'changedFiles', hash: init!.hash }, (r) => replies.push(r));
    assert.deepStrictEqual(replies, [{ type: 'changedFiles', hash: init!.hash, files: [{ status: 'A', path: 'file.txt', binary: false }] }]);
  });

  test('changedFiles with a list of hashes through the real command replies with the combined list', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    const replies: ToWebview[] = [];
    const hashes = [modify.hash, init.hash];
    await handleMessage({ type: 'changedFiles', hashes }, (r) => replies.push(r));
    assert.deepStrictEqual(replies, [{ type: 'changedFiles', hash: hashes, files: [{ status: 'A', path: 'file.txt', binary: false, target: modify.hash }], gap: 0 }]);
  });

  test('changedFiles with a list of hashes passes the gap and the different-branches error through to the webview', async () => {
    const replies: ToWebview[] = [];
    const results = [{ files: [], gap: 3 }, { files: [], gap: 0, error: "Selected commits are on different branches; can't combine" }];
    for (const result of results) await handleMessage({ type: 'changedFiles', hashes: ['a1', 'b2'] }, (r) => replies.push(r), async () => result);
    assert.deepStrictEqual(replies, results.map((r) => ({ type: 'changedFiles', hash: ['a1', 'b2'], ...r })));
  });

  test('openDiff runs the command with hash, file and preview, and posts no reply', async () => {
    const calls: unknown[][] = [];
    const file = { status: 'M', path: 'a.txt', binary: false };
    await handleMessage({ type: 'openDiff', hash: 'abc123', file, preview: false }, () => assert.fail('no reply'), async (...args) => {
      calls.push(args);
    });
    assert.deepStrictEqual(calls, [['stagehand.history.openDiff', 'abc123', file, false]]);
  });

  test('openDiff through the real command opens the diff tab', async () => {
    const modify = await commitNamed('modify');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    const file = { status: 'M', path: 'file.txt', binary: false };
    await handleMessage({ type: 'openDiff', hash: modify.hash, file, preview: true }, () => assert.fail('no reply'));
    assert.ok(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff);
  });

  test('a failed openDiff, compareWithLocal, copyRevision or checkout lookup shows a VS Code error and posts nothing', async () => {
    const original = vscode.window.showErrorMessage;
    const shown: unknown[] = [];
    (vscode.window as { showErrorMessage: unknown }).showErrorMessage = (text: unknown) => {
      shown.push(text);
      return Promise.resolve(undefined);
    };
    try {
      const missing = 'f'.repeat(40); // well-formed, but no such commit
      const fail = () => assert.fail('posts nothing');
      await handleMessage({ type: 'openDiff', hash: missing, file: { status: 'M', path: 'file.txt', binary: false }, preview: true }, fail);
      await handleMessage({ type: 'compareWithLocal', hash: missing }, fail);
      await handleMessage({ type: 'checkout', hash: 'not-a-hash' }, fail);
      await handleMessage({ type: 'copyRevision', hashes: [missing] }, fail, async () => {
        throw new Error('clipboard unavailable');
      });
      assert.strictEqual(shown.length, 4);
      assert.ok(shown.every((t) => typeof t === 'string' && t.startsWith('Stagehand: ')), String(shown));
      assert.strictEqual(shown[3], 'Stagehand: clipboard unavailable');
    } finally {
      (vscode.window as { showErrorMessage: unknown }).showErrorMessage = original;
    }
  });

  test('commitDetails, branchesContaining and changedFiles with a bad hash reply with an error for the details pane', async () => {
    const missing = 'f'.repeat(40);
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'commitDetails', hash: missing }, (r) => replies.push(r));
    await handleMessage({ type: 'branchesContaining', hash: missing }, (r) => replies.push(r));
    await handleMessage({ type: 'changedFiles', hash: missing }, (r) => replies.push(r));
    // git's text varies by version; only its presence is checked.
    const errors = replies.map((r) => ('error' in r ? r.error : undefined));
    assert.ok(errors.every(Boolean), String(errors));
    assert.deepStrictEqual(replies.map((r) => ({ ...r, error: undefined })), [
      { type: 'details', hash: missing, error: undefined },
      { type: 'branches', hash: missing, branches: [], error: undefined },
      { type: 'changedFiles', hash: missing, files: [], error: undefined },
    ]);
  });

  test('stagehand.copyRevision puts the hashes, space-joined, on the clipboard and says Copied in the status bar', async () => {
    const statusBar = vscode.window.setStatusBarMessage;
    const shown: unknown[] = [];
    (vscode.window as { setStatusBarMessage: unknown }).setStatusBarMessage = (...args: unknown[]) => {
      shown.push(args[0]);
      return { dispose() {} };
    };
    try {
      await vscode.env.clipboard.writeText('');
      await vscode.commands.executeCommand('stagehand.copyRevision', ['a'.repeat(40), 'b'.repeat(40)]);
      assert.strictEqual(await vscode.env.clipboard.readText(), `${'a'.repeat(40)} ${'b'.repeat(40)}`);
      assert.deepStrictEqual(shown, ['Copied']);
    } finally {
      (vscode.window as { setStatusBarMessage: unknown }).setStatusBarMessage = statusBar;
    }
  });

  test('a copyRevision message runs stagehand.copyRevision with the hashes', async () => {
    await vscode.env.clipboard.writeText('');
    await handleMessage({ type: 'copyRevision', hashes: ['c'.repeat(40), 'd'.repeat(40)] }, () => assert.fail('no reply'));
    assert.strictEqual(await vscode.env.clipboard.readText(), `${'c'.repeat(40)} ${'d'.repeat(40)}`);
  });

  test('stagehand.compareWithLocal opens a multi-diff tab: commit (stagehand:) against disk (file:), untracked included', async () => {
    const init = await commitNamed('init');
    const untracked = join(repoDir(), 'compare-untracked.txt');
    writeFileSync(untracked, 'u\n');
    try {
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      await vscode.commands.executeCommand('stagehand.compareWithLocal', init.hash);
      const text = async (uri: vscode.Uri) => (await vscode.workspace.openTextDocument(uri)).getText();
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      // VS Code appends the file count to the title we pass.
      assert.match(tab?.label ?? '', new RegExp(`^${init.hash.slice(0, 8)} ↔ Local( \\(\\d+ files?\\))?$`));
      // TabInputTextMultiDiff is newer than our @types/vscode; read its textDiffs structurally.
      const diffs = (tab?.input as { textDiffs?: { original: vscode.Uri; modified: vscode.Uri }[] }).textDiffs;
      assert.ok(diffs, 'active tab is a multi-diff editor');
      const byPath = new Map(diffs.map((d) => [d.modified.path, d]));
      const file = byPath.get(vscode.Uri.file(join(repoDir(), 'file.txt')).path)!;
      assert.strictEqual(file.original.scheme, 'stagehand');
      assert.strictEqual(file.modified.scheme, 'file');
      assert.strictEqual(await text(file.original), 'old\n');
      const added = byPath.get(vscode.Uri.file(untracked).path)!;
      assert.strictEqual(await text(added.original), '');
      assert.strictEqual(diffs.length, 2);
    } finally {
      rmSync(untracked);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  const compareDiffs = async (hash: string) => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('stagehand.compareWithLocal', hash);
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input as { textDiffs?: { original: vscode.Uri; modified: vscode.Uri }[] };
    assert.ok(input?.textDiffs, 'active tab is a multi-diff editor');
    return input.textDiffs;
  };

  test('compareWithLocal leaves binary files out of the multi-diff', async () => {
    const init = await commitNamed('init');
    const binary = join(repoDir(), 'compare-binary.bin');
    writeFileSync(binary, Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    try {
      const diffs = await compareDiffs(init.hash);
      assert.deepStrictEqual(diffs.map((d) => d.modified.path), [vscode.Uri.file(join(repoDir(), 'file.txt')).path]);
    } finally {
      rmSync(binary);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('compareWithLocal shows a renamed file against its old path at the commit', async () => {
    const modify = await commitNamed('modify');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir() });
    git('mv', 'file.txt', 'compare-renamed.txt');
    try {
      const diffs = await compareDiffs(modify.hash);
      assert.strictEqual(diffs.length, 1);
      const [d] = diffs as [{ original: vscode.Uri; modified: vscode.Uri }];
      assert.strictEqual(d.modified.path, vscode.Uri.file(join(repoDir(), 'compare-renamed.txt')).path);
      assert.strictEqual(d.original.scheme, 'stagehand');
      assert.strictEqual((await vscode.workspace.openTextDocument(d.original)).getText(), 'new\n');
    } finally {
      git('mv', 'compare-renamed.txt', 'file.txt');
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('a compareWithLocal message runs stagehand.compareWithLocal with the hash', async () => {
    const init = await commitNamed('init');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await handleMessage({ type: 'compareWithLocal', hash: init.hash }, () => assert.fail('no reply'));
    assert.match(vscode.window.tabGroups.activeTabGroup.activeTab?.label ?? '', new RegExp(`^${init.hash.slice(0, 8)} ↔ Local`));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test('copy writes the text to the clipboard', async () => {
    await vscode.env.clipboard.writeText('');
    await handleMessage({ type: 'copy', text: 'abc123' }, () => assert.fail('copy posts no reply'));
    assert.strictEqual(await vscode.env.clipboard.readText(), 'abc123');
  });
});

suite('webview HTML', () => {
  // Compiled tests live in out/test; the built webview is in out/webview.
  const built = resolve(__dirname, '..', 'webview');

  test('has a CSP allowing only extension scripts and inline styles', () => {
    const html = webviewHtml(built, 'https://x.test/main.js', 'https://x.test');
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(html)?.[1];
    assert.strictEqual(csp, "default-src 'none'; script-src https://x.test; style-src 'unsafe-inline';");
    assert.match(html, /<script src="https:\/\/x\.test\/main\.js"><\/script>/);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, 'no inline scripts');
  });

  test('shows a message when index.html is missing', () => {
    const html = webviewHtml(mkdtempSync(join(tmpdir(), 'stagehand-empty-')), 'main.js', 'x');
    assert.match(html, /webview not built/);
  });
});

// Runs last: moves HEAD around, then leaves the workspace repo on integration-branch again.
/** Replaces `vscode.window[name]` while `body` runs. */
async function stubbingWindow<T>(name: keyof typeof vscode.window, fake: unknown, body: () => PromiseLike<T>): Promise<T> {
  const w = vscode.window as unknown as Record<string, unknown>;
  const original = w[name];
  w[name] = fake;
  try {
    return await body();
  } finally {
    w[name] = original;
  }
}

/** handleMessage with a fake Prompts; returns the replies and the prompts asked. */
async function withPrompts(msg: ToExtension, answers: Partial<Prompts> = {}) {
  const { prompts, calls } = fakePrompts(answers);
  const posted: ToWebview[] = [];
  await handleMessage(msg, (r) => posted.push(r), undefined, prompts);
  return { posted, calls };
}

suite('checkout', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8' }).trim();
  const branch = () => vscode.commands.executeCommand<string | undefined>('stagehand.showCurrentBranch');
  suiteTeardown(() => {
    git('checkout', '-q', 'integration-branch');
  });

  test('stagehand.checkout of the earlier commit detaches HEAD there; the integration-branch tip gets the branch back', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.checkout', init.hash), { type: 'refresh' });
    assert.strictEqual(git('rev-parse', 'HEAD'), init.hash);
    assert.strictEqual(await branch(), undefined);
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.checkout', modify.hash), { type: 'refresh' });
    assert.strictEqual(await branch(), 'integration-branch');
  });

  test('a commit that is the tip of several branches asks which one; cancelling changes nothing', async () => {
    const modify = await commitNamed('modify');
    git('branch', 'other-branch', modify.hash);
    try {
      const cancelled = await withPrompts({ type: 'checkout', hash: modify.hash }, { pickBranch: async () => undefined });
      assert.deepStrictEqual(cancelled, { posted: [], calls: [['pickBranch', ['integration-branch', 'other-branch']]] });
      assert.strictEqual(await branch(), 'integration-branch');
      const picked = await withPrompts({ type: 'checkout', hash: modify.hash }, { pickBranch: async () => 'other-branch' });
      assert.deepStrictEqual(picked.posted, [{ type: 'refresh' }]);
      assert.strictEqual(await branch(), 'other-branch');
    } finally {
      git('checkout', '-q', 'integration-branch');
      git('branch', '-D', 'other-branch');
    }
  });

  test('a checkout refused for another reason shows git\'s reason in a notification, posts nothing and changes nothing', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    const lock = join(repoDir(), '.git', 'index.lock');
    writeFileSync(lock, '');
    try {
      const errors: unknown[] = [];
      const { posted, calls } = await stubbingWindow('showErrorMessage', async (m: unknown) => { errors.push(m); },
        () => withPrompts({ type: 'checkout', hash: init.hash }));
      assert.deepStrictEqual([posted, calls], [[], []]);
      assert.strictEqual(errors.length, 1);
      assert.match(String(errors[0]), /^Stagehand: Checkout failed: .*index\.lock/s);
      assert.strictEqual(git('rev-parse', 'HEAD'), modify.hash);
    } finally {
      rmSync(lock);
    }
  });

  test('uncommitted changes in the way ask Stash & Checkout; Cancel changes nothing', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    const file = join(repoDir(), 'file.txt');
    writeFileSync(file, 'dirty\n');
    try {
      const { posted, calls } = await withPrompts({ type: 'checkout', hash: init.hash }, { confirmStash: async () => false });
      assert.deepStrictEqual(posted, []);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0]![0], 'confirmStash');
      assert.match(String(calls[0]![1]), /file\.txt/);
      assert.strictEqual(git('rev-parse', 'HEAD'), modify.hash);
      assert.strictEqual(await branch(), 'integration-branch');
      assert.strictEqual(readFileSync(file, 'utf8'), 'dirty\n');
      assert.strictEqual(git('stash', 'list'), '');
    } finally {
      git('checkout', '-q', '--', 'file.txt');
    }
  });

  test('choosing Stash & Checkout moves HEAD; conflicting changes are kept in the stash, the user is told, untracked files come back', async () => {
    const init = await commitNamed('init');
    const file = join(repoDir(), 'file.txt');
    const untracked = join(repoDir(), 'untracked.txt');
    writeFileSync(file, 'dirty\n');
    writeFileSync(untracked, 'mine\n');
    try {
      const warnings: string[] = [];
      const { posted } = await withPrompts({ type: 'checkout', hash: init.hash }, { confirmStash: async () => true, warn: (m) => warnings.push(m) });
      assert.deepStrictEqual(posted, [{ type: 'refresh' }]);
      assert.strictEqual(git('rev-parse', 'HEAD'), init.hash);
      assert.deepStrictEqual(warnings, [STASH_KEPT]);
      assert.strictEqual(git('show', 'stash@{0}:file.txt'), 'dirty');
      assert.match(readFileSync(file, 'utf8'), /dirty/);
      assert.strictEqual(readFileSync(untracked, 'utf8'), 'mine\n');
    } finally {
      git('reset', '-q', '--hard');
      git('stash', 'drop', '-q');
      rmSync(untracked, { force: true });
      git('checkout', '-q', 'integration-branch');
    }
  });

  test('the VS Code prompts: the branch quick pick and the Stash & Checkout modal', async () => {
    const picks: unknown[][] = [];
    await stubbingWindow('showQuickPick', async (...a: unknown[]) => (picks.push(a), 'b'), async () =>
      assert.strictEqual(await vscodePrompts.pickBranch(['a', 'b']), 'b'));
    assert.deepStrictEqual(picks, [[['a', 'b'], { placeHolder: 'Several branches point at this commit; check out which?' }]]);
    const modals: unknown[][] = [];
    for (const choice of ['Stash & Checkout', undefined]) {
      await stubbingWindow('showWarningMessage', async (...a: unknown[]) => (modals.push(a), choice), async () =>
        assert.strictEqual(await vscodePrompts.confirmStash('reason'), choice !== undefined));
    }
    assert.deepStrictEqual(modals[0], ['Your uncommitted changes would be overwritten by checkout.', { modal: true, detail: 'reason' }, 'Stash & Checkout']);
  });

  test('a checkout message asks the webview to reload (keeping its filter), so the HEAD marker moves', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    // Both commits share a timestamp, so match by hash rather than list order.
    const refs = async () => Object.fromEntries((await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', {})).map((c) => [c.hash, c.refs]));
    const replies: ToWebview[] = [];
    await handleMessage({ type: 'checkout', hash: init.hash }, (r) => replies.push(r));
    assert.deepStrictEqual(replies, [{ type: 'refresh' }]);
    assert.deepStrictEqual(await refs(), { [init.hash]: [{ kind: 'head', name: 'HEAD', full: 'HEAD' }], [modify.hash]: [{ kind: 'branch', name: 'integration-branch', full: 'refs/heads/integration-branch' }] });
    const again: ToWebview[] = [];
    await handleMessage({ type: 'checkout', hash: modify.hash }, (r) => again.push(r));
    assert.deepStrictEqual(again, [{ type: 'refresh' }]);
    assert.deepStrictEqual(await refs(), { [init.hash]: [], [modify.hash]: [{ kind: 'branch', name: 'integration-branch', full: 'refs/heads/integration-branch', current: true }] });
  });
});

suite('refresh when the repository changes', function () {
  this.timeout(20000); // waits on the file watcher
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8' }).trim();
  const commitEmpty = (msg: string) => git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', msg);
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await ok()) return;
    assert.fail(`timed out waiting for ${what}`);
  };
  const first = async () => (await vscode.commands.executeCommand<Commit[]>('stagehand.history.loadCommits', { skip: 0, limit: 1000 }))[0]!.subject;
  let disposables: vscode.Disposable[] = [];
  let tip = '';
  setup(() => {
    tip = git('rev-parse', 'HEAD');
  });
  teardown(() => {
    disposables.forEach((d) => d.dispose());
    disposables = [];
    git('reset', '-q', '--soft', tip); // drop the test commits
    git('tag', '-d', 'watched-tag');
  });

  test('a commit plus a tag (two ref files) fire the watcher once (debounced); loadCommits returns the commit first', async () => {
    let fired = 0;
    disposables.push(watchRepo(repoDir(), () => fired++));
    await new Promise((r) => setTimeout(r, 1000)); // let the watcher start and earlier suites' ref changes arrive
    fired = 0;
    commitEmpty('watched commit');
    git('tag', 'watched-tag');
    await until('the watcher', () => fired > 0);
    await until('loadCommits to return the new commit first', async () => (await first()) === 'watched commit');
    await new Promise((r) => setTimeout(r, 1000));
    assert.strictEqual(fired, 1);
  });

  test('the history view posts refresh to its webview when the repo changes, and its loadCommits replies carry the new commit', async () => {
    const posted: ToWebview[] = [];
    let receive: (msg: ToExtension) => unknown = () => undefined;
    const webview = {
      options: {}, html: '', cspSource: 'csp',
      asWebviewUri: (u: vscode.Uri) => u,
      onDidReceiveMessage: (cb: (msg: ToExtension) => unknown) => { receive = cb; },
      postMessage: (m: ToWebview) => { posted.push(m); return Promise.resolve(true); },
    };
    const view = { webview, onDidDispose: (cb: () => void) => disposables.push(new vscode.Disposable(cb)) };
    historyView(vscode.Uri.file(resolve('out/webview'))).resolveWebviewView(view as unknown as vscode.WebviewView, {} as vscode.WebviewViewResolveContext, new vscode.CancellationTokenSource().token);
    await new Promise((r) => setTimeout(r, 500));
    commitEmpty('view refresh commit');
    git('tag', 'watched-tag');
    await until('the refresh message', () => posted.some((m) => m.type === 'refresh'));
    // external: the webview keeps its notice through this refresh (a failed switch after New Branch).
    assert.deepStrictEqual(posted.find((m) => m.type === 'refresh'), { type: 'refresh', external: true });
    // The webview answers refresh with loadCommits; the reply starts with the new commit.
    await receive({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 });
    await until('the snapshot reply', () => posted.some((m) => m.type === 'snapshot'));
    const reply = posted.find((m) => m.type === 'snapshot');
    assert.strictEqual(reply?.type === 'snapshot' && reply.commits[0]!.subject, 'view refresh commit');
  });
});

suite('revert and cherry-pick', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  const file = () => join(repoDir(), 'file.txt');
  let tip = '';
  suiteSetup(() => {
    // revert commits, so the temp repo needs an identity of its own (not the machine's).
    git('config', 'user.name', 't');
    git('config', 'user.email', 't@t');
    git('config', 'commit.gpgsign', 'false');
  });
  setup(() => {
    tip = git('rev-parse', 'HEAD');
  });
  teardown(() => {
    for (const op of ['revert', 'cherry-pick']) {
      try {
        git(op, '--abort');
      } catch {
        // none in progress
      }
    }
    git('reset', '-q', '--hard', tip);
  });
  const replies = async (msg: ToExtension) => {
    const posted: ToWebview[] = [];
    await handleMessage(msg, (r) => posted.push(r));
    return posted;
  };
  const stopped = async () => {
    const [reply] = await replies({ type: 'loadCommits', skip: 0, limit: 1000, seq: 1 });
    return reply?.type === 'snapshot' ? reply.stopped : undefined;
  };
  const stoppedAt = async () => (await stopped())?.at;

  test('stagehand.revert creates one revert commit per commit, newest first, with git\'s message', async () => {
    const modify = await commitNamed('modify');
    // Passed oldest first; other must be reverted first.
    writeFileSync(join(repoDir(), 'other.txt'), 'other\n');
    git('add', 'other.txt');
    git('commit', '-q', '-m', 'other');
    const other = git('rev-parse', 'HEAD');
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.revert', [modify.hash, other]), { type: 'refresh' });
    assert.deepStrictEqual(git('log', '-3', '--format=%s').split('\n'), ['Revert "modify"', 'Revert "other"', 'other']);
    assert.strictEqual(git('log', '-1', '--format=%b'), `This reverts commit ${modify.hash}.`);
    assert.strictEqual(readFileSync(file(), 'utf8'), 'old\n');
  });

  test('the webview\'s revert message reloads on success; refusals post their reason and change nothing', async () => {
    const modify = await commitNamed('modify');
    const other = git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', git('rev-parse', 'HEAD^{tree}'), '-p', 'HEAD', '-m', 'elsewhere');
    assert.deepStrictEqual(await replies({ type: 'revert', hashes: [other] }),
      [{ type: 'refusal', message: `Can't revert: ${other.slice(0, 8)} isn't in the current branch` }]);
    writeFileSync(file(), 'dirty\n');
    assert.deepStrictEqual(await replies({ type: 'revert', hashes: [modify.hash] }), [{ type: 'refusal', message: REVERT_DIRTY }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    assert.strictEqual(readFileSync(file(), 'utf8'), 'dirty\n');
    git('checkout', '--', 'file.txt');
    assert.deepStrictEqual(await replies({ type: 'revert', hashes: [modify.hash] }), [{ type: 'refresh' }]);
    assert.strictEqual(git('log', '-1', '--format=%s'), 'Revert "modify"');
  });

  test('a conflict: the first-page reply names the stopping commit until Abort restores HEAD', async () => {
    const init = await commitNamed('init');
    assert.strictEqual(await stoppedAt(), undefined);
    assert.deepStrictEqual(await replies({ type: 'revert', hashes: [init.hash] }), [{ type: 'refresh' }]);
    assert.deepStrictEqual(await stopped(), { op: 'revert', at: init.hash });
    assert.strictEqual(await stoppedAt(), init.hash); // read from disk each time (survives a reload)
    assert.deepStrictEqual(await replies({ type: 'sequencerAbort' }), [{ type: 'refresh' }]);
    assert.strictEqual(await stoppedAt(), undefined);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
  });

  test('a conflict: Continue refuses while unresolved, then commits the revert; resolving in a terminal clears the state', async () => {
    const init = await commitNamed('init');
    await replies({ type: 'revert', hashes: [init.hash] });
    const refused = await replies({ type: 'sequencerContinue' });
    assert.strictEqual(refused[0]!.type, 'refusal');
    assert.strictEqual(await stoppedAt(), init.hash);
    git('rm', '-q', 'file.txt');
    assert.deepStrictEqual(await replies({ type: 'sequencerContinue' }), [{ type: 'refresh' }]); // GIT_EDITOR=true: no editor waits
    assert.strictEqual(git('log', '-1', '--format=%s'), 'Revert "init"');
    assert.strictEqual(await stoppedAt(), undefined);
    // Resolved elsewhere: a terminal abort clears it on the next first page.
    git('reset', '-q', '--hard', tip);
    await replies({ type: 'revert', hashes: [init.hash] });
    assert.strictEqual(await stoppedAt(), init.hash);
    git('revert', '--abort');
    assert.strictEqual(await stoppedAt(), undefined);
  });

  /** Commits `files` on top of HEAD, one commit per entry, then resets back to `tip`: commits that aren't in the branch. */
  const offBranch = (...files: [name: string, content: string][]) => {
    const made = files.map(([name, content], i) => {
      writeFileSync(join(repoDir(), name), content);
      git('add', name);
      git('commit', '-q', '-m', `pick ${i + 1}`);
      return git('rev-parse', 'HEAD');
    });
    git('reset', '-q', '--hard', tip);
    return made;
  };

  test('stagehand.cherryPick creates one commit per commit, oldest first, with the original message', async () => {
    const [p1, p2] = offBranch(['pick1.txt', '1\n'], ['pick2.txt', '2\n']);
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.cherryPick', [p2!, p1!]), { type: 'refresh' });
    assert.deepStrictEqual(git('log', '-3', '--format=%B').split('\n').filter(Boolean), ['pick 2', 'pick 1', git('log', '-1', '--format=%s', tip)]);
    assert.strictEqual(git('rev-parse', 'HEAD~2'), tip);
    assert.strictEqual(readFileSync(join(repoDir(), 'pick2.txt'), 'utf8'), '2\n');
  });

  test('the webview\'s cherryPick message reloads on success; refusals post their reason and change nothing', async () => {
    const [p1] = offBranch(['pick1.txt', '1\n']);
    assert.deepStrictEqual(await replies({ type: 'cherryPick', hashes: [tip] }),
      [{ type: 'refusal', message: `Can't cherry-pick: ${tip.slice(0, 8)} is already in the current branch` }]);
    writeFileSync(file(), 'dirty\n');
    assert.deepStrictEqual(await replies({ type: 'cherryPick', hashes: [p1!] }), [{ type: 'refusal', message: CHERRY_PICK_DIRTY }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    assert.strictEqual(readFileSync(file(), 'utf8'), 'dirty\n');
    git('checkout', '--', 'file.txt');
    assert.deepStrictEqual(await replies({ type: 'cherryPick', hashes: [p1!] }), [{ type: 'refresh' }]);
    assert.strictEqual(git('log', '-1', '--format=%s'), 'pick 1');
  });

  test('a cherry-pick conflict: the first-page reply names it; Continue commits it, Abort restores HEAD', async () => {
    const [p1] = offBranch(['file.txt', 'theirs\n']);
    writeFileSync(file(), 'ours\n');
    git('commit', '-q', '-am', 'ours');
    const ours = git('rev-parse', 'HEAD');
    assert.deepStrictEqual(await replies({ type: 'cherryPick', hashes: [p1!] }), [{ type: 'refresh' }]);
    assert.deepStrictEqual(await stopped(), { op: 'cherry-pick', at: p1 });
    assert.deepStrictEqual(await replies({ type: 'sequencerAbort' }), [{ type: 'refresh' }]);
    assert.strictEqual(await stopped(), undefined);
    assert.strictEqual(git('rev-parse', 'HEAD'), ours);

    await replies({ type: 'cherryPick', hashes: [p1!] });
    assert.strictEqual((await replies({ type: 'sequencerContinue' }))[0]!.type, 'refusal'); // unresolved
    writeFileSync(file(), 'resolved\n');
    git('add', 'file.txt');
    assert.deepStrictEqual(await replies({ type: 'sequencerContinue' }), [{ type: 'refresh' }]);
    assert.strictEqual(await stopped(), undefined);
    assert.strictEqual(git('log', '-1', '--format=%s'), 'pick 1');
    assert.strictEqual(git('rev-parse', 'HEAD~1'), ours);
  });
});

suite('edit commit message', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  const file = () => join(repoDir(), 'file.txt');
  let tip = '';
  suiteSetup(() => {
    git('config', 'user.name', 't');
    git('config', 'user.email', 't@t');
  });
  setup(() => {
    tip = git('rev-parse', 'HEAD');
  });
  teardown(() => {
    git('reset', '-q', '--hard', tip);
    for (const key of ['branch.integration-branch.remote', 'branch.integration-branch.merge']) {
      try {
        git('config', '--unset', key);
      } catch {
        // not set
      }
    }
    try {
      git('remote', 'remove', 'origin');
    } catch {
      // no remote
    }
  });

  test('stagehand.editMessage changes the message and keeps the working tree', async () => {
    writeFileSync(file(), 'dirty\n');
    const parent = git('rev-parse', 'HEAD~1');
    const reply = await vscode.commands.executeCommand<ToWebview>('stagehand.editMessage', parent, 'init, reworded');
    const fresh = git('rev-parse', 'HEAD~1');
    assert.deepStrictEqual(reply, { type: 'edited', hash: parent, newHash: fresh });
    assert.strictEqual(git('log', '-1', '--format=%B', fresh), 'init, reworded');
    assert.strictEqual(git('log', '-1', '--format=%s'), git('log', '-1', '--format=%s', tip));
    assert.strictEqual(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${tip}^{tree}`));
    assert.strictEqual(readFileSync(file(), 'utf8'), 'dirty\n');
    assert.strictEqual(git('reflog', '-1', '--format=%gs', 'integration-branch'), `stagehand: reword ${parent.slice(0, 8)}`);
  });

  test('the webview\'s editMessage message answers edited with the new hash; a refusal posts its reason', async () => {
    const posted: ToWebview[] = [];
    await handleMessage({ type: 'editMessage', hash: tip, message: 'reworded tip' }, (r) => posted.push(r));
    const refused: ToWebview[] = [];
    const fresh = git('rev-parse', 'HEAD');
    assert.notStrictEqual(fresh, tip);
    assert.deepStrictEqual(posted, [{ type: 'edited', hash: tip, newHash: fresh }]);
    assert.strictEqual(git('log', '-1', '--format=%s'), 'reworded tip');
    await handleMessage({ type: 'editMessage', hash: tip, message: 'again' }, (r) => refused.push(r));
    assert.deepStrictEqual(refused, [{ type: 'refusal', message: `Can't edit: ${tip.slice(0, 8)} isn't in the current branch` }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), fresh);
  });

  test('a commit the upstream has asks before editing (Cancel changes nothing); without an upstream nothing is asked', async () => {
    const unpushed = await withPrompts({ type: 'editMessage', hash: tip, message: 'no upstream' });
    assert.deepStrictEqual(unpushed.calls, []);
    assert.strictEqual(unpushed.posted[0]?.type, 'edited');
    git('reset', '-q', '--hard', tip);
    git('remote', 'add', 'origin', 'https://example.invalid/r.git');
    git('update-ref', 'refs/remotes/origin/integration-branch', tip);
    git('config', 'branch.integration-branch.remote', 'origin');
    git('config', 'branch.integration-branch.merge', 'refs/heads/integration-branch');
    const no = await withPrompts({ type: 'editMessage', hash: tip, message: 'pushed' }, { confirmForcePush: async () => false });
    assert.deepStrictEqual(no, { posted: [], calls: [['confirmForcePush', tip, 'Edit']] });
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    const yes = await withPrompts({ type: 'editMessage', hash: tip, message: 'pushed' }, { confirmForcePush: async () => true });
    assert.deepStrictEqual(yes.posted, [{ type: 'edited', hash: tip, newHash: git('rev-parse', 'HEAD') }]);
    assert.strictEqual(git('log', '-1', '--format=%s'), 'pushed');
    git('update-ref', '-d', 'refs/remotes/origin/integration-branch');
  });

  test('the VS Code force-push modal names the commit and the action', async () => {
    const modals: unknown[][] = [];
    for (const [verb, choice] of [['Edit', 'Edit Anyway'], ['Undo', undefined]] as const) {
      await stubbingWindow('showWarningMessage', async (...a: unknown[]) => (modals.push(a), choice), async () =>
        assert.strictEqual(await vscodePrompts.confirmForcePush('a'.repeat(40), verb), choice !== undefined));
    }
    assert.deepStrictEqual(modals, [
      ["aaaaaaaa is already pushed. Editing it means you'll need to force-push. Edit anyway?", { modal: true }, 'Edit Anyway'],
      ["aaaaaaaa is already pushed. Undoing it means you'll need to force-push. Undo anyway?", { modal: true }, 'Undo Anyway'],
    ]);
  });
});

suite('new branch and tag', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  const file = () => join(repoDir(), 'file.txt');
  const tryGit = (...args: string[]) => {
    try {
      git(...args);
    } catch {
      // nothing to undo
    }
  };
  teardown(() => {
    git('checkout', '-q', '-f', 'integration-branch');
    for (const b of ['it-branch', 'it-blocked', 'it-msg-branch']) tryGit('branch', '-D', b);
    for (const t of ['it-tag', 'it-msg-tag']) tryGit('tag', '-d', t);
  });
  /** Answers the name input box with `name`. */
  const replies = async (msg: ToExtension, name: string | undefined) => (await withPrompts(msg, { askRefName: async () => name })).posted;

  test('stagehand.newBranch asks for a name, creates the branch at the commit and switches to it; stagehand.newTag creates a lightweight tag', async () => {
    const [init, modify] = [await commitNamed('init'), await commitNamed('modify')];
    const named = (name: string) => async () => name;
    await stubbingWindow('showInputBox', named('it-tag'), () => vscode.commands.executeCommand('stagehand.newTag', modify.hash));
    assert.strictEqual(git('rev-parse', 'refs/tags/it-tag'), modify.hash);
    assert.strictEqual(git('cat-file', '-t', 'refs/tags/it-tag'), 'commit');
    await stubbingWindow('showInputBox', named('it-branch'), () => vscode.commands.executeCommand('stagehand.newBranch', init.hash));
    assert.strictEqual(git('rev-parse', 'refs/heads/it-branch'), init.hash);
    assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'it-branch');
    assert.strictEqual(readFileSync(file(), 'utf8'), 'old\n');
  });

  test('the newBranch/newTag messages ask for a name, create the ref and post refresh; Cancel does nothing', async () => {
    const init = await commitNamed('init');
    assert.deepStrictEqual(await replies({ type: 'newTag', hash: init.hash }, 'it-msg-tag'), [{ type: 'refresh' }]);
    assert.strictEqual(git('rev-parse', 'refs/tags/it-msg-tag'), init.hash);
    assert.deepStrictEqual(await replies({ type: 'newBranch', hash: init.hash }, undefined), []);
    assert.deepStrictEqual(await replies({ type: 'newBranch', hash: init.hash }, 'it-msg-branch'), [{ type: 'refresh' }]);
    assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'it-msg-branch');
    assert.strictEqual(git('rev-parse', 'HEAD'), init.hash);
  });

  test('a refused switch keeps the new branch and posts git\'s error; a duplicate name posts its reason', async () => {
    const init = await commitNamed('init');
    const tip = git('rev-parse', 'HEAD');
    writeFileSync(file(), 'dirty\n');
    const [reply, ...rest] = await replies({ type: 'newBranch', hash: init.hash }, 'it-blocked') as { type: string; message: string }[];
    assert.deepStrictEqual(rest, []);
    assert.strictEqual(reply!.type, 'refusal');
    assert.match(reply!.message, /file\.txt/);
    assert.strictEqual(git('rev-parse', 'refs/heads/it-blocked'), init.hash);
    assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'integration-branch');
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    assert.strictEqual(readFileSync(file(), 'utf8'), 'dirty\n');
    assert.deepStrictEqual(await replies({ type: 'newBranch', hash: init.hash }, 'it-blocked'),
      [{ type: 'refusal', message: "A branch named 'it-blocked' already exists" }]);
  });

  test('the name input box validates as you type, through the VS Code prompts', async () => {
    const init = await commitNamed('init');
    const asked: vscode.InputBoxOptions[] = [];
    const show = async (o: vscode.InputBoxOptions) => { asked.push(o); return undefined; }; // cancelled
    await stubbingWindow('showInputBox', show, async () => {
      await handleMessage({ type: 'newBranch', hash: init.hash }, () => assert.fail('cancelled: no reply'));
      await handleMessage({ type: 'newTag', hash: init.hash }, () => assert.fail('cancelled: no reply'));
    });
    assert.deepStrictEqual(asked.map((o) => [o.title, o.prompt]), [
      ['New Branch', 'Name of the new branch (created here and checked out)'],
      ['New Tag', 'Name of the new tag'],
    ]);
    const [branch, tag] = asked.map((o) => o.validateInput!);
    git('tag', 'it-tag');
    assert.strictEqual(await branch!('integration-branch'), "A branch named 'integration-branch' already exists");
    assert.strictEqual(await branch!('a..b'), 'Not a valid branch name');
    assert.strictEqual(await branch!('it-ok'), null);
    assert.strictEqual(await tag!('it-tag'), "A tag named 'it-tag' already exists");
    assert.strictEqual(await tag!('a b'), 'Not a valid tag name');
    assert.strictEqual(await tag!('integration-branch'), null);
  });
});

suite('reset current branch', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  const file = () => join(repoDir(), 'file.txt');
  let tip = '';
  setup(() => { tip = git('rev-parse', 'HEAD'); });
  teardown(() => git('reset', '-q', '--hard', tip)); // test cleanup only; the extension never hard-resets
  /** Answers the mode quick pick with `mode`. */
  const replies = async (msg: ToExtension, mode: ResetMode | undefined) => (await withPrompts(msg, { askResetMode: async () => mode })).posted;

  test('stagehand.reset asks for the mode and moves the branch, keeping the changes unstaged (mixed)', async () => {
    const init = await commitNamed('init');
    const pickFirst = async (items: unknown[]) => items[0]; // Mixed
    await stubbingWindow('showQuickPick', pickFirst, () => vscode.commands.executeCommand('stagehand.reset', init.hash));
    assert.strictEqual(git('rev-parse', 'refs/heads/integration-branch'), init.hash);
    assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'integration-branch');
    assert.strictEqual(git('status', '--porcelain'), 'M file.txt'); // trimmed ' M'
    assert.strictEqual(readFileSync(file(), 'utf8'), 'new\n');
  });

  test('a reset message answered mixed by the prompts posts refresh and moves HEAD', async () => {
    const init = await commitNamed('init');
    const { posted, calls } = await withPrompts({ type: 'reset', hash: init.hash }, { askResetMode: async () => 'mixed' });
    assert.deepStrictEqual(posted, [{ type: 'refresh' }]);
    assert.deepStrictEqual(calls, [['askResetMode']]);
    assert.strictEqual(git('rev-parse', 'HEAD'), init.hash);
  });

  test('reset refuses hard', async () => {
    const init = await commitNamed('init');
    const [reply] = await replies({ type: 'reset', hash: init.hash }, 'hard' as ResetMode);
    assert.strictEqual(reply?.type, 'refusal');
    assert.match((reply as { message: string }).message, /Not a reset mode/);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
  });

  test('the reset message asks for the mode, resets and posts refresh; Cancel does nothing; a --keep refusal posts git\'s reason', async () => {
    const init = await commitNamed('init');
    assert.deepStrictEqual(await replies({ type: 'reset', hash: init.hash }, undefined), []);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);

    writeFileSync(file(), 'dirty\n');
    const [reply, ...rest] = await replies({ type: 'reset', hash: init.hash }, 'keep') as { type: string; message: string }[];
    assert.deepStrictEqual(rest, []);
    assert.strictEqual(reply!.type, 'refusal');
    assert.match(reply!.message, /file\.txt/);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    assert.strictEqual(readFileSync(file(), 'utf8'), 'dirty\n');

    git('checkout', '-q', '--', 'file.txt');
    assert.deepStrictEqual(await replies({ type: 'reset', hash: init.hash }, 'soft'), [{ type: 'refresh' }]);
    assert.strictEqual(git('rev-parse', 'refs/heads/integration-branch'), init.hash);
    assert.strictEqual(git('status', '--porcelain'), 'M  file.txt');
  });

  test('the mode quick pick offers Mixed (first, the default), Soft, Keep with descriptions; never Hard', async () => {
    let items: (vscode.QuickPickItem & { mode: string })[] = [];
    let options: vscode.QuickPickOptions | undefined;
    const show = async (i: typeof items, o: vscode.QuickPickOptions) => { items = i; options = o; return i[1]; };
    assert.strictEqual(await stubbingWindow('showQuickPick', show, async () => vscodePrompts.askResetMode()), 'soft');
    assert.deepStrictEqual(items.map((i) => [i.label, i.mode]), [['Mixed', 'mixed'], ['Soft', 'soft'], ['Keep', 'keep']]);
    assert.ok(items.every((i) => i.description));
    assert.strictEqual(options?.title, 'Reset Current Branch to Here');
    assert.strictEqual(options?.ignoreFocusOut, true);
    assert.strictEqual(await stubbingWindow('showQuickPick', async () => undefined, async () => vscodePrompts.askResetMode()), undefined);
  });
});

suite('undo commit', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  let tip = '';
  setup(() => { tip = git('rev-parse', 'HEAD'); });
  teardown(() => {
    git('reset', '-q', '--hard', tip); // test cleanup only
    for (const key of ['branch.integration-branch.remote', 'branch.integration-branch.merge']) {
      try {
        git('config', '--unset', key);
      } catch {
        // not set
      }
    }
    try {
      git('remote', 'remove', 'origin');
    } catch {
      // no remote
    }
  });

  test('stagehand.undoCommit moves the branch back one commit, keeping its changes staged', async () => {
    const parent = git('rev-parse', 'HEAD~1');
    assert.deepStrictEqual(await vscode.commands.executeCommand('stagehand.undoCommit', tip), { type: 'refresh' });
    assert.strictEqual(git('rev-parse', 'refs/heads/integration-branch'), parent);
    assert.strictEqual(git('symbolic-ref', '--short', 'HEAD'), 'integration-branch');
    assert.strictEqual(git('status', '--porcelain'), 'M  file.txt');
  });

  test('the undoCommit message undoes and posts refresh; a stale hash posts the refusal and changes nothing', async () => {
    const parent = git('rev-parse', 'HEAD~1');
    const posted: ToWebview[] = [];
    await handleMessage({ type: 'undoCommit', hash: parent }, (r) => posted.push(r));
    assert.deepStrictEqual(posted, [{ type: 'refusal', message: `Can't undo: ${parent.slice(0, 8)} is no longer HEAD` }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    const undone: ToWebview[] = [];
    await handleMessage({ type: 'undoCommit', hash: tip }, (r) => undone.push(r));
    assert.deepStrictEqual(undone, [{ type: 'refresh' }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), parent);
  });

  test('a HEAD the upstream has asks first (Cancel changes nothing); without an upstream nothing is asked', async () => {
    const parent = git('rev-parse', 'HEAD~1');
    git('remote', 'add', 'origin', 'https://example.invalid/r.git');
    git('update-ref', 'refs/remotes/origin/integration-branch', parent);
    git('config', 'branch.integration-branch.remote', 'origin');
    git('config', 'branch.integration-branch.merge', 'refs/heads/integration-branch');
    // The upstream is behind HEAD: not pushed, so nothing is asked.
    assert.deepStrictEqual(await withPrompts({ type: 'undoCommit', hash: tip }), { posted: [{ type: 'refresh' }], calls: [] });
    git('reset', '-q', '--soft', tip);
    git('update-ref', 'refs/remotes/origin/integration-branch', tip);
    const no = await withPrompts({ type: 'undoCommit', hash: tip }, { confirmForcePush: async () => false });
    assert.deepStrictEqual(no, { posted: [], calls: [['confirmForcePush', tip, 'Undo']] });
    assert.strictEqual(git('rev-parse', 'HEAD'), tip);
    const yes = await withPrompts({ type: 'undoCommit', hash: tip }, { confirmForcePush: async () => true });
    assert.deepStrictEqual(yes.posted, [{ type: 'refresh' }]);
    assert.strictEqual(git('rev-parse', 'HEAD'), parent);
    git('update-ref', '-d', 'refs/remotes/origin/integration-branch');
  });
});
