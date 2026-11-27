import * as vscode from 'vscode';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  branchesContaining, changedFiles, combinedChanges, commitDetails, currentBranch, fileAtRevision, firstParent, gitError, historySnapshot, type HistorySnapshot, listAuthors, listCommits, listRefs, localChanges, sequencerState, errText, type ChangedFile, type Combined, type Commit, type CommitDetails, type ErrorKind, type LogFilter,
} from '../core/git';
import { commandArgs, isOperation, type OperationArgs, type OperationId, operations, type Prompts, runOperation } from '../core/operations';
import type { ToExtension, ToWebview } from '../core/protocol';

/** The first workspace folder's path; throws the 'no-folder' GitError when there is none. */
export function repoDir(folders = vscode.workspace.workspaceFolders): string {
  const folder = folders?.[0];
  if (!folder) throw gitError('no-folder');
  return folder.uri.fsPath;
}

/** Runs a command; defaults to VS Code's. Injectable so tests can make it fail. */
type Run = (command: string, ...args: unknown[]) => Thenable<unknown>;
const runCommand: Run = (command, ...args) => vscode.commands.executeCommand(command, ...args);

/** `stagehand:/<path>?<rev>`; an empty rev means the file doesn't exist on that side. */
const revUri = (rev: string | undefined, path: string) => vscode.Uri.from({ scheme: 'stagehand', path: `/${path}`, query: rev ?? '' });

/** Opens the parent→commit diff of one changed file (base→target for a combined list). Binary files open nothing. */
export async function openDiff(hash: string, file: ChangedFile, preview = true): Promise<void> {
  if (file.binary) return;
  if (file.target) {
    const title = `${basename(file.path)} (${file.base?.slice(0, 8) ?? 'empty'}..${file.target.slice(0, 8)})`;
    await vscode.commands.executeCommand('vscode.diff', revUri(file.base, file.path), revUri(file.target, file.path), title, { preview });
    return;
  }
  const parent = await firstParent(repoDir(), hash);
  // Added/deleted files: fileAtRevision returns '' for the side where the path doesn't exist.
  const left = revUri(parent, file.oldPath ?? file.path);
  const right = revUri(hash, file.path);
  await vscode.commands.executeCommand('vscode.diff', left, right, `${basename(file.path)} (${hash.slice(0, 8)})`, { preview });
}

/**
 * Opens the multi-file diff `<short hash> ↔ Local`: each file at the commit (left) against the file on disk (right).
 * Added/deleted files get an empty side; binary files are left out (they'd open nothing).
 */
export async function compareWithLocal(hash: string): Promise<void> {
  const dir = repoDir();
  const files = (await localChanges(dir, hash)).filter((f) => !f.binary);
  const empty = (path: string) => revUri(undefined, path);
  const resources = files.map((f) => {
    const right = f.status === 'D' ? empty(f.path) : vscode.Uri.file(join(dir, f.path));
    return [right, f.status === 'A' ? empty(f.path) : revUri(hash, f.oldPath ?? f.path), right];
  });
  await vscode.commands.executeCommand('vscode.changes', `${hash.slice(0, 8)} ↔ Local`, resources);
}

const STASH_AND_CHECKOUT = 'Stash & Checkout';
/** The VS Code adapter of core's Prompts port: quick picks, modals and an input box. */
export const vscodePrompts: Prompts = {
  pickBranch: (branches) => vscode.window.showQuickPick(branches, { placeHolder: 'Several branches point at this commit; check out which?' }),
  // Modal dialogs add Cancel themselves (resolves undefined).
  confirmStash: (reason) => vscode.window
    .showWarningMessage('Your uncommitted changes would be overwritten by checkout.', { modal: true, detail: reason }, STASH_AND_CHECKOUT)
    .then((choice) => choice === STASH_AND_CHECKOUT),
  confirmForcePush: (hash, verb) => vscode.window
    .showWarningMessage(`${hash.slice(0, 8)} is already pushed. ${verb}ing it means you'll need to force-push. ${verb} anyway?`, { modal: true }, `${verb} Anyway`)
    .then((choice) => choice === `${verb} Anyway`),
  askRefName: (kind, validate) => vscode.window.showInputBox({
    title: kind === 'branch' ? 'New Branch' : 'New Tag',
    prompt: kind === 'branch' ? 'Name of the new branch (created here and checked out)' : 'Name of the new tag',
    validateInput: async (name) => (await validate(name)) ?? null,
  }),
  // Mixed first (the default). Hard is never offered.
  askResetMode: () => vscode.window.showQuickPick([
    { label: 'Mixed', mode: 'mixed' as const, description: 'Keep changes in the working tree, unstaged' },
    { label: 'Soft', mode: 'soft' as const, description: 'Keep changes staged' },
    { label: 'Keep', mode: 'keep' as const, description: 'Update the working tree; refuse if local changes would be lost' },
  ], { title: 'Reset Current Branch to Here', ignoreFocusOut: true }).then((picked) => picked?.mode),
  warn: (message) => vscode.window.showWarningMessage(message),
};

