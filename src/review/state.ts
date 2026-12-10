// A branch's commits as the review sees them: which are reviewed, where the review base is, what
// can be folded into it. No vscode import.
import { createHash } from 'node:crypto';
import type { Git } from '../git/exec';
import { type Commit, type Comparison, type FileChange, WORKING_TREE, commitsBetween, resolve } from '../git/model';
import type { ReviewData } from './store';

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

const SHOW = ['-c', 'core.quotePath=false', 'show', '--format=', '--patch', '--no-color', '--no-ext-diff', '--no-textconv'];
// a commit never changes, so neither does its patch id
const patchIds = new Map<string, Promise<string>>();

/** A commit's patch id. A merge, or a commit that changes nothing, is only ever itself. */
export function patchId(git: Git, commit: Pick<Commit, 'sha' | 'parents'>): Promise<string> {
	const key = `${git.cwd}\0${commit.sha}`;
	let id = patchIds.get(key);
	if (!id) {
		id = commit.parents.length > 1
			? Promise.resolve(commit.sha)
			: git.run([...SHOW, commit.sha]).then((diff) => (/^[+-]/m.test(diff) ? patchIdOf(diff) : commit.sha), () => commit.sha);
		patchIds.set(key, id);
	}
	return id;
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
	/** the base and everything below it */
	folded: Set<string>;
	/** the reviewed commits right above the base: `to` is the topmost */
	fold?: { to: Commit; count: number };
}

/** The review of `fork..head`, with the base found again by patch id after a rebase. */
export async function reviewState(git: Git, data: ReviewData, fork: string, head: string): Promise<ReviewState> {
	const commits = await commitsBetween(git, fork, head);
	const ids = await Promise.all(commits.map((c) => patchId(git, c)));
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
	if (data.base) {
		at = commits.findIndex((c) => c.sha === data.base!.sha);
		if (at === -1) {
			at = ids.lastIndexOf(data.base.patchId);
		}
	}
	const base = at === -1 ? undefined : commits[at];
	const folded = new Set(base ? [base.sha, ...(await commitsBetween(git, fork, base.sha)).map((c) => c.sha)] : []);
	let top = at;
	while (top + 1 < commits.length && reviewed.has(commits[top + 1].sha)) {
		top++;
	}
	return {
		commits, patchIds: patchIdsBySha, reviewed, amended, amendedFrom, base, folded,
		fold: top > at ? { to: commits[top], count: top - at } : undefined,
	};
}

const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv'];

/**
 * What a file looked like in a comparison when it was marked viewed: it is viewed for as long as
 * this stays the same. A commit's files never change.
 */
export async function fingerprint(git: Git, cmp: Comparison, change: FileChange, inCommit: boolean): Promise<string> {
	if (inCommit) {
		return 'commit';
	}
	try {
		if (change.status === '?') {
			return (await git.run(['hash-object', '--', change.path])).trim();
		}
		const range = cmp.head === WORKING_TREE ? [cmp.base] : [cmp.base, cmp.head];
		const paths = [...new Set([change.oldPath ?? change.path, change.path])];
		return patchIdOf(await git.run([...DIFF, ...range, '--', ...paths]));
	} catch {
		return '';
	}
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

/** The lines of `path` at `head` (1-based) that the commits of `base..head` wrote, by commit. */
export function blameLines(git: Git, base: string, head: string, path: string): Promise<Map<number, string>> {
	return blame(git, [head === WORKING_TREE ? `${base}..` : `${base}..${head}`, '--', path], false);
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
	for (const [line, last] of await blame(git, ['--reverse', `${baseSha}..${tip}`, '--', path], true)) {
		const at = order.indexOf(last);
		if (at !== -1 && at + 1 < order.length && last !== tip) {
			deleted.set(line, order[at + 1]);
		}
	}
	return deleted;
}
