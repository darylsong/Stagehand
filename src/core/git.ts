import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd, env: env && { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024, // ponytail: whole file in memory; stream if huge files matter
  });
  return stdout;
}

/** Current branch name, or undefined when HEAD is detached. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  return parseBranchHead(await git(cwd, ['status', '--porcelain=v2', '--branch']));
}

export function parseBranchHead(porcelainV2: string): string | undefined {
  const line = porcelainV2.split('\n').find((l) => l.startsWith('# branch.head '));
  const head = line?.slice('# branch.head '.length).trim();
  return head === undefined || head === '(detached)' ? undefined : head;
}

export interface Commit {
  hash: string;
  parents: string[];
  subject: string;
  authorName: string;
  authorEmail: string;
  /** Strict ISO 8601. */
  authorDate: string;
  /** The commit's branches, remote branches and tags, in git's order; a detached HEAD is one `{ kind: 'head' }`. */
  refs: Ref[];
  /** Only under a text or author filter: the nearest visible ancestors down each parent line; `broken` = hidden commits in between. */
  graphParents?: GraphParent[];
}

/**
 * A branch, remote-tracking branch or tag: `name` is short (`main`, `origin/main`, `v1`), `full` the full ref name.
 * `current`: the branch HEAD points to. `kind: 'head'` (name and full `HEAD`) is a detached HEAD, or the Branch dropdown's HEAD.
 */
export interface Ref { kind: 'branch' | 'remote' | 'tag' | 'head'; name: string; full: string; current?: true }

const HEAD: Ref = { kind: 'head', name: 'HEAD', full: 'HEAD' };
const KINDS = { heads: 'branch', remotes: 'remote', tags: 'tag' } as const;

/** A full ref name as a Ref. Remotes' `HEAD` pointers (the one place they're dropped) and other refs (stash, notes) give undefined. */
function toRef(full: string): Ref | undefined {
  const m = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(full);
  if (!m || (m[1] === 'remotes' && m[2]!.endsWith('/HEAD'))) return undefined;
  return { kind: KINDS[m[1] as keyof typeof KINDS], name: m[2]!, full };
}

/** git's `%D` with `--decorate=full`: `HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1`, or `HEAD, …` when detached. */
function decorations(d: string): Ref[] {
  return d.split(', ').flatMap((part): Ref[] => {
    if (part === 'HEAD') return [HEAD];
    const ref = toRef(part.replace(/^(HEAD -> |tag: )/, ''));
    return !ref ? [] : part.startsWith('HEAD -> ') ? [{ ...ref, current: true }] : [ref];
  });
}

export interface GraphParent { hash: string; broken: boolean }

const LOG_FIELDS = ['%H', '%P', '%s', '%an', '%ae', '%aI', '%D'];

export type ErrorKind = 'no-folder' | 'not-repo' | 'no-commits' | 'git-not-found' | 'git';

/** A failure the view shows as a state. `message` is plain text for the user; for kind 'git' it is git's error text. */
export class GitError extends Error {
  constructor(readonly kind: ErrorKind, message: string) {
    super(message);
  }
}

const STATE_TEXT: Record<Exclude<ErrorKind, 'git'>, string> = {
  'no-folder': 'No folder open',
  'not-repo': 'Not a git repository',
  'no-commits': 'Repository has no commits',
  'git-not-found': 'git not found on PATH',
};
export const gitError = (kind: Exclude<ErrorKind, 'git'>) => new GitError(kind, STATE_TEXT[kind]);

/** A failure's text: git's stderr if it has one, else the Error's message, else the value itself. */
export const errText = (err: unknown): string => {
  const e = err as { stderr?: string; message?: string } | null | undefined;
  return e?.stderr?.trim() || e?.message || String(err);
};

/** Turns a failed git call in `cwd` into a GitError, asking git (by exit code, not message text) why it failed. */
async function classify(cwd: string, err: unknown): Promise<GitError> {
  if ((err as { code?: unknown }).code === 'ENOENT') return gitError('git-not-found');
  try {
    await git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']);
  } catch (probe) {
    // rev-parse exits 128 outside a repo and 1 when HEAD doesn't resolve (unborn branch).
    const code = (probe as { code?: unknown }).code;
    if (code === 128) return gitError('not-repo');
    if (code === 1) return gitError('no-commits');
  }
  return new GitError('git', errText(err));
}

/** Filters for the commit list; empty or missing fields mean "no filter". */
export interface LogFilter { text?: string; branches?: string[]; authors?: string[] }

const REVS = ['HEAD', '--branches', '--remotes', '--tags'];

/** The Branch dropdown's choices: `HEAD`, then local branches, then remote-tracking branches (remotes' `HEAD` pointers dropped). Throws GitError. */
export async function listRefs(cwd: string): Promise<Ref[]> {
  try {
    return await refNames(cwd);
  } catch (err) {
    throw await classify(cwd, err);
  }
}