/** Handles one message from the webview; `post` sends the reply. */
export async function handleMessage(
  msg: ToExtension,
  post: (reply: ToWebview) => unknown,
  run: Run = runCommand,
  prompts: Prompts = vscodePrompts,
): Promise<void> {
  try {
    if (msg.type === 'loadCommits') {
      const { skip, limit, filter, seq } = msg; // seq: echoed so the webview can drop replies to requests it has since replaced
      if (skip === 0) {
        // A first page (load, refresh, filter change): commits, banner state, dropdowns and the filter as applied, in one message.
        post({ type: 'snapshot', seq, limit, ...(await run('stagehand.history.snapshot', { limit, filter }) as HistorySnapshot) });
      } else {
        const commits = (await run('stagehand.history.loadCommits', { skip, limit, filter }) ?? []) as Commit[];
        post({ type: 'commits', skip, limit, seq, commits });
      }
    } else if (msg.type === 'commitDetails') {
      // Failures stay in the details pane.
      try {
        post({ type: 'details', details: await run('stagehand.history.commitDetails', msg.hash) as CommitDetails });
      } catch (err) {
        post({ type: 'details', hash: msg.hash, error: errText(err) });
      }
    } else if (msg.type === 'branchesContaining') {
      try {
        post({ type: 'branches', hash: msg.hash, branches: await run('stagehand.history.branchesContaining', msg.hash) as string[] });
      } catch (err) {
        post({ type: 'branches', hash: msg.hash, branches: [], error: errText(err) });
      }
    } else if (msg.type === 'changedFiles') {
      // A hash list returns combinedChanges' { files, gap, error? }; a single hash returns the files.
      const hash = 'hashes' in msg ? msg.hashes : msg.hash;
      try {
        const result = await run('stagehand.history.changedFiles', hash);
        post({ type: 'changedFiles', hash, ...(Array.isArray(result) ? { files: result as ChangedFile[] } : (result as Combined)) });
      } catch (err) {
        post({ type: 'changedFiles', hash, files: [], error: errText(err) });
      }
    } else if (msg.type === 'openDiff') {
      await run('stagehand.history.openDiff', msg.hash, msg.file, msg.preview);
    } else if (isOperation(msg.type)) {
      // Prompts, runs, and replies refresh/edited/refusal (nothing if cancelled). Checkout's failures throw: a notification.
      const reply = await runOperation(repoDir(), msg.type, msg as OperationArgs<typeof msg.type>, prompts);
      if (reply) post(reply);
    } else if (msg.type === 'compareWithLocal') {
      await run('stagehand.compareWithLocal', msg.hash);
    } else if (msg.type === 'copyRevision') {
      await run('stagehand.copyRevision', msg.hashes);
    } else if (msg.type === 'copy') {
      await vscode.env.clipboard.writeText(msg.text);
    }
  } catch (err) {
    if (msg.type === 'loadCommits') {
      // The whole view: GitError carries its kind; anything else is a plain git failure shown as its text.
      const kind: ErrorKind = (err as { kind?: ErrorKind }).kind ?? 'git';
      post({ type: 'error', kind, message: errText(err) });
    } else {
      // An action that happens in VS Code (diff, compare, copy, checkout): a notification; the view stays.
      void vscode.window.showErrorMessage(`Stagehand: ${errText(err)}`);
    }
  }
}

/** The view's HTML: index.html from `dir` with the script URI and a CSP filled in. */
export function webviewHtml(dir: string, scriptUri: string, cspSource: string): string {
  const file = join(dir, 'index.html');
  if (!existsSync(file)) {
    return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';">` +
      `<p>Stagehand: webview not built (${file} missing). Run <code>npm run compile</code>.</p>`;
  }
  const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${cspSource}; style-src 'unsafe-inline';">`;
  return readFileSync(file, 'utf8')
    .replace('<head>', `<head>\n  ${csp}`)
    .replace('src="main.js"', `src="${scriptUri}"`);
}

