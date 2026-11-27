// Every operation that changes the repository, defined once. The extension registers each as the command `stagehand.<id>`
// and routes the webview message of the same type here. Prompts go through the Prompts port, so this runs without VS Code.
import {
  checkout, CheckoutRefused, checkoutTarget, cherryPick, editMessage, errText, headCommit, isPushed, newBranch, newTag,
  refNameError, type RefKind, reset, type ResetMode, revert, sequencerAbort, sequencerContinue, smartCheckout, STASH_KEPT, undoCommit,
} from './git';
import type { ToExtension, ToWebview } from './protocol';

/** How an operation asks the user something. Every answer may be undefined/false: the user cancelled. */
export interface Prompts {
  /** Several branches point at the commit: which one to check out. */
  pickBranch(branches: string[]): PromiseLike<string | undefined>;
  /** Checkout refused because of local changes (`reason` is git's): stash, check out and pop? */
  confirmStash(reason: string): PromiseLike<boolean>;
  /** The upstream has `hash`, so doing this means a force-push. `verb` is the action, e.g. 'Edit'. */
  confirmForcePush(hash: string, verb: 'Edit' | 'Undo'): PromiseLike<boolean>;
  /** A name for a new branch or tag; `validate` gives the reason a name is refused, or undefined. */
  askRefName(kind: RefKind, validate: (name: string) => Promise<string | undefined>): PromiseLike<string | undefined>;
  askResetMode(): PromiseLike<ResetMode | undefined>;
  /** Tells the user something that went only partly right. */
  warn(message: string): unknown;
}

export type OperationId = 'checkout' | 'revert' | 'cherryPick' | 'sequencerContinue' | 'sequencerAbort' | 'editMessage' | 'newBranch' | 'newTag' | 'reset' | 'undoCommit';
/** An operation's arguments: its webview message without `type`. */
export type OperationArgs<K extends OperationId> = Omit<Extract<ToExtension, { type: K }>, 'type'>;

interface Operation<K extends OperationId> {
  /** The command's positional arguments, in order: `stagehand.<id>(...params)`. */
  params: (keyof OperationArgs<K>)[];
  /** Prompts, runs the core call, and returns the reply; undefined when the user cancelled. A throw is a refusal. */
  run(dir: string, args: OperationArgs<K>, prompts: Prompts): Promise<ToWebview | undefined>;
}

/** A failure shown as a VS Code notification (the caller's catch), not as a refusal in the notice bar. */
export class NotifyError extends Error {}

// The webview reloads, keeping its filter and selection; the reply carries the new HEAD marker and banner state.
const refresh: ToWebview = { type: 'refresh' };
const refName = (kind: RefKind) => async (dir: string, { hash }: { hash: string }, prompts: Prompts) => {
  const name = await prompts.askRefName(kind, (n) => refNameError(dir, kind, n));
  if (!name) return undefined;
  // A failed switch after New Branch keeps the branch; the ref watcher's refresh shows it and keeps the refusal.
  await (kind === 'branch' ? newBranch : newTag)(dir, hash, name);
  return refresh;
};

export const operations: { [K in OperationId]: Operation<K> } = {
  checkout: {
    params: ['hash'],
    async run(dir, { hash }, prompts) {
      // The commit's branch (picking if several), or the commit itself, detached.
      // Every checkout failure is a notification, not a refusal.
      const target = await checkoutTarget(dir, hash).catch((err: unknown) => { throw new NotifyError(errText(err)); });
      const branch = typeof target === 'string' ? undefined : target.length > 1 ? await prompts.pickBranch(target) : target[0];
      if (typeof target !== 'string' && !branch) return undefined;
      const to = branch ? { branch } : { detach: hash };
      try {
        await checkout(dir, to);
        return refresh;
      } catch (err) {
        if (!(err instanceof CheckoutRefused) || !err.localChanges) throw new NotifyError(`Checkout failed: ${errText(err)}`);
        if (!(await prompts.confirmStash(err.message))) return undefined; // nothing touched
      }
      try {
        if ((await smartCheckout(dir, to)) === 'kept in stash') prompts.warn(STASH_KEPT);
      } catch (err) {
        throw new NotifyError(`Checkout failed: ${errText(err)}`);
      }
      return refresh;
    },
  },
  revert: { params: ['hashes'], run: async (dir, { hashes }) => (await revert(dir, hashes), refresh) },
  cherryPick: { params: ['hashes'], run: async (dir, { hashes }) => (await cherryPick(dir, hashes), refresh) },
  sequencerContinue: { params: [], run: async (dir) => (await sequencerContinue(dir), refresh) },
  sequencerAbort: { params: [], run: async (dir) => (await sequencerAbort(dir), refresh) },
  editMessage: {
    params: ['hash', 'message'],
    async run(dir, { hash, message }, prompts) {
      const head = await headCommit(dir); // the compare-and-swap is against HEAD as it was before the modal
      if (await isPushed(dir, hash) && !(await prompts.confirmForcePush(hash, 'Edit'))) return undefined;
      return { type: 'edited', hash, newHash: await editMessage(dir, hash, message, head) }; // the webview reloads, selecting newHash
    },
  },
  newBranch: { params: ['hash'], run: refName('branch') },
  newTag: { params: ['hash'], run: refName('tag') },
  reset: {
    params: ['hash'],
    async run(dir, { hash }, prompts) {
      const mode = await prompts.askResetMode();
      if (!mode) return undefined;
      await reset(dir, hash, mode); // e.g. --keep refused: git's reason is the refusal
      return refresh; // the commit is HEAD now, so the selection stays
    },
  },
  undoCommit: {
    params: ['hash'],
    async run(dir, { hash }, prompts) {
      if (await isPushed(dir, hash) && !(await prompts.confirmForcePush(hash, 'Undo'))) return undefined;
      await undoCommit(dir, hash); // checks hash is still HEAD after the modal
      return refresh;
    },
  },
};

export const isOperation = (type: string): type is OperationId => Object.hasOwn(operations, type);

/** Runs one operation. Returns the reply for the webview: refresh, edited or refusal; undefined if the user cancelled. */
export async function runOperation<K extends OperationId>(dir: string, id: K, args: OperationArgs<K>, prompts: Prompts): Promise<ToWebview | undefined> {
  const op: Operation<K> = operations[id];
  try {
    return await op.run(dir, args, prompts);
  } catch (err) {
    if (err instanceof NotifyError) throw err;
    return { type: 'refusal', message: errText(err) };
  }
}

/** The arguments of `stagehand.<id>(...positional)`. */
export function commandArgs<K extends OperationId>(id: K, positional: unknown[]): OperationArgs<K> {
  const op: Operation<K> = operations[id];
  return Object.fromEntries(op.params.map((p, i) => [p, positional[i]])) as OperationArgs<K>;
}
