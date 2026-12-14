// What the views ask git: branches, merge bases, changed files, commits. No vscode import.
import { type Git, tryRun } from './exec';

/** As a comparison's head: the files on disk instead of a commit. */
export const WORKING_TREE = ':working-tree:';
/** git's empty tree: what a root commit is compared with. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export type Status = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U' | '?';

export interface FileChange {
	status: Status;
	/** the path at the head, relative to the repository root (at the base, for a deleted file) */
	path: string;
	/** the path at the base, when renamed or copied */
	oldPath?: string;
	added?: number;
	deleted?: number;
	binary?: boolean;
	/** the base side is a replay that conflicted in this file, and has the conflict markers in it */
	conflict?: boolean;
}

export interface Commit {
	sha: string;
	short: string;
	author: string;
	/** ISO 8601 */
	date: string;
	subject: string;
	parents: string[];
}

/** Two points to diff: `base` is a commit or a tree (EMPTY_TREE, a replay), `head` a commit or WORKING_TREE. */
export interface Comparison {
	base: string;
	head: string;
	/** what the diff editor's title calls the two sides */
	baseLabel: string;
	headLabel: string;
}

export const short = (sha: string) => sha.slice(0, 7);

interface Ref {
	sha: string;
	/** the ref it points to, for a symbolic one (`refs/remotes/origin/HEAD`) */
	symref?: string;
	/** a branch's configured upstream, as a full ref name */
	upstream?: string;
}

/** Every ref of a repository, and the branch checked out where git runs. */
interface Refs {
	byName: Map<string, Ref>;
	/** the checked-out branch; undefined when detached (or nothing is committed yet) */
	head?: string;
}

// Starting git is what takes the time (most of all on Windows), and a refresh of the views asks
// about a dozen refs one after the other: with a git that remembers, all of them are listed
// once, and the questions below are answered from the list.
const snapshots = new WeakMap<Git, Promise<Refs | undefined>>();

function refsOf(git: Git): Promise<Refs | undefined> {
	if (!git.remembers) {
		return Promise.resolve(undefined);
	}
	let refs = snapshots.get(git);
	if (!refs) {
		refs = tryRun(git, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)%09%(upstream)%09%(HEAD)']).then((out) => {
			if (out === undefined) {
				return undefined;
			}
			const all: Refs = { byName: new Map() };
			for (const line of out.split('\n')) {
				const [name, sha, symref, upstream, head] = line.split('\t');
				if (name && sha) {
					all.byName.set(name, { sha, symref: symref || undefined, upstream: upstream || undefined });
					if (head === '*' && name.startsWith('refs/heads/')) {
						all.head = name.slice('refs/heads/'.length);
					}
				}
			}
			return all;
		});
		snapshots.set(git, refs);
	}
	return refs;
}

/**
 * What the list of refs says `rev` is: a commit, `false` for a name no ref has, or undefined
 * when it takes git to say (a commit id, an expression like `a~2`, a tag, HEAD when detached).
 * A short name is looked for where git looks, in git's order.
 */
function known(refs: Refs, rev: string): string | false | undefined {
	if (rev === 'HEAD') {
		return refs.head ? refs.byName.get(`refs/heads/${refs.head}`)?.sha : undefined;
	}
	// not a plain name, or one that could be a commit id or a file of the git directory (FETCH_HEAD)
	if (!/^[\w./-]+$/.test(rev) || /^[0-9a-f]{4,}$/.test(rev) || !/[a-z]/.test(rev) || rev.includes('..')) {
		return undefined;
	}
	const names = rev.startsWith('refs/') ? [rev] : [`refs/${rev}`, `refs/tags/${rev}`, `refs/heads/${rev}`, `refs/remotes/${rev}`, `refs/remotes/${rev}/HEAD`];
	for (const name of names) {
		const ref = refs.byName.get(name);
		if (ref) {
			// a tag may be of something that is no commit, and anything else may be under refs/
			return name.startsWith('refs/heads/') || name.startsWith('refs/remotes/') ? ref.sha : undefined;
		}
	}
	return false;
}

