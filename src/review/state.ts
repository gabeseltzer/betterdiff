// A branch's commits as the review sees them: which are reviewed, where the review base is, what
// can be folded into it. No vscode import.
import { createHash } from 'node:crypto';
import { type Git, tryRun } from '../git/exec';
import { type Commit, type Comparison, type FileChange, WORKING_TREE, changedFiles, changedNames, commitsBetween, replayedTree, resolve } from '../git/model';
import { MERGE_BASE, type ReviewData } from './store';

/**
 * What a diff changes, whatever its line numbers and whitespace: the same for a commit before and
 * after a rebase that didn't touch it (as `git patch-id` is).
 */
export function patchIdOf(diff: string): string {
	const hash = createHash('sha1');
	for (const line of diff.split('\n')) {
		if (line.startsWith('+') || line.startsWith('-')) {
			hash.update(line.replace(/\s+/g, ''));
			hash.update('\n');
		}
	}
	return hash.digest('hex');
}

/** What is true of two revisions for good, kept for the next refresh: the oldest goes first. */
function remember<T>(cache: Map<string, Promise<T>>, key: string, max: number, make: () => Promise<T>): Promise<T> {
	let hit = cache.get(key);
	if (!hit) {
		hit = make();
		cache.set(key, hit);
		hit.catch(() => cache.delete(key));
		if (cache.size > max) {
			cache.delete(cache.keys().next().value!);
		}
	}
	return hit;
}

const SHA = /^[0-9a-f]{40,64}$/;
/** Both sides as commits, when neither is the working tree nor a name that can't be resolved. */
async function pinned(git: Git, base: string, head: string): Promise<string | undefined> {
	if (head === WORKING_TREE) {
		return undefined;
	}
	const [from, to] = await Promise.all([base, head].map((rev) => (SHA.test(rev) ? rev : resolve(git, rev))));
	return from && to ? `${git.cwd}\0${from}\0${to}` : undefined;
}

/** So many commits to one git command: a command line is only so long. */
const CHUNK = 200;
const chunks = <T>(all: readonly T[]): T[][] => Array.from({ length: Math.ceil(all.length / CHUNK) }, (_, i) => all.slice(i * CHUNK, (i + 1) * CHUNK));
/** a control character no patch or path has, before each commit of the output */
const MARK = '\x01';

const SHOW = ['-c', 'core.quotePath=false', 'show', `--format=${MARK}%H`, '--patch', '--no-color', '--no-ext-diff', '--no-textconv'];
// a commit never changes, so neither does its patch id
const patchIds = new Map<string, Promise<string>>();

/**
 * The commits' patch ids, the ones not known yet from one `git show` of them all. A merge, or a
 * commit that changes nothing, is only ever itself.
 */
export function patchIdsOf(git: Git, commits: readonly Pick<Commit, 'sha' | 'parents'>[]): Promise<string[]> {
	const key = (sha: string) => `${git.cwd}\0${sha}`;
	const unknown: string[] = [];
	for (const commit of commits) {
		if (commit.parents.length > 1) {
			patchIds.set(key(commit.sha), Promise.resolve(commit.sha));
		} else if (!patchIds.has(key(commit.sha)) && !unknown.includes(commit.sha)) {
			unknown.push(commit.sha);
		}
	}
	for (const shas of chunks(unknown)) {
		const shown = git.run([...SHOW, ...shas]).then((out) => new Map(out.split(MARK).slice(1).map((part) => {
			const end = part.indexOf('\n');
			const diff = part.slice(end + 1);
			return [part.slice(0, end).trim(), /^[+-]/m.test(diff) ? patchIdOf(diff) : undefined] as const;
		})), () => new Map<string, string | undefined>());
		for (const sha of shas) {
			patchIds.set(key(sha), shown.then((ids) => ids.get(sha) ?? sha));
		}
	}
	return Promise.all(commits.map((c) => patchIds.get(key(c.sha))!));
}

/** A commit's patch id. */
export async function patchId(git: Git, commit: Pick<Commit, 'sha' | 'parents'>): Promise<string> {
	return (await patchIdsOf(git, [commit]))[0];
}

// nor do the files it changed
const commitPaths = new Map<string, Promise<string[]>>();