/** Calls `onChange` (debounced) when the repo's HEAD, refs or packed-refs change. */
export function watchRepo(dir: string, onChange: () => unknown, delay = 300): vscode.Disposable {
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, '.git/{HEAD,packed-refs,refs/**}'));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, delay);
  };
  watcher.onDidCreate(fire);
  watcher.onDidChange(fire);
  watcher.onDidDelete(fire);
  return new vscode.Disposable(() => {
    clearTimeout(timer);
    watcher.dispose();
  });
}

/** The history view: serves the webview, answers its messages, and tells it to refresh when the repo changes. */
export function historyView(webviewDir: vscode.Uri): vscode.WebviewViewProvider {
  return {
    resolveWebviewView(view) {
      const { webview } = view;
      webview.options = { enableScripts: true, localResourceRoots: [webviewDir] };
      const script = webview.asWebviewUri(vscode.Uri.joinPath(webviewDir, 'main.js'));
      webview.html = webviewHtml(webviewDir.fsPath, script.toString(), webview.cspSource);
      webview.onDidReceiveMessage((msg: ToExtension) => handleMessage(msg, (reply) => webview.postMessage(reply)));
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (folder) {
        // external: the webview keeps its notice (e.g. a failed switch after New Branch created the branch).
        const watcher = watchRepo(folder.uri.fsPath, () => webview.postMessage({ type: 'refresh', external: true } satisfies ToWebview));
        view.onDidDispose(() => watcher.dispose());
      }
    },
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const webviewDir = vscode.Uri.joinPath(context.extensionUri, 'out', 'webview');
  context.subscriptions.push(
    vscode.commands.registerCommand('stagehand.history.loadCommits', ({ skip = 0, limit = 1000, filter = {} as LogFilter } = {}) =>
      listCommits(repoDir(), { skip, limit, filter }),
    ),
    vscode.commands.registerCommand('stagehand.history.snapshot', ({ limit = 1000, filter = {} as LogFilter } = {}) =>
      historySnapshot(repoDir(), { limit, filter })),
    vscode.commands.registerCommand('stagehand.history.refs', () => listRefs(repoDir())),
    vscode.commands.registerCommand('stagehand.history.authors', () => listAuthors(repoDir())),
    vscode.commands.registerCommand('stagehand.history.commitDetails', (hash: string) => commitDetails(repoDir(), hash)),
    vscode.commands.registerCommand('stagehand.history.branchesContaining', (hash: string) => branchesContaining(repoDir(), hash)),
    vscode.commands.registerCommand('stagehand.history.changedFiles', (hash: string | string[]) =>
      Array.isArray(hash) ? combinedChanges(repoDir(), hash) : changedFiles(repoDir(), hash)),
    vscode.commands.registerCommand('stagehand.history.openDiff', openDiff),
    vscode.commands.registerCommand('stagehand.copyRevision', async (hashes: string[]) => {
      await vscode.env.clipboard.writeText(hashes.join(' '));
      vscode.window.setStatusBarMessage('Copied', 2000);
    }),
    vscode.commands.registerCommand('stagehand.compareWithLocal', compareWithLocal),
    // stagehand.<id>(...params) for every operation; a refusal throws, so VS Code shows it.
    ...(Object.keys(operations) as OperationId[]).map((id) => vscode.commands.registerCommand(`stagehand.${id}`, async (...positional: unknown[]) => {
      const reply = await runOperation(repoDir(), id, commandArgs(id, positional), vscodePrompts);
      if (reply?.type === 'refusal') throw new Error(reply.message);
      return reply;
    })),
    vscode.commands.registerCommand('stagehand.history.sequencerState', () => sequencerState(repoDir())),
    vscode.workspace.registerTextDocumentContentProvider('stagehand', {
      provideTextDocumentContent: (uri) => (uri.query ? fileAtRevision(repoDir(), uri.query, uri.path.slice(1)) : ''),
    }),
    vscode.window.registerWebviewViewProvider('stagehand.history', historyView(webviewDir)),
    vscode.commands.registerCommand('stagehand.showCurrentBranch', async () => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        void vscode.window.showWarningMessage('Stagehand: open a folder first.');
        return undefined;
      }
      try {
        const branch = await currentBranch(folder.uri.fsPath);
        void vscode.window.showInformationMessage(branch ? `Current branch: ${branch}` : 'HEAD is detached');
        return branch;
      } catch (err) {
        void vscode.window.showErrorMessage(`Stagehand: ${(err as Error).message}`);
        return undefined;
      }
    }),
  );
}

export function deactivate(): void {}
