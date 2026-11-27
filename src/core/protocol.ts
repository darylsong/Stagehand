// The messages between the extension and the webview. Types only.
import type { ChangedFile, Commit, CommitDetails, ErrorKind, HistorySnapshot, LogFilter, SequencerState } from './git';

/** Extension → webview. */
export type ToWebview =
  | { type: 'commits'; skip: number; limit?: number; seq?: number; commits: Commit[]; stopped?: SequencerState }
  | { type: 'refusal'; message: string } // an operation's reason for not running, shown in the notice bar
  | { type: 'refresh'; external?: boolean } // external: from the ref watcher; the reply keeps the notice
  | { type: 'edited'; hash: string; newHash: string }
  | { type: 'details'; details: CommitDetails }
  | { type: 'details'; hash: string; error: string } // the lookup failed: shown in the pane
  | { type: 'branches'; hash: string; branches: string[]; error?: string }
  | { type: 'changedFiles'; hash: string | string[]; files: ChangedFile[]; gap?: number; error?: string }
  // A first page (load, refresh, filter change): core's historySnapshot. appliedFilter is the filter minus branches/authors that are gone.
  | ({ type: 'snapshot'; seq?: number; limit?: number } & HistorySnapshot) // limit: echoed, like commits'
  | { type: 'error'; kind: ErrorKind; message: string }; // whole view: only a failed history load

/** Webview → extension. One commit: `hash`; several: `hashes`. */
export type ToExtension =
  | { type: 'loadCommits'; skip: number; limit: number; seq: number; filter?: LogFilter }
  | { type: 'commitDetails'; hash: string }
  | { type: 'branchesContaining'; hash: string }
  | { type: 'changedFiles'; hash: string }
  | { type: 'changedFiles'; hashes: string[] }
  | { type: 'openDiff'; hash: string; file: ChangedFile; preview: boolean }
  | { type: 'checkout'; hash: string }
  | { type: 'revert'; hashes: string[] }
  | { type: 'cherryPick'; hashes: string[] }
  | { type: 'sequencerContinue' }
  | { type: 'sequencerAbort' }
  | { type: 'editMessage'; hash: string; message: string }
  | { type: 'newBranch'; hash: string }
  | { type: 'newTag'; hash: string }
  | { type: 'reset'; hash: string }
  | { type: 'undoCommit'; hash: string }
  | { type: 'compareWithLocal'; hash: string }
  | { type: 'copyRevision'; hashes: string[] }
  | { type: 'copy'; text: string };