/**
 * The paths each commit changed (against its first parent, a renamed file under its new name):
 * as `changedFiles` of the commit has them, from one `git log` for the commits not known yet.
 */
export async function pathsOf(git: Git, commits: readonly Pick<Commit, 'sha'>[]): Promise<Map<string, string[]>> {
	const key = (sha: string) => `${git.cwd}\0${sha}`;
	const unknown = [...new Set(commits.map((c) => c.sha))].filter((sha) => !commitPaths.has(key(sha)));
	for (const shas of chunks(unknown)) {
		const logged = git.run([
			'log', '--no-walk=unsorted', `--format=${MARK}%H`, '--name-only', '-z', '--find-renames', '--ignore-submodules', '--diff-merges=first-parent', ...shas, '--',
		]).then((out) => new Map(out.split(MARK).slice(1).map((part) => {
			const [sha, ...names] = part.split('\0');
			return [sha.trim(), names.map((n) => n.replace(/^\n/, '')).filter(Boolean)] as const;
		})));
		for (const sha of shas) {
			const paths = logged.then((all) => all.get(sha) ?? []);
			commitPaths.set(key(sha), paths);
			paths.catch(() => commitPaths.delete(key(sha)));
		}
	}
	return new Map(await Promise.all(commits.map(async (c) => [c.sha, await commitPaths.get(key(c.sha))!] as const)));
}

/**
 * How many of `commits` are viewed: marked so, or with every file they changed viewed (which is
 * all a commit of a branch that isn't checked out can be).
 */
export async function viewedCount(git: Git, data: ReviewData, commits: readonly Commit[]): Promise<number> {
	const [ids, paths] = await Promise.all([patchIdsOf(git, commits), pathsOf(git, commits)]);
	return commits.filter((c, i) => {
		const files = paths.get(c.sha) ?? [];
		const seen = data.viewed[`commit:${ids[i]}`];
		return data.reviewed[ids[i]] !== undefined || (files.length > 0 && seen !== undefined && files.every((p) => seen[p] !== undefined));
	}).length;
}

export interface ReviewState {
	/** the branch's commits since it forked, oldest first */
	commits: Commit[];
	patchIds: Map<string, string>;
	/** by sha */
	reviewed: Set<string>;
	/** not reviewed, but a commit with this subject was: it changed since */
	amended: Set<string>;
	/** an amended commit → the commit that was reviewed in its place (when that was recorded) */
	amendedFrom: Map<string, string>;
	/** where the branch comparison starts, when that isn't the fork point */
	base?: Commit;
	/** the branch below in the stack, when the base is where it ends: the default, not one that was set */
	stackedOn?: string;
	/** the branch below in the stack, wherever the base is: the base can be put back where it ends */
	below?: string;
	/** the base and everything below it */
	folded: Set<string>;
	/** the reviewed commits right above the base: `to` is the topmost */
	fold?: { to: Commit; count: number };
}

/** Where the branch below in the stack ends: its merge base with the branch reviewed. */
export interface StackedBase {
	sha: string;
	/** the branch below */
	parent: string;
}

/**
 * The review of `fork..head`, with the base found again by patch id after a rebase. With no base
 * set (or the one set gone), it is where the branch below in the stack ends, when `stacked` finds one.
 * (It is asked either way: the review says whether there is a branch below to go back to.)
 */