/** The commit a revision names, or undefined. */
export async function resolve(git: Git, rev: string): Promise<string | undefined> {
	const refs = await refsOf(git);
	const listed = refs && known(refs, rev);
	if (listed !== undefined) {
		return listed || undefined;
	}
	return (await tryRun(git, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]))?.trim() || undefined;
}

/** The checked-out branch; undefined on a detached HEAD. */
export async function currentBranch(git: Git): Promise<string | undefined> {
	// the list has no branch for a detached HEAD, nor for a branch nothing is committed on yet
	return (await refsOf(git))?.head ?? ((await tryRun(git, ['symbolic-ref', '--short', '--quiet', 'HEAD']))?.trim() || undefined);
}

const shortRef = (name: string) => name.replace(/^refs\/(heads|remotes)\//, '');

/**
 * The branch to compare with: `configured` if it names a commit, else the remote's default
 * branch, else the first of origin/master, origin/main, master, main that exists.
 */
export async function baseBranch(git: Git, configured?: string): Promise<string | undefined> {
	const candidates: string[] = [];
	if (configured?.trim()) {
		candidates.push(configured.trim());
	}
	const refs = await refsOf(git);
	const symref = refs?.byName.get('refs/remotes/origin/HEAD')?.symref;
	const originHead = refs ? symref && shortRef(symref) : (await tryRun(git, ['symbolic-ref', '--short', '--quiet', 'refs/remotes/origin/HEAD']))?.trim();
	if (originHead) {
		candidates.push(originHead);
	}
	candidates.push('origin/master', 'origin/main', 'master', 'main');
	for (const c of candidates) {
		if (await resolve(git, c)) {
			return c;
		}
	}
	return undefined;
}

export async function mergeBase(git: Git, a: string, b: string): Promise<string | undefined> {
	return (await tryRun(git, ['merge-base', a, b]))?.trim() || undefined;
}

/**
 * The branch `branch` pushes to and pulls from: its configured upstream, else the branch of the
 * same name on origin.
 */
export async function upstreamOf(git: Git, branch: string): Promise<string | undefined> {
	const refs = await refsOf(git);
	const tracked = refs?.byName.get(`refs/heads/${branch}`)?.upstream;
	const configured = refs ? tracked && shortRef(tracked) : (await tryRun(git, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${branch}@{upstream}`]))?.trim();
	if (configured && await resolve(git, configured)) {
		return configured;
	}
	const sameName = `origin/${branch}`;
	return await resolve(git, `refs/remotes/${sameName}`) ? sameName : undefined;
}

/** Commits only `local` has (ahead) and only `remote` has (behind). */
export async function aheadBehind(git: Git, remote: string, local: string): Promise<{ ahead: number; behind: number }> {
	const out = await tryRun(git, ['rev-list', '--left-right', '--count', `${remote}...${local}`]);
	const [behind, ahead] = (out ?? '0\t0').trim().split(/\s+/).map(Number);
	return { ahead: ahead || 0, behind: behind || 0 };
}

export interface Replay {
	/** the tree the replay ends at */
	tree: string;
	/** the files it conflicted in: they have conflict markers in the tree */
	conflicts: string[];
}

/**
 * What `tip` changed since `oldBase`, carried onto `newBase`: the tree a rebase of it would end
 * at, were it done in one step. Nothing is checked out and no ref moves; the tree is only written
 * to the object database. Undefined when git can't (it takes git 2.40).
 */
export async function replayedTree(git: Git, oldBase: string, newBase: string, tip: string): Promise<Replay | undefined> {
	try {
		const out = await git.run(['merge-tree', '--write-tree', '-z', '--name-only', '--no-messages', `--merge-base=${oldBase}`, newBase, tip], [1]);
		const [tree, ...conflicts] = out.split('\0').filter(Boolean);
		return /^[0-9a-f]{40,64}$/.test(tree ?? '') ? { tree, conflicts: [...new Set(conflicts)] } : undefined;
	} catch {
		return undefined;
	}
}

const DIFF = ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules', '--find-renames', '-z'];

/** `git diff --name-status -z`: `M\0path\0`, and `R100\0old\0new\0` for renames and copies. */
export function parseNameStatus(out: string): FileChange[] {
	const tokens = out.split('\0');
	const changes: FileChange[] = [];
	for (let i = 0; i < tokens.length - 1;) {
		const status = tokens[i++][0] as Status;
		if (status === 'R' || status === 'C') {
			const oldPath = tokens[i++];
			changes.push({ status, oldPath, path: tokens[i++] });
		} else {
			changes.push({ status, path: tokens[i++] });
		}
	}
	return changes;
}

/** `git diff --numstat -z`: `3\t1\tpath\0`, `3\t1\t\0old\0new\0` for renames, `-\t-\t` for binaries. */
export function parseNumstat(out: string): Map<string, { added?: number; deleted?: number; binary: boolean }> {
	const stats = new Map<string, { added?: number; deleted?: number; binary: boolean }>();
	const tokens = out.split('\0');
	for (let i = 0; i < tokens.length - 1;) {
		const [added, deleted, ...rest] = tokens[i++].split('\t');
		let path = rest.join('\t');
		if (path === '') {
			i++; // the old path
			path = tokens[i++];
		}
		const binary = added === '-';
		stats.set(path, binary ? { binary } : { added: Number(added), deleted: Number(deleted), binary });
	}
	return stats;
}

/** The files that differ between two revisions, in git's order: the order of the patch's sections. */
export async function changedNames(git: Git, base: string, head: string): Promise<FileChange[]> {
	return parseNameStatus(await git.run([...DIFF, '--name-status', ...(head === WORKING_TREE ? [base] : [base, head]), '--']));
}

/** The files that differ between the two sides of a comparison, by path. */
export async function changedFiles(git: Git, base: string, head: string): Promise<FileChange[]> {
	const range = head === WORKING_TREE ? [base] : [base, head];
	// one command for the names and the line counts: the raw entries (`:100644 100644 1a2b 3c4d M`,
	// then the path, or the two of a rename) come first, then the numstat
	const [both, untracked] = await Promise.all([
		git.run([...DIFF, '--raw', '--numstat', ...range, '--']),
		head === WORKING_TREE ? git.run(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z']) : '',
	]);
	const tokens = both.split('\0');
	const changes: FileChange[] = [];
	let at = 0;
	while (tokens[at]?.startsWith(':')) {
		const status = tokens[at].slice(tokens[at].lastIndexOf(' ') + 1)[0] as Status;
		changes.push(status === 'R' || status === 'C' ? { status, oldPath: tokens[at + 1], path: tokens[at + 2] } : { status, path: tokens[at + 1] });
		at += status === 'R' || status === 'C' ? 3 : 2;
	}
	const stats = parseNumstat(tokens.slice(at).join('\0'));
	for (const change of changes) {
		Object.assign(change, stats.get(change.path));
	}
	for (const path of untracked.split('\0').filter(Boolean)) {
		changes.push({ status: '?', path });
	}
	return changes.sort((x, y) => comparePaths(x.path, y.path));
}

/** Folders before files at every level, like the Explorer. */
export function comparePaths(a: string, b: string): number {
	const x = a.split('/');
	const y = b.split('/');
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		if (x[i] !== y[i]) {
			const xDir = i < x.length - 1;
			const yDir = i < y.length - 1;
			return xDir !== yDir ? (xDir ? -1 : 1) : x[i].localeCompare(y[i]);
		}
	}
	return x.length - y.length;
}

const FIELD = '\x1f';
const RECORD = '\x1e';

/** The commits in `base..head`, oldest first. */
export async function commitsBetween(git: Git, base: string, head: string): Promise<Commit[]> {
	const out = await git.run(['log', '--reverse', '--topo-order', `--format=%H${FIELD}%h${FIELD}%an${FIELD}%aI${FIELD}%s${FIELD}%P${RECORD}`, `${base}..${head}`, '--']);
	return out.split(RECORD).map((r) => r.trim()).filter(Boolean).map((r) => {
		const [sha, shortSha, author, date, subject, parents] = r.split(FIELD);
		return { sha, short: shortSha, author, date, subject, parents: parents ? parents.split(' ') : [] };
	});
}

export interface LoggedCommit extends Commit {
	/** not one of the commits asked for: where they fork from what was excluded */
	boundary: boolean;
}

/**
 * The commits `tips` reach and `exclude` doesn't, children before parents, followed by the
 * commits of `exclude` they fork from. At most `limit` of them.
 */
export async function graphLog(git: Git, tips: readonly string[], exclude: string, limit = 500): Promise<LoggedCommit[]> {
	const format = ['%m', '%H', '%h', '%an', '%aI', '%s', '%P'].join(FIELD) + RECORD;
	const out = await git.run(['log', '--topo-order', '--boundary', `--max-count=${limit}`, `--format=${format}`, ...tips, '--not', exclude, '--']);
	return out.split(RECORD).map((r) => r.trim()).filter(Boolean).map((r) => {
		const [mark, sha, shortSha, author, date, subject, parents] = r.split(FIELD);
		return { sha, short: shortSha, author, date, subject, parents: parents ? parents.split(' ') : [], boundary: mark === '-' };
	});
}

/** What one commit changed: itself against its first parent (the empty tree for a root commit). */
export function commitComparison(c: Commit): Comparison {
	const parent = c.parents[0];
	return { base: parent ?? EMPTY_TREE, head: c.sha, baseLabel: parent ? short(parent) : 'empty', headLabel: c.short };
}

/** A file's text at a commit; empty when it doesn't exist there. `path` is relative to the root. */
export async function fileAt(git: Git, rev: string, path: string): Promise<string> {
	return await tryRun(git, ['show', `${rev}:${path.replace(/\\/g, '/')}`]) ?? '';
}

/**
 * Is the file on disk at `path` (relative to the root) the one `rev` has there. They are compared
 * as git stores them, so a checkout that converts line endings is still the same file. False for
 * a path that is not a file on both sides.
 */
export async function sameOnDisk(git: Git, rev: string, path: string): Promise<boolean> {
	path = path.replace(/\\/g, '/');
	const [stored, onDisk] = await Promise.all([
		tryRun(git, ['rev-parse', '--verify', '--quiet', `${rev}:${path}`]),
		tryRun(git, ['hash-object', '--', path]),
	]);
	return !!stored?.trim() && stored.trim() === onDisk?.trim();
}

/** An entry of a tree: a file (`blob`), a folder (`tree`) or a submodule (`commit`). */
export interface TreeEntry {
	/** relative to the root */
	path: string;
	type: 'blob' | 'tree' | 'commit';
	/** in bytes; 0 for a folder or a submodule */
	size: number;
}

/** `git ls-tree -l -z` output. */
export function parseLsTree(out: string): TreeEntry[] {
	return out.split('\0').filter(Boolean).map((line) => {
		const tab = line.indexOf('\t');
		const [, type, , size] = line.slice(0, tab).split(/\s+/);
		return { path: line.slice(tab + 1), type: type as TreeEntry['type'], size: Number(size) || 0 };
	});
}

const lsTree = async (git: Git, rev: string, ...paths: string[]) =>
	parseLsTree(await tryRun(git, ['--literal-pathspecs', 'ls-tree', '-l', '-z', rev, '--', ...paths]) ?? '');

/** What `path` (relative to the root, '' for the root) is at `rev`; undefined when it isn't there. */
export async function entryAt(git: Git, rev: string, path: string): Promise<TreeEntry | undefined> {
	path = path.replace(/\\/g, '/');
	return path === '' ? { path, type: 'tree', size: 0 } : (await lsTree(git, rev, path))[0];
}

/** The files and folders directly in the folder `path` at `rev`. */
export async function entriesIn(git: Git, rev: string, path: string): Promise<TreeEntry[]> {
	path = path.replace(/\\/g, '/');
	return path === '' ? lsTree(git, rev) : lsTree(git, rev, path + '/');
}

/** The working tree differs from HEAD, or has untracked files. */
export async function isDirty(git: Git): Promise<boolean> {
	return ((await tryRun(git, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules'])) ?? '').trim() !== '';
}

export interface Branch {
	name: string;
	sha: string;
}

/** Local branches, filtered by `for-each-ref` options such as `--merged <rev>`. */
export async function localBranches(git: Git, ...filters: string[]): Promise<Branch[]> {
	const refs = filters.length === 0 ? await refsOf(git) : undefined;
	if (refs) {
		return [...refs.byName].filter(([name]) => name.startsWith('refs/heads/')).map(([name, ref]) => ({ name: name.slice('refs/heads/'.length), sha: ref.sha }));
	}
	const out = await tryRun(git, ['for-each-ref', '--format=%(refname:short)%09%(objectname)', ...filters, 'refs/heads']) ?? '';
	return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
		const [name, sha] = l.split('\t');
		return { name, sha };
	});
}

/**
 * Checks out `branch`. A branch that is only on the remote gets a local one tracking it. Rejects
 * with git's message when it can't (uncommitted changes in the way, say).
 */
export async function checkoutBranch(git: Git, branch: string): Promise<void> {
	// switch, not checkout: it never takes the name for a path
	await git.run(['switch', '--quiet', branch]);
}

/** The local branch `name`, else the same branch on origin; undefined when neither exists. */
export async function branchRef(git: Git, name: string): Promise<string | undefined> {
	for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`, name]) {
		if (await resolve(git, ref)) {
			return ref.replace(/^refs\/(heads|remotes)\//, '');
		}
	}
	return undefined;
}

/**
 * Which local branch each branch around `current` is stacked on, from history alone: a branch's
 * parent is the nearest other branch whose tip it contains. Only branches not yet merged into
 * `trunkRef` count, and only those below `current` or above it. Branches at the same commit as
 * another are left out (there is nothing between them to show).
 */
export async function localStackParents(git: Git, current: string, trunkRef: string, trunkName: string, limit = 20000): Promise<Map<string, string>> {
	const parents = new Map<string, string>();
	const head = await resolve(git, `refs/heads/${current}`);
	if (!head) {
		return parents;
	}
	// Every commit a local branch has and the trunk doesn't, with its parents, in one command:
	// which branch contains which is then worked out here. Unless there are a great many of them
	// (old branches that never merged), or the current branch is itself in the trunk: then git
	// is asked branch by branch, as below.
	const listed = (await tryRun(git, ['rev-list', '--parents', `--max-count=${limit}`, '--branches', '--not', trunkRef]))?.split('\n').filter(Boolean);
	if (!listed || listed.length >= limit || !listed.some((line) => line.startsWith(head))) {
		return stackParentsAsked(git, current, head, trunkRef, trunkName);
	}
	const graph = new Map(listed.map((line) => {
		const [sha, ...of] = line.split(' ');
		return [sha, of] as const;
	}));
	// a commit and all it has that the trunk doesn't
	const reached = new Map<string, Set<string>>();
	const reach = (tip: string) => {
		let set = reached.get(tip);
		if (!set) {
			set = new Set();
			for (const todo = [tip]; todo.length;) {
				const sha = todo.pop()!;
				if (graph.has(sha) && !set.has(sha)) {
					set.add(sha);
					todo.push(...graph.get(sha)!);
				}
			}
			reached.set(tip, set);
		}
		return set;
	};
	const unmerged = (await localBranches(git)).filter((b) => graph.has(b.sha));
	const mergedInto = (tip: string) => unmerged.filter((b) => reach(tip).has(b.sha));
	// the nearest of `candidates` below `b`: the one with the most commits of its own
	const nearest = (b: Branch, candidates: Branch[]) => {
		let best: Branch | undefined;
		for (const c of candidates) {
			if (c.name !== b.name && c.sha !== b.sha && (!best || reach(c.sha).size > reach(best.sha).size)) {
				best = c;
			}
		}
		return best;
	};

	const me: Branch = { name: current, sha: head };
	const below = mergedInto(head).filter((b) => b.sha !== head);
	// the chain down from the current branch
	for (let b: Branch | undefined = me; b;) {
		const within: Branch[] = b === me ? below : mergedInto(b.sha).filter((x) => below.some((y) => y.name === x.name));
		const parent: Branch | undefined = nearest(b, within);
		parents.set(b.name, parent?.name ?? trunkName);
		b = parent;
	}
	// everything stacked on top of it
	const above = unmerged.filter((b) => b.sha !== head && reach(b.sha).has(head));
	const seenSha = new Set<string>();
	for (const b of above) {
		if (seenSha.has(b.sha)) {
			continue; // a second name for the same commit
		}
		seenSha.add(b.sha);
		const within = mergedInto(b.sha).filter((x) => x.name === current || above.some((y) => y.name === x.name));
		const parent = nearest(b, within.map((x) => (x.name === current ? me : x)));
		parents.set(b.name, parent?.name ?? current);
	}
	return parents;
}

// The same, asking git which branches each one contains.
async function stackParentsAsked(git: Git, current: string, head: string, trunkRef: string, trunkName: string): Promise<Map<string, string>> {
	const parents = new Map<string, string>();
	const unmerged = ['--no-merged', trunkRef];
	const depth = new Map<string, number>();
	const depthOf = async (b: Branch) => {
		if (!depth.has(b.name)) {
			depth.set(b.name, Number((await tryRun(git, ['rev-list', '--count', `${trunkRef}..${b.sha}`]))?.trim() ?? 0));
		}
		return depth.get(b.name)!;
	};
	// the nearest of `candidates` below `b`: the one with the most commits of its own
	const nearest = async (b: Branch, candidates: Branch[]) => {
		let best: Branch | undefined;
		for (const c of candidates) {
			if (c.name !== b.name && c.sha !== b.sha && (!best || await depthOf(c) > await depthOf(best))) {
				best = c;
			}
		}
		return best;
	};

	const me: Branch = { name: current, sha: head };
	const below = (await localBranches(git, '--merged', head, ...unmerged)).filter((b) => b.sha !== head);
	// the chain down from the current branch
	for (let b: Branch | undefined = me; b;) {
		const within: Branch[] = b === me ? below : (await localBranches(git, '--merged', b.sha, ...unmerged)).filter((x) => below.some((y) => y.name === x.name));
		const parent: Branch | undefined = await nearest(b, within);
		parents.set(b.name, parent?.name ?? trunkName);
		b = parent;
	}
	// everything stacked on top of it
	const above = (await localBranches(git, '--contains', head, ...unmerged)).filter((b) => b.sha !== head);
	const seenSha = new Set<string>();
	for (const b of above) {
		if (seenSha.has(b.sha)) {
			continue; // a second name for the same commit
		}
		seenSha.add(b.sha);
		const within = (await localBranches(git, '--merged', b.sha, ...unmerged)).filter((x) => x.name === current || above.some((y) => y.name === x.name));
		const parent = await nearest(b, within.map((x) => (x.name === current ? me : x)));
		parents.set(b.name, parent?.name ?? current);
	}
	return parents;
}
