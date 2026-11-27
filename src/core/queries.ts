// Every read the webview asks for, answered from git. Never changes the repository and never throws for git failures:
// a failed history load is the whole-view error; a failed details/branches/files lookup is shown in the pane.
import { branchesContaining, changedFiles, combinedChanges, commitDetails, type ErrorKind, errText, historySnapshot, listCommits } from './git';
import type { ToExtension, ToWebview } from './protocol';

export type Query = Extract<ToExtension, { type: 'loadCommits' | 'commitDetails' | 'branchesContaining' | 'changedFiles' }>;

const QUERIES: ReadonlySet<string> = new Set<Query['type']>(['loadCommits', 'commitDetails', 'branchesContaining', 'changedFiles']);
export const isQuery = (msg: ToExtension): msg is Query => QUERIES.has(msg.type);

/** The whole view's error state: GitError carries its kind; anything else is a plain git failure shown as its text. */
export const wholeViewError = (err: unknown): ToWebview => ({ type: 'error', kind: (err as { kind?: ErrorKind }).kind ?? 'git', message: errText(err) });

export async function answerQuery(dir: string, msg: Query): Promise<ToWebview> {
  switch (msg.type) {
    case 'loadCommits': {
      const { skip, limit, filter, seq } = msg; // seq: echoed so the webview can drop replies to requests it has since replaced
      try {
        // A first page (load, refresh, filter change): commits, banner state, dropdowns and the filter as applied, in one message.
        if (skip === 0) return { type: 'snapshot', seq, limit, ...(await historySnapshot(dir, { limit, filter })) };
        return { type: 'commits', skip, limit, seq, commits: await listCommits(dir, { skip, limit, filter }) };
      } catch (err) {
        return wholeViewError(err);
      }
    }
    case 'commitDetails':
      try {
        return { type: 'details', details: await commitDetails(dir, msg.hash) };
      } catch (err) {
        return { type: 'details', hash: msg.hash, error: errText(err) };
      }
    case 'branchesContaining':
      try {
        return { type: 'branches', hash: msg.hash, branches: await branchesContaining(dir, msg.hash) };
      } catch (err) {
        return { type: 'branches', hash: msg.hash, branches: [], error: errText(err) };
      }
    case 'changedFiles': {
      // Several hashes: the combined list ({ files, gap, error? }); one hash: its files.
      const hash = 'hashes' in msg ? msg.hashes : msg.hash;
      try {
        return { type: 'changedFiles', hash, ...(typeof hash === 'string' ? { files: await changedFiles(dir, hash) } : await combinedChanges(dir, hash)) };
      } catch (err) {
        return { type: 'changedFiles', hash, files: [], error: errText(err) };
      }
    }
  }
}