export async function reviewState(git: Git, data: ReviewData, fork: string, head: string, stacked?: () => Promise<StackedBase | undefined>): Promise<ReviewState> {
	const commits = await commitsBetween(git, fork, head);
	const ids = await patchIdsOf(git, commits);
	const patchIdsBySha = new Map(commits.map((c, i) => [c.sha, ids[i]]));
	const present = new Set(ids);
	const reviewed = new Set(commits.filter((c, i) => data.reviewed[ids[i]]).map((c) => c.sha));
	const stale = new Map(Object.entries(data.reviewed).filter(([id]) => !present.has(id)).map(([, r]) => [r.subject, r.sha]));
	const changed = commits.filter((c) => !reviewed.has(c.sha) && stale.has(c.subject));
	const amended = new Set(changed.map((c) => c.sha));
	const amendedFrom = new Map(changed.flatMap((c) => {
		const was = stale.get(c.subject);
		return was ? [[c.sha, was] as [string, string]] : [];
	}));

	let at = -1;
	let stackedOn: string | undefined;
	const set = data.base;
	if (set && set !== MERGE_BASE) {
		at = commits.findIndex((c) => c.sha === set.sha);
		if (at === -1) {
			at = ids.lastIndexOf(set.patchId);
		}
	}
	const stack = await stacked?.();
	const stackAt = stack ? commits.findIndex((c) => c.sha === stack.sha) : -1;
	const below = stackAt === -1 ? undefined : stack?.parent;
	if (at === -1 && set !== MERGE_BASE && below) {
		at = stackAt;
		stackedOn = below;
	}
	const base = at === -1 ? undefined : commits[at];
	const folded = new Set(base ? [base.sha, ...(await commitsBetween(git, fork, base.sha)).map((c) => c.sha)] : []);
	let top = at;
	while (top + 1 < commits.length && reviewed.has(commits[top + 1].sha)) {
		top++;
	}
	return {
		commits, patchIds: patchIdsBySha, reviewed, amended, amendedFrom, base, stackedOn, below, folded,
		fold: top > at ? { to: commits[top], count: top - at } : undefined,
	};
}

const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules', '--find-renames'];
// between two commits, they never change
const tracked = new Map<string, Promise<Map<string, string>>>();

/** One patch of the whole comparison, cut where each file's part starts: path → that part's id. */
async function trackedFingerprints(git: Git, base: string, head: string): Promise<Map<string, string>> {
	const range = head === WORKING_TREE ? [base] : [base, head];
	const [names, patch] = await Promise.all([changedNames(git, base, head), git.run([...DIFF, ...range, '--'])]);
	// a line of a patch's content starts with a space, + or -: only a file's header starts so
	const parts = patch.split(/^diff --git /m).slice(1);
	if (parts.length === names.length) {
		return new Map(names.map((change, i) => [change.path, patchIdOf(parts[i])]));
	}
	// not one part to a file (git's own order changed, say): ask for each
	return new Map(await Promise.all(names.map(async (change) => {
		const paths = [...new Set([change.oldPath ?? change.path, change.path])];
		return [change.path, patchIdOf(await git.run([...DIFF, ...range, '--', ...paths]))] as const;
	})));
}

/**
 * What each file looked like in a comparison when it was marked viewed, by path: a file is viewed
 * for as long as this stays the same. One `git diff` for them all (and one `hash-object` for the
 * untracked ones among `changes`), remembered when both sides are commits. A path that isn't
 * here has no fingerprint, and is not viewed.
 */
export async function fingerprints(git: Git, cmp: Comparison, changes: readonly FileChange[]): Promise<Map<string, string>> {
	const key = await pinned(git, cmp.base, cmp.head);
	const make = () => trackedFingerprints(git, cmp.base, cmp.head);
	const untracked = changes.filter((c) => c.status === '?').map((c) => c.path);
	const [prints, hashes] = await Promise.all([
		(key ? remember(tracked, key, 32, make) : make()).catch(() => new Map<string, string>()),
		untracked.length ? git.run(['hash-object', '--', ...untracked]).then((out) => out.trim().split('\n'), () => []) : [],
	]);
	if (hashes.length !== untracked.length) {
		return prints;
	}
	return new Map([...prints, ...untracked.map((path, i) => [path, hashes[i].trim()] as const)]);
}

/** A file's fingerprint. A commit's files never change. */
export async function fingerprint(git: Git, cmp: Comparison, change: FileChange, inCommit: boolean): Promise<string> {
	return inCommit ? 'commit' : (await fingerprints(git, cmp, [change])).get(change.path) ?? '';
}

/** What a commit changed since it was reviewed as another commit: see `sinceReviewed`. */
export interface SinceReviewed {
	/**
	 * the commit as it was reviewed, carried onto the commit's parent: the commit itself when the
	 * parent is the same, else the tree a rebase of it there ends at
	 */
	base: string;
	/** the files it conflicted in when carried: they have conflict markers on the base's side */
	conflicts: string[];
	/** the files that differ between the base and the commit: what changed since it was reviewed */
	files: FileChange[];
}

/**
 * What `commit` changes that `was` (the commit as it was reviewed) didn't, as files: `was` is
 * carried onto `commit`'s parent first, so a rebase in between (another parent, lines moved by the
 * commits below) isn't in it. Undefined when `was` is no longer in the repository, or git can't
 * carry it (it takes git 2.40).
 */