async function refNames(cwd: string): Promise<Ref[]> {
  // for-each-ref sorts by refname, so refs/heads/* come before refs/remotes/*.
  const out = await git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  return [HEAD, ...out.split('\n').flatMap((r) => toRef(r) ?? [])];
}

/** Basic-regex escape: `.[*^$\` are the characters that aren't literal in a BRE. */
const bre = (s: string) => s.replace(/[\\.[*^$]/g, '\\$&');

/**
 * git's commit-limiting patterns: text (ignoring case, literally) and one exact-name `--author` per author (ORed; the committer
 * is ignored). Both are escaped basic regexes rather than `-F`, which would also make the `^…<` anchors literal.
 */
function patterns({ text, authors }: LogFilter): string[] {
  const args = (authors ?? []).map((a) => `--author=^${bre(a)} <`);
  // ponytail: -i is global in git, so with text set an author also matches a name differing only in case.
  if (text) args.push(`--grep=${bre(text)}`, '-i');
  return args.length ? ['--basic-regexp', ...args] : [];
}

/** `{ me, authors }`: `git config user.name` (if set) and every distinct author name (`%aN`) on any ref, sorted. Throws GitError. */
export async function listAuthors(cwd: string): Promise<{ me?: string; authors: string[] }> {
  try {
    // ponytail: walks the whole history on every first page, like listRefs; cache per HEAD/refs if it gets slow.
    const names = new Set((await git(cwd, ['log', '-z', '--format=%aN', ...REVS, '--'])).split('\0').filter(Boolean));
    const me = (await git(cwd, ['config', 'user.name']).catch(() => '')).trim() || undefined;
    return { me, authors: [...names].sort((a, b) => a.localeCompare(b, 'en')) };
  } catch (err) {
    throw await classify(cwd, err);
  }
}

/** The log's revisions: the filter's branches that still exist (also the trust boundary: nothing else reaches git), else every ref. */
async function revisions(cwd: string, branches?: string[]): Promise<string[]> {
  if (!branches?.length) return REVS;
  const known = new Set((await refNames(cwd)).map((r) => r.full));
  const revs = branches.filter((b) => known.has(b));
  return revs.length ? revs : REVS; // every chosen branch deleted: the filter is off, as the webview will see once refs arrive
}

/**
 * A page of `git log HEAD --branches --remotes --tags --topo-order` (every ref; a branch's commits stay together, children before parents).
 * `filter.branches` (full ref names from listRefs) replaces those refs; names that no longer exist are ignored.
 * `filter.text` keeps commits whose full message contains it (ignoring case, literally); if it is also a hash prefix of a listed
 * commit, that commit comes first, once. `filter.authors` keeps commits whose author name is exactly one of them. `skip` counts rows of that combined list. Throws GitError.
 */
export async function listCommits(cwd: string, { skip = 0, limit = 1000, filter = {} as LogFilter } = {}): Promise<Commit[]> {
  try {
    const revs = await revisions(cwd, filter.branches);
    const grep = patterns(filter);
    const log = async (format: string, s: number, n: number) => n <= 0 ? '' : git(cwd, [
      'log', '-z', `--format=${format}`, `--skip=${s}`, `--max-count=${n}`, '--decorate=full', '--topo-order', ...grep, ...revs, '--',
    ]);
    const page = async (s: number, n: number) => parseLog(await log(LOG_FIELDS.join('%x00'), s, n));
    const hit = filter.text ? await hashMatch(cwd, filter.text, revs, patterns({ authors: filter.authors })) : undefined;
    const commits = await (async () => {
      if (!hit) return await page(skip, limit);
      // The list is [hit, ...matches without hit]; map the page back onto the message matches.
      const drop = (cs: Commit[]) => cs.filter((c) => c.hash !== hit.hash);
      if (skip === 0) return [hit, ...drop(await page(0, limit))].slice(0, limit);
      const before = (await log('%H', 0, skip - 1)).split('\0').includes(hit.hash); // hit among the matches already passed
      return before ? page(skip, limit) : drop(await page(skip - 1, limit + 1)).slice(0, limit);
    })();
    if (!grep.length || !commits.length) return commits; // branch-only or no filter: git's parents are the graph's
    const visible = new Set((await git(cwd, ['rev-list', ...grep, ...revs, '--'])).split('\n').filter(Boolean));
    // The hit sits above its own descendants, so they don't draw edges up into it: they pass through it as if hidden.
    if (hit) visible.delete(hit.hash);
    const ancestry = (await git(cwd, ['rev-list', '--topo-order', '--parents', ...revs, '--'])).split('\n').filter(Boolean).map((l) => l.split(' '));
    const near = nearestVisible(ancestry, visible);
    return commits.map((c) => ({ ...c, graphParents: near(c.parents) }));
  } catch (err) {
    throw await classify(cwd, err);
  }
}

export interface HistorySnapshot { commits: Commit[]; stopped?: SequencerState; refs: Ref[]; authors: { me?: string; authors: string[] }; appliedFilter: LogFilter }

/**
 * A first page in one value: the commits, a stopped revert/cherry-pick, the Branch and User dropdowns' choices, and `appliedFilter`:
 * `filter` without branches not in listRefs and authors not in listAuthors (`me` counts), empty fields omitted. The commits use it. Throws GitError.
 */
export async function historySnapshot(cwd: string, { limit = 1000, filter = {} as LogFilter } = {}): Promise<HistorySnapshot> {
  const [refs, authors] = await Promise.all([listRefs(cwd), listAuthors(cwd)]);
  const known = new Set(refs.map((r) => r.full));
  const people = new Set([...authors.authors, ...(authors.me ? [authors.me] : [])]);
  const appliedFilter: LogFilter = {};
  if (filter.text) appliedFilter.text = filter.text;
  const branches = filter.branches?.filter((b) => known.has(b));
  if (branches?.length) appliedFilter.branches = branches;
  const kept = filter.authors?.filter((a) => people.has(a));
  if (kept?.length) appliedFilter.authors = kept;
  const [commits, stopped] = await Promise.all([listCommits(cwd, { limit, filter: appliedFilter }), sequencerState(cwd)]);
  return { commits, ...(stopped ? { stopped } : {}), refs, authors, appliedFilter };
}

/**
 * For filtered lists: maps a commit's real parents to its nearest visible ancestors. A visible parent is a solid edge; a hidden
 * one is walked through hidden ancestors to the visible commits it reaches, each a broken edge. Parent order is kept, duplicates
 * dropped, solid beats broken. `ancestry` is `rev-list --topo-order --parents` (children before parents).
 * ponytail: recomputed per request over the whole history, and a hidden commit's set can grow with the visible ones; cache by
 * filter and ref state if this gets slow on very large repositories.
 */
function nearestVisible(ancestry: string[][], visible: Set<string>): (parents: string[]) => GraphParent[] {
  const reach = new Map<string, string[]>(); // hidden commit -> nearest visible ancestors, in parent order
  const edges = (parents: string[]): GraphParent[] => {
    const out = new Map<string, boolean>();
    for (const p of parents) {
      if (visible.has(p)) out.set(p, false);
      else for (const a of reach.get(p) ?? []) if (!out.has(a)) out.set(a, true);
    }
    return [...out].map(([hash, broken]) => ({ hash, broken }));
  };
  // Parents before children, so each hidden parent's set is ready when its child needs it (no recursion on long hidden runs).
  for (let i = ancestry.length - 1; i >= 0; i--) {
    const [h, ...ps] = ancestry[i]!;
    if (!visible.has(h!)) reach.set(h!, edges(ps).map((e) => e.hash));
  }
  return edges;
}

/** The listed commit that `text` (4–40 hex chars) is a unique hash prefix of, if any. */
async function hashMatch(cwd: string, text: string, revs: string[], authors: string[]): Promise<Commit | undefined> {
  if (!/^[0-9a-f]{4,40}$/i.test(text)) return undefined;
  const hash = await git(cwd, ['rev-parse', '--verify', '-q', `${text}^{commit}`]).then((o) => o.trim(), () => '');
  if (!hash.startsWith(text.toLowerCase())) return undefined; // ambiguous, unknown, or a ref name that happens to be hex
  // Listed: reachable from the log's refs (nothing left once they're excluded).
  if (await git(cwd, ['rev-list', '-1', hash, '--not', ...revs, '--'])) return undefined;
  if (authors.length && !(await git(cwd, ['rev-list', '--no-walk', ...authors, hash, '--']))) return undefined; // by a chosen author
  return parseLog(await git(cwd, ['log', '-z', '-1', `--format=${LOG_FIELDS.join('%x00')}`, '--decorate=full', hash, '--']))[0];
}

/** Parses `git log -z` output whose fields are LOG_FIELDS joined by NUL. */
export function parseLog(out: string): Commit[] {
  const f = out.split('\0');
  const commits: Commit[] = [];
  for (let i = 0; i + LOG_FIELDS.length <= f.length; i += LOG_FIELDS.length) {
    const [hash = '', parents = '', subject = '', authorName = '', authorEmail = '', authorDate = '', refs = ''] = f.slice(i);
    commits.push({
      hash, subject, authorName, authorEmail, authorDate,
      parents: parents ? parents.split(' ') : [],
      refs: refs ? decorations(refs) : [],
    });
  }
  return commits;
}

export interface CommitDetails extends Omit<Commit, 'refs'> {
  /** Full raw message: subject, blank line, body. */
  message: string;
}

/** One commit with its full message. `hash` must be a (possibly abbreviated) hex object name. */
export async function commitDetails(cwd: string, hash: string): Promise<CommitDetails> {
  // Trust boundary: the hash comes from the webview; refuse anything git could read as an option or rev expression.
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error(`Not a commit hash: ${hash}`);
  const out = await git(cwd, ['show', '-s', '--format=%H%x00%P%x00%s%x00%an%x00%ae%x00%aI%x00%B', hash, '--']);
  const [h = '', parents = '', subject = '', authorName = '', authorEmail = '', authorDate = '', ...rest] = out.split('\0');
  return {
    hash: h, subject, authorName, authorEmail, authorDate,
    parents: parents ? parents.split(' ') : [],
    message: rest.join('\0').replace(/\n+$/, ''),
  };
}

export interface ChangedFile {
  /** A, M, D, R (rename score dropped), or another git status letter such as T. */
  status: string;
  path: string;
  /** Set for renames: the path before. */
  oldPath?: string;
  /** numstat reported `-`: git sees binary content. */
  binary: boolean;
  /** Combined lists only: the revisions the diff runs between (base undefined = the file starts empty). */
  base?: string;
  target?: string;
}

/** Local and remote-tracking branches that contain the commit (`git branch -a --contains`), short names; remotes' `HEAD` pointers dropped. */
export async function branchesContaining(cwd: string, hash: string): Promise<string[]> {
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error(`Not a commit hash: ${hash}`);
  const out = await git(cwd, ['branch', '-a', '--contains', hash, '--format=%(refname)']);
  return out.split('\n').flatMap((r) => toRef(r)?.name ?? []); // blank lines and a detached HEAD give nothing
}

/** Files a commit changed: against its first parent, or everything as added for a root commit. Renames detected. */
export async function changedFiles(cwd: string, hash: string): Promise<ChangedFile[]> {
  // Trust boundary: firstParent rejects anything but a hex hash.
  return diffFiles(cwd, await firstParent(cwd, hash), hash);
}

async function diffFiles(cwd: string, parent: string | undefined, hash: string): Promise<ChangedFile[]> {
  const out = await git(cwd, [
    'diff-tree', '-r', '-M', '-z', '--raw', '--numstat', '--no-commit-id',
    ...(parent ? [parent, hash] : ['--root', hash]), '--',
  ]);
  return parseDiffTree(out);
}

/** Parses `git diff-tree -z --raw --numstat`: all raw records, then numstat records in the same order. */
export function parseDiffTree(out: string): ChangedFile[] {
  const f = out.split('\0');
  const files: ChangedFile[] = [];
  let i = 0;
  while (f[i]?.startsWith(':')) {
    const status = f[i]!.split(' ').at(-1)!.charAt(0);
    if (status === 'R' || status === 'C') files.push({ status, oldPath: f[i + 1]!, path: f[i + 2]!, binary: false });
    else files.push({ status, path: f[i + 1]!, binary: false });
    i += status === 'R' || status === 'C' ? 3 : 2;
  }
  for (const file of files) {
    const stat = f[i] ?? '';
    // numstat: "added\tdeleted\tpath", or "added\tdeleted\t" followed by old and new paths for renames.
    file.binary = stat.startsWith('-\t-\t');
    i += stat.endsWith('\t') ? 3 : 1;
  }
  return files;
}

const hex = (h: string) => {
  if (!/^[0-9a-f]{4,64}$/i.test(h)) throw new Error(`Not a commit hash: ${h}`);
  return h;
};

/**
 * One combined file list for several commits on one line of history (each an ancestor of the newest).
 * Per file: base = first parent of the oldest selected commit that touched it, target = the newest one that did.
 * Files that don't exist at either end (added then deleted inside the selection) are omitted.
 */
/** combinedChanges' result: `gap` = unselected commits in between; `error` = why they can't be combined (files is then []). */
export type Combined = { files: ChangedFile[]; gap: number; error?: string };

export const DIFFERENT_BRANCHES = "Selected commits are on different branches; can't combine";

export async function combinedChanges(cwd: string, hashes: string[]): Promise<Combined> {
  hashes.forEach(hex);
  const tips = (await git(cwd, ['merge-base', '--independent', ...hashes])).trim().split('\n');
  if (tips.length !== 1) return { files: [], gap: 0, error: DIFFERENT_BRANCHES };
  const base = (await git(cwd, ['merge-base', '--octopus', ...hashes])).trim();
  const isSelected = (full: string) => hashes.some((h) => full.startsWith(h.toLowerCase()));
  // Newest first; children before parents. `^base` bounds the walk; base itself is added back if selected.
  const lines = (await git(cwd, ['rev-list', '--topo-order', '--parents', tips[0]!, `^${base}`, '--'])).trim().split('\n');
  const walked = lines.filter(Boolean).map((l) => l.split(' '));
  const ordered = walked.filter(([h]) => isSelected(h!));
  const gap = walked.length - ordered.length; // commits between base and tip that weren't selected
  if (isSelected(base)) ordered.push([base, ...(await git(cwd, ['show', '-s', '--format=%P', base, '--'])).trim().split(' ')]);

  const byPath = new Map<string, { first: string; firstStatus: string; firstParent?: string; last: string; lastStatus: string; binary: boolean; touches: number }>();
  for (const [hash, parent] of ordered.reverse()) { // oldest first
    for (const f of await diffFiles(cwd, parent || undefined, hash!)) {
      // ponytail: a rename counts as delete old + add new, so combined lists show no R; track renames if users miss them.
      const parts = f.oldPath && f.status === 'R' ? [{ path: f.oldPath, status: 'D' }, { path: f.path, status: 'A' }]
        : [{ path: f.path, status: f.status === 'C' ? 'A' : f.status }];
      for (const { path, status } of parts) {
        const e = byPath.get(path);
        if (e) Object.assign(e, { last: hash!, lastStatus: status, binary: e.binary || f.binary, touches: e.touches + 1 });
        else byPath.set(path, { first: hash!, firstStatus: status, firstParent: parent || undefined, last: hash!, lastStatus: status, binary: f.binary, touches: 1 });
      }
    }
  }
  const files: ChangedFile[] = [];
  for (const [path, e] of [...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const before = e.firstStatus !== 'A';
    const after = e.lastStatus !== 'D';
    if (!before && !after) continue;
    const status = !before ? 'A' : !after ? 'D' : e.touches === 1 ? e.firstStatus : 'M';
    files.push({ status, path, binary: e.binary, ...(e.firstParent && { base: e.firstParent }), target: e.last });
  }
  return { files, gap };
}

/**
 * Files differing between a commit and the working tree as it is on disk: tracked changes (staged or not, renames
 * detected) plus untracked files that aren't ignored, the latter as added. Sorted by path.
 */
export async function localChanges(cwd: string, hash: string): Promise<ChangedFile[]> {
  hex(hash);
  const tracked = parseDiffTree(await git(cwd, ['diff', '--no-color', '--no-ext-diff', '-M', '-z', '--raw', '--numstat', hash, '--']));
  const untracked = (await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--'])).split('\0').filter(Boolean);
  const added = await Promise.all(untracked.map(async (path) => ({
    // ponytail: git's binary heuristic (a NUL in the first 8000 bytes), ignoring gitattributes; unreadable = text.
    status: 'A', path, binary: (await readFile(join(cwd, path)).catch(() => Buffer.alloc(0))).subarray(0, 8000).includes(0),
  })));
  return [...tracked, ...added].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** First parent of a commit, or undefined for a root commit. `hash` must be a hex object name. */
export async function firstParent(cwd: string, hash: string): Promise<string | undefined> {
  // Trust boundary: hashes come from the webview; refuse anything git could read as an option or rev expression.
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error(`Not a commit hash: ${hash}`);
  return (await git(cwd, ['show', '-s', '--format=%P', hash, '--'])).trim().split(' ').filter(Boolean)[0];
}

/** Content of `path` at commit `rev` (`git show <rev>:<path>`), or '' when the path doesn't exist there. */
export async function fileAtRevision(cwd: string, rev: string, path: string): Promise<string> {
  if (!/^[0-9a-f]{4,64}$/i.test(rev)) throw new Error(`Not a commit hash: ${rev}`);
  try {
    // LC_ALL=C: the stderr match below needs git's untranslated messages.
    return await git(cwd, ['show', `${rev}:${path}`], { LC_ALL: 'C' });
  } catch (err) {
    if (/does not exist in|exists on disk, but not in/.test((err as { stderr?: string }).stderr ?? '')) return '';
    throw err;
  }
}

/** What checking out `hash` means: the local branches whose tip it is (string[]), or the hash itself to detach at (string). */
export async function checkoutTarget(cwd: string, hash: string): Promise<string[] | string> {
  const branches = (await git(cwd, ['for-each-ref', `--points-at=${hex(hash)}`, '--format=%(refname:short)', 'refs/heads/']))
    .split('\n').filter(Boolean);
  return branches.length ? branches : hash;
}

/** A refused checkout. `localChanges`: git refused because uncommitted (or untracked) files would be overwritten. */
export class CheckoutRefused extends Error {
  constructor(message: string, readonly localChanges: boolean) {
    super(message);
  }
}

/** Plain `git checkout` (never forced) of a branch, or of a hash with HEAD detached. Throws CheckoutRefused with git's reason if it refuses. */
export async function checkout(cwd: string, target: { branch: string } | { detach: string }): Promise<void> {
  try {
    // LC_ALL=C: the "would be overwritten" match below needs git's untranslated messages.
    if ('branch' in target) await git(cwd, ['checkout', '-q', target.branch, '--'], { LC_ALL: 'C' });
    else await git(cwd, ['checkout', '-q', '--detach', hex(target.detach), '--'], { LC_ALL: 'C' });
  } catch (err) {
    const text = errText(err);
    throw new CheckoutRefused(text, /would be overwritten by checkout/.test(text));
  }
}

export const STASH_KEPT = 'Checked out, but your changes conflicted with it, so they were kept in stash (still in the stash list as stash@{0}).';

const topStash = async (cwd: string) => (await git(cwd, ['stash', 'list', '-n1', '--format=%H'])).trim();

/**
 * Stash (including untracked files), checkout, `stash pop`. Returns 'restored' when the changes applied cleanly,
 * 'kept in stash' when the pop conflicted (the entry stays in the stash list). Never discards uncommitted changes:
 * if the checkout itself fails, the stash is popped back onto the unchanged HEAD and the error rethrown.
 */
export async function smartCheckout(cwd: string, target: { branch: string } | { detach: string }): Promise<'restored' | 'kept in stash'> {
  const before = await topStash(cwd);
  await git(cwd, ['stash', 'push', '-q', '-u', '-m', 'stagehand: stash & checkout']);
  const stashed = (await topStash(cwd)) !== before; // nothing to save → no new entry; don't pop someone else's
  try {
    await checkout(cwd, target);
  } catch (err) {
    if (stashed) await git(cwd, ['stash', 'pop', '-q']);
    throw err;
  }
  if (!stashed) return 'restored';
  try {
    await git(cwd, ['stash', 'pop', '-q']);
    return 'restored';
  } catch {
    // git keeps the entry whenever pop fails.
    return 'kept in stash';
  }
}


export const REVERT_DIRTY = 'Commit or stash your changes before reverting';
export const CHERRY_PICK_DIRTY = 'Commit or stash your changes before cherry-picking';
export type SequencerOp = 'revert' | 'cherry-pick';
export type SequencerState = { op: SequencerOp; at: string };

/**
 * A stopped revert or cherry-pick and the commit it waits on: REVERT_HEAD / CHERRY_PICK_HEAD,
 * else the next `revert`/`pick` line of the sequencer's todo; undefined when neither is in progress.
 */
export async function sequencerState(cwd: string): Promise<SequencerState | undefined> {
  const gitPath = async (p: string) => resolve(cwd, (await git(cwd, ['rev-parse', '--git-path', p])).trim());
  for (const [file, op] of [['REVERT_HEAD', 'revert'], ['CHERRY_PICK_HEAD', 'cherry-pick']] as const) {
    try {
      return { op, at: (await readFile(await gitPath(file), 'utf8')).trim() };
    } catch {
      // no conflict pending for this one; a sequence may still be stopped (e.g. the conflict was committed by hand)
    }
  }
  try {
    const m = (await readFile(join(await gitPath('sequencer'), 'todo'), 'utf8')).match(/^(revert|pick) ([0-9a-f]+)/m);
    return m ? { op: m[1] === 'pick' ? 'cherry-pick' : 'revert', at: m[2]! } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs `git revert --no-edit` (newest first) or `git cherry-pick` (oldest first): one new commit each, git's default message.
 * Refuses (throws, nothing touched) when a commit isn't (revert) / already is (cherry-pick) an ancestor of HEAD,
 * or tracked files have uncommitted changes.
 * Returns the commit the sequence stopped at on a conflict (earlier ones stay committed), else undefined.
 */
async function sequence(cwd: string, op: SequencerOp, hashes: string[]): Promise<string | undefined> {
  hashes.forEach(hex);
  for (const h of hashes) {
    let inHead = true;
    try {
      await git(cwd, ['merge-base', '--is-ancestor', h, 'HEAD']);
    } catch (err) {
      if ((err as { code?: unknown }).code !== 1) throw new Error(errText(err));
      inHead = false;
    }
    if (op === 'revert' && !inHead) throw new Error(`Can't revert: ${h.slice(0, 8)} isn't in the current branch`);
    if (op === 'cherry-pick' && inHead) throw new Error(`Can't cherry-pick: ${h.slice(0, 8)} is already in the current branch`);
  }
  // ponytail: any tracked change refuses, even one the commits wouldn't touch; untracked files in the way are left to git.
  if ((await git(cwd, ['status', '--porcelain', '--untracked-files=no'])).trim()) {
    throw new Error(op === 'revert' ? REVERT_DIRTY : CHERRY_PICK_DIRTY);
  }
  // A descendant has more ancestors than its ancestor (commit dates can be skewed). git keeps the given order.
  const count = new Map(await Promise.all(hashes.map(async (h) => [h, Number(await git(cwd, ['rev-list', '--count', h, '--']))] as const)));
  const ordered = [...hashes].sort((a, b) => (op === 'revert' ? count.get(b)! - count.get(a)! : count.get(a)! - count.get(b)!));
  try {
    await git(cwd, op === 'revert' ? ['revert', '--no-edit', ...ordered] : ['cherry-pick', ...ordered], { LC_ALL: 'C' });
    return undefined;
  } catch (err) {
    const state = await sequencerState(cwd);
    if (state) return state.at;
    throw new Error(errText(err));
  }
}

/** Reverts the commits newest first (see `sequence`). */
export const revert = (cwd: string, hashes: string[]) => sequence(cwd, 'revert', hashes);
/** Cherry-picks the commits onto HEAD oldest first, no `-x` (see `sequence`). */
export const cherryPick = (cwd: string, hashes: string[]) => sequence(cwd, 'cherry-pick', hashes);

/** `git <revert|cherry-pick> --continue` (message accepted as is). Returns where the sequence stopped next, else undefined; throws git's reason if it can't continue. */
export async function sequencerContinue(cwd: string): Promise<string | undefined> {
  const before = await sequencerState(cwd);
  try {
    await git(cwd, [before?.op ?? 'revert', '--continue'], { GIT_EDITOR: 'true', LC_ALL: 'C' });
  } catch (err) {
    const at = (await sequencerState(cwd))?.at;
    if (at && at !== before?.at) return at; // the next commit conflicted
    throw new Error(errText(err));
  }
  return (await sequencerState(cwd))?.at;
}

/** `git <revert|cherry-pick> --abort`: undoes the whole sequence, back to the HEAD before it started. */
export async function sequencerAbort(cwd: string): Promise<void> {
  const op = (await sequencerState(cwd))?.op ?? 'revert';
  try {
    await git(cwd, [op, '--abort'], { LC_ALL: 'C' });
  } catch (err) {
    throw new Error(errText(err));
  }
}

export const BRANCH_CHANGED = 'The branch changed while editing; try again';

/** Whether `hash` is reachable from the current branch's upstream (false when there is none, or HEAD is detached). */
export async function isPushed(cwd: string, hash: string): Promise<boolean> {
  hex(hash);
  try {
    await git(cwd, ['rev-parse', '--verify', '-q', '@{upstream}']);
  } catch {
    return false;
  }
  try {
    await git(cwd, ['merge-base', '--is-ancestor', hash, '@{upstream}']);
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false;
    throw new Error(errText(err));
  }
}

/** The full hash HEAD points at. */
export const headCommit = async (cwd: string) => (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();

/**
 * Rewords `hash` (an ancestor of HEAD) without touching the working tree or index: `commit-tree` a copy with the same
 * tree, parents and author and the new message (committer date now), re-creates every commit between it and HEAD with
 * its parents remapped (merges included), then moves HEAD's ref (the branch, or HEAD when detached) by compare-and-swap
 * against `oldHead` (default: HEAD now). Throws BRANCH_CHANGED, writing no ref, if HEAD has moved. Returns the new hash.
 */
export async function editMessage(cwd: string, hash: string, message: string, oldHead?: string): Promise<string> {
  hex(hash);
  if (!message.trim()) throw new Error('The commit message is empty');
  const head = oldHead ?? await headCommit(cwd);
  hex(head);
  const full = (await git(cwd, ['rev-parse', '--verify', `${hash}^{commit}`])).trim();
  try {
    await git(cwd, ['merge-base', '--is-ancestor', full, head]);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 1) throw new Error(errText(err));
    throw new Error(`Can't edit: ${hash.slice(0, 8)} isn't in the current branch`);
  }
  let ref = 'HEAD';
  try {
    ref = (await git(cwd, ['symbolic-ref', '-q', 'HEAD'])).trim();
  } catch {
    // detached: HEAD itself moves
  }
  const remap = new Map<string, string>();
  // Raw commit objects as latin1 strings: one char per byte, so any message encoding survives the round trip.
  const catFile = async (c: string) => (await execFileAsync('git', ['cat-file', 'commit', c], { cwd, encoding: 'latin1', maxBuffer: 256 * 1024 * 1024 })).stdout;
  // The edited commit: commit-tree with the same tree, parents and author, the new message, committer date now.
  const raw = await catFile(full);
  const headers = raw.slice(0, raw.indexOf('\n\n')).split('\n');
  const value = (k: string) => headers.filter((h) => h.startsWith(`${k} `)).map((h) => h.slice(k.length + 1));
  const [, name, email, date] = /^(.*) <(.*)> (\d+ [+-]\d{4})$/.exec(Buffer.from(value('author')[0] ?? '', 'latin1').toString()) ?? [];
  if (date === undefined) throw new Error(`Can't read the author of ${full}`);
  const env = { GIT_AUTHOR_NAME: name!, GIT_AUTHOR_EMAIL: email!, GIT_AUTHOR_DATE: `@${date}` };
  const args = ['commit-tree', value('tree')[0]!, ...value('parent').flatMap((p) => ['-p', p]), '-F', '-'];
  remap.set(full, (await gitInput(cwd, args, `${message.replace(/\s+$/, '')}\n`, env)).trim());
  // Its committer line (now) is reused for the descendants.
  const committer = (await catFile(remap.get(full)!)).split('\n').find((h) => h.startsWith('committer '))!;
  // Descendants of the edited commit up to HEAD, parents before children: the same object bytes with parents remapped
  // and the new committer. A signature (gpgsig, multi-line) would no longer verify, so it is dropped.
  const between = (await git(cwd, ['rev-list', '--topo-order', '--reverse', '--ancestry-path', `${full}..${head}`, '--'])).split('\n').filter(Boolean);
  for (const c of between) {
    const obj = await catFile(c);
    const cut = obj.indexOf('\n\n');
    let inSig = false;
    const kept = obj.slice(0, cut).split('\n').filter((h) => {
      inSig = /^gpgsig(-sha256)? /.test(h) || (inSig && h.startsWith(' '));
      return !inSig;
    }).map((h) => (h.startsWith('parent ') ? `parent ${remap.get(h.slice(7)) ?? h.slice(7)}` : h.startsWith('committer ') ? committer : h));
    const bytes = Buffer.from(kept.join('\n') + obj.slice(cut), 'latin1');
    remap.set(c, (await gitInput(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'], bytes, {})).trim());
  }
  try {
    await git(cwd, ['update-ref', '-m', `stagehand: reword ${full.slice(0, 8)}`, ref, remap.get(head)!, head]);
  } catch (err) {
    if ((await headCommit(cwd)) !== head) throw new Error(BRANCH_CHANGED);
    throw new Error(errText(err));
  }
  return remap.get(full)!;
}

/** git with `input` on stdin; committer date always now. */
function gitInput(cwd: string, args: string[], input: string | Buffer, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((res, rej) => {
    const full = { ...process.env, ...env };
    delete full.GIT_COMMITTER_DATE; // committer date = now
    const child = execFile('git', args, { cwd, env: full }, (err, stdout) => (err ? rej(err) : res(stdout)));
    child.stdin!.end(input);
  });
}

export type RefKind = 'branch' | 'tag';

/** Why `name` can't be a new branch/tag (`check-ref-format`, already exists), or undefined if it can. Messages are ours, not git's. */
export async function refNameError(cwd: string, kind: RefKind, name: string): Promise<string | undefined> {
  const invalid = `Not a valid ${kind} name`;
  if (!name || name.startsWith('-')) return invalid; // would be read as an option
  try {
    if (kind === 'branch') {
      // --branch also expands `@{-1}`-style shorthands; only accept names it prints back unchanged.
      if ((await git(cwd, ['check-ref-format', '--branch', name])).trim() !== name) return invalid;
    } else await git(cwd, ['check-ref-format', `refs/tags/${name}`]);
  } catch {
    return invalid;
  }
  try {
    await git(cwd, ['show-ref', '--verify', '--quiet', `refs/${kind === 'branch' ? 'heads' : 'tags'}/${name}`]);
    return `A ${kind} named '${name}' already exists`;
  } catch {
    return undefined;
  }
}

async function checkRefName(cwd: string, kind: RefKind, name: string): Promise<void> {
  const error = await refNameError(cwd, kind, name);
  if (error) throw new Error(error);
}

/**
 * Creates branch `name` at `hash`, then switches to it (uncommitted changes come along as git allows).
 * The branch is created first so a refused switch leaves it in place; that refusal throws git's text.
 */
export async function newBranch(cwd: string, hash: string, name: string): Promise<void> {
  await checkRefName(cwd, 'branch', name);
  try {
    await git(cwd, ['branch', name, hex(hash)]);
    await git(cwd, ['switch', name]);
  } catch (err) {
    throw new Error(errText(err));
  }
}

/** Creates the lightweight tag `name` at `hash`. */
export async function newTag(cwd: string, hash: string, name: string): Promise<void> {
  await checkRefName(cwd, 'tag', name);
  try {
    await git(cwd, ['tag', name, hex(hash)]);
  } catch (err) {
    throw new Error(errText(err));
  }
}

export type ResetMode = 'mixed' | 'soft' | 'keep';

/** `git reset --<mode> <hash>`: moves the current branch (or detached HEAD). Hard is never allowed; git's refusal text is thrown. */
export async function reset(cwd: string, hash: string, mode: ResetMode): Promise<void> {
  if (!['mixed', 'soft', 'keep'].includes(mode)) throw new Error(`Not a reset mode: ${mode}`);
  try {
    await git(cwd, ['reset', '-q', `--${mode}`, hex(hash), '--']);
  } catch (err) {
    throw new Error(errText(err));
  }
}

/** `git reset --soft HEAD~1` for `hash`, which must still be HEAD and be neither a merge nor the root: its changes stay staged. */
export async function undoCommit(cwd: string, hash: string): Promise<void> {
  const short = hex(hash).slice(0, 8);
  const [head, ...parents] = (await git(cwd, ['rev-list', '--parents', '-n', '1', 'HEAD'])).trim().split(' ');
  if (!head!.startsWith(hash.toLowerCase())) throw new Error(`Can't undo: ${short} is no longer HEAD`);
  if (parents.length > 1) throw new Error("Can't undo a merge commit");
  if (!parents.length) throw new Error("Can't undo the root commit");
  try {
    await git(cwd, ['reset', '-q', '--soft', parents[0]!, '--']);
  } catch (err) {
    throw new Error(errText(err));
  }
}