export async function sinceReviewed(git: Git, was: string, commit: Pick<Commit, 'sha' | 'parents'>): Promise<SinceReviewed | undefined> {
	const parents = await tryRun(git, ['log', '-1', '--format=%P', was, '--']);
	if (parents === undefined) {
		return undefined;
	}
	const before = parents.trim().split(/\s+/).filter(Boolean)[0];
	const after = commit.parents[0];
	let base = was;
	let conflicts: string[] = [];
	if (before !== after) {
		const replay = before && after ? await replayedTree(git, before, after, was) : undefined;
		if (!replay) {
			return undefined;
		}
		base = replay.tree;
		conflicts = replay.conflicts;
	}
	return { base, conflicts, files: await changedFiles(git, base, commit.sha) };
}

/**
 * A commit's message and patch without what a rebase alone changes (blob ids, line numbers): two
 * of them diff to what was changed in the commit itself. Undefined when the commit is gone.
 */
export async function patchText(git: Git, rev: string): Promise<string | undefined> {
	try {
		const out = await git.run(['-c', 'core.quotePath=false', 'show', '--format=%B', '--patch', '--no-color', '--no-ext-diff', '--no-textconv', rev]);
		return out.split('\n').filter((l) => !l.startsWith('index ')).map((l) => l.replace(/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/, '@@')).join('\n');
	} catch {
		return undefined;
	}
}

/** `git blame --porcelain`: line (1-based, in the file blamed) → commit; boundary commits left out or kept. */
async function blame(git: Git, args: string[], keepBoundary: boolean): Promise<Map<number, string>> {
	const lines = new Map<number, string>();
	let out: string;
	try {
		out = await git.run(['blame', '--porcelain', ...args]);
	} catch {
		return lines;
	}
	const boundary = new Set<string>();
	let sha = '';
	let line = 0;
	for (const row of out.split('\n')) {
		const header = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(row);
		if (header) {
			sha = header[1];
			line = Number(header[2]);
		} else if (row === 'boundary') {
			boundary.add(sha);
		} else if (row.startsWith('\t') && !/^0+$/.test(sha)) {
			lines.set(line, sha);
		}
	}
	for (const [n, s] of lines) {
		if (boundary.has(s) && !keepBoundary) {
			lines.delete(n);
		}
	}
	return lines;
}

// a blame between two commits never changes: stepping back to a file doesn't blame it again
const blames = new Map<string, Promise<Map<number, string>>>();

/** The lines of `path` at `head` (1-based) that the commits of `base..head` wrote, by commit. */
export async function blameLines(git: Git, base: string, head: string, path: string): Promise<Map<number, string>> {
	const key = await pinned(git, base, head);
	const make = () => blame(git, [head === WORKING_TREE ? `${base}..` : `${base}..${head}`, '--', path], false);
	return key ? remember(blames, `${key}\0wrote\0${path}`, 64, make) : make();
}

/**
 * The lines of `path` at `base` (1-based) that a commit of `base..head` deleted, by that commit.
 * A reverse blame says in which commit each line was last there: the one that deleted it is the
 * next of `chain` (the commits from the base on, oldest first; the history is taken to be a line).
 * What only the working tree deleted is not counted.
 */
export async function deletedLines(git: Git, base: string, head: string, path: string, chain: readonly string[]): Promise<Map<number, string>> {
	const baseSha = await resolve(git, base);
	const tip = head === WORKING_TREE ? await resolve(git, 'HEAD') : head;
	const deleted = new Map<number, string>();
	if (!baseSha || !tip || baseSha === tip) {
		return deleted;
	}
	// the commits after the base: all of them when the base is where the branch forks
	const order = [baseSha, ...chain.slice(chain.indexOf(baseSha) + 1)];
	const reversed = await remember(blames, `${git.cwd}\0${baseSha}\0${tip}\0last\0${path}`, 64, () => blame(git, ['--reverse', `${baseSha}..${tip}`, '--', path], true));
	for (const [line, last] of reversed) {
		const at = order.indexOf(last);
		if (at !== -1 && at + 1 < order.length && last !== tip) {
			deleted.set(line, order[at + 1]);
		}
	}
	return deleted;
}
