// Saving an edit made to a file as it is at a commit: into a commit, into a fixup commit right
// above it or on top of what is checked out, or into the file on disk. No vscode import.
//
// The commits are written with plumbing, in the object database alone: the commit (or its
// fixup), then each later commit replayed onto it. Only when all of them are there does the
// branch move and the working tree follow, so an edit a later commit conflicts with changes
// nothing.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { blameLines } from '../review/state';
import { type Git, tryRun } from './exec';
import { fileAt, replayedTree, resolve, short } from './model';

/** Something the user is told as it is: why an edit can't be saved. */
export class EditError extends Error { }

/** A file as it is at the commit `rev`, with `text` typed in its place. */
export interface Edit {
	rev: string;
	/** relative to the repository root */
	file: string;
	text: string;
}

/**
 * Where an edit is committed: into the commit (`amend`), into a `fixup!` commit right above it
 * (`fixup`), or into a `fixup!` commit on top of what is checked out (`fixupTip`), which
 * rewrites nothing.
 */
export type How = 'amend' | 'fixup' | 'fixupTip';

export interface CommitTarget {
	sha: string;
	short: string;
	subject: string;
	/** the commits between it and HEAD, which a change to it rewrites */
	later: number;
	/** what a remote has already: rewriting those takes a force push */
	pushed: { self: boolean; later: number };
}

const count = async (git: Git, ...args: string[]) => Number((await tryRun(git, ['rev-list', '--count', ...args]))?.trim() ?? 0);

export const UNDER_WAY = 'A merge, rebase, cherry-pick or revert is under way.';

/**
 * Whether one of those is under way in the worktree whose own directory (`git rev-parse
 * --absolute-git-dir`) is `gitDir`: by what git leaves there meanwhile.
 */
export async function underWay(gitDir: string | undefined): Promise<boolean> {
	const dir = gitDir?.trim();
	if (!dir) {
		return false;
	}
	const left = await Promise.all(['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
		.map((name) => fs.stat(path.join(dir, name)).then(() => true, () => false)));
	return left.some(Boolean);
}

/**
 * The commit `rev` as one an edit can be committed to, or why it can't be: it has to be in the
 * history of what is checked out, with no merges after it, and nothing else under way.
 */
export async function commitTarget(git: Git, rev: string): Promise<CommitTarget | string> {
	// asked together: starting git is what takes the time
	const [sha, head, gitDir] = await Promise.all([resolve(git, rev), resolve(git, 'HEAD'), tryRun(git, ['rev-parse', '--absolute-git-dir'])]);
	if (!sha || !head) {
		return 'It is not a commit.';
	}
	const [base, merges, subject, later, selfLocal, laterLocal, busy] = await Promise.all([
		tryRun(git, ['merge-base', sha, head]),
		count(git, '--merges', `${sha}..${head}`),
		tryRun(git, ['log', '-1', '--format=%s', sha]),
		count(git, `${sha}..${head}`),
		// the history is a line: what no remote has is the newest of it
		count(git, '--max-count=1', sha, '--not', '--remotes'),
		count(git, `${sha}..${head}`, '--not', '--remotes'),
		underWay(gitDir),
	]);
	if (base?.trim() !== sha) {
		return `${short(sha)} is not in the history of what is checked out.`;
	}
	if (merges > 0) {
		return `There are merge commits after ${short(sha)}.`;
	}
	if (busy) {
		return UNDER_WAY;
	}
	return { sha, short: short(sha), subject: subject?.trim() ?? '', later, pushed: { self: selfLocal === 0, later: later - laterLocal } };
}

/**
 * The commits of `base..rev` that wrote the lines an edit changed: those it replaced or
 * deleted, and the two it put lines between. Empty when `base` is no commit, or the lines are
 * older than it.
 */
export async function writersOf(git: Git, base: string, edit: Edit): Promise<string[]> {
	const file = edit.file.replace(/\\/g, '/');
	const [from, was] = await Promise.all([resolve(git, base), tryRun(git, ['rev-parse', '--verify', '--quiet', `${edit.rev}:${file}`])]);
	if (!from || !was) {
		return [];
	}
	const now = (await git.run(['hash-object', '-w', '--no-filters', '--stdin'], undefined, { input: edit.text })).trim();
	const diff = await tryRun(git, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', was.trim(), now]) ?? '';
	const wrote = await blameLines(git, from, edit.rev, file);
	const writers = new Set<string>();
	for (const [, start, length] of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
		const first = Number(start);
		const n = length === undefined ? 1 : Number(length);
		// nothing deleted: the lines went in after `first`
		for (let line = first; line < first + Math.max(n, 1) + (n === 0 ? 1 : 0); line++) {
			const sha = wrote.get(line);
			if (sha) {
				writers.add(sha);
			}
		}
	}
	return [...writers];
}

interface RawCommit {
	parents: string[];
	author?: { name: string; email: string; date: string };
	/** as written, with its last newline */
	message: string;
}

async function readCommit(git: Git, sha: string): Promise<RawCommit> {
	const raw = await git.run(['cat-file', 'commit', sha]);
	const end = raw.indexOf('\n\n');
	const headers = (end === -1 ? raw : raw.slice(0, end)).split('\n');
	const author = /^author (.*) <(.*)> (\d+ [+-]\d{4})$/.exec(headers.find((h) => h.startsWith('author ')) ?? '');
	return {
		parents: headers.filter((h) => h.startsWith('parent ')).map((h) => h.slice('parent '.length)),
		author: author ? { name: author[1], email: author[2], date: `@${author[3]}` } : undefined,
		message: end === -1 ? '' : raw.slice(end + 2),
	};
}

/** `theirs` and `ours` merged over `base`, with conflict markers where they collide. */
async function mergeText(git: Git, ours: string, base: string, theirs: string, labels: [string, string, string]): Promise<{ text: string; conflicts: number }> {
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'betterdiff-merge-'));
	try {
		const names = ['ours', 'base', 'theirs'].map((n) => path.join(scratch, n));
		await Promise.all([ours, base, theirs].map((t, i) => fs.writeFile(names[i], t)));
		// it exits with the number of conflicts
		const text = await git.run(['merge-file', '-p', ...labels.flatMap((l) => ['-L', l]), ...names], Array.from({ length: 127 }, (_, i) => i + 1));
		const marker = new RegExp(`^<<<<<<< ${labels[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?$`, 'gm');
		return { text, conflicts: (text.match(marker) ?? []).length };
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

export interface Rewrite {
	/** the commit that has the edit: the amended one, or the fixup */
	commit: string;
	/** the commit that `commit` is in place of, when it was amended */
	amended?: string;
	/** what is checked out now */
	head: string;
	/** how many later commits were replayed */
	replayed: number;
	/** other branches that pointed into the rewritten commits and were moved along (`rebase.updateRefs`) */
	branches: string[];
}

/**
 * Commits an edit to `target` (the commit the edit was made at, unless another is named: the
 * one that wrote the lines, say) as `how` says. The edit is carried to the commit that gets it
 * as a change to what it was made at; the commits after a rewritten one are replayed on top;
 * and the branch, the index and the working tree move to the result, uncommitted changes
 * staying. Undefined when there is nothing to change. Throws an EditError, having changed
 * nothing, when the edit conflicts with a commit on the way or with an uncommitted change.
 */
export async function rewriteCommit(git: Git, edit: Edit, how: How, target = edit.rev): Promise<Rewrite | undefined> {
	const file = edit.file.replace(/\\/g, '/');
	const on = await commitTarget(git, target);
	if (typeof on === 'string') {
		throw new EditError(on);
	}
	const [headOut, made, signing, updateRefs] = await Promise.all([
		git.run(['rev-parse', '--verify', 'HEAD^{commit}']), resolve(git, edit.rev),
		tryRun(git, ['config', '--get', '--type=bool', 'commit.gpgsign']), tryRun(git, ['config', '--get', '--type=bool', 'rebase.updateRefs']),
	]);
	const head = headOut.trim();
	// the commit whose tree gets the edit
	const at = how === 'fixupTip' ? head : on.sha;
	const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(await tryRun(git, ['--literal-pathspecs', 'ls-tree', '-z', at, '--', file]) ?? '');
	let text = edit.text;
	if (at !== made) {
		if (!entry) {
			throw new EditError(`${file} is not in ${short(at)}, which the edit would go to. Nothing was changed.`);
		}
		const carried = await mergeText(git, await fileAt(git, at, file), await fileAt(git, edit.rev, file), edit.text, [short(at), short(edit.rev), 'your edit']);
		if (carried.conflicts) {
			throw new EditError(`The edit can't be carried from ${short(edit.rev)} to ${short(at)}: ${file} differs between them where it was edited. Nothing was changed.`);
		}
		text = carried.text;
	}
	// as the editor has it: what the document was read from is the blob, unfiltered
	const blob = (await git.run(['hash-object', '-w', '--no-filters', '--stdin'], undefined, { input: text })).trim();
	if (blob === entry?.[2]) {
		return undefined;
	}

	// the commit's tree with the one file replaced, by way of an index of its own
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'betterdiff-index-'));
	let tree: string;
	try {
		const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
		await git.run(['read-tree', at], undefined, { env });
		await git.run(['update-index', '--add', '--cacheinfo', `${entry?.[1] ?? '100644'},${blob},${file}`], undefined, { env });
		tree = (await git.run(['write-tree'], undefined, { env })).trim();
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}

	const sign = signing?.trim() === 'true';
	const commitTree = async (ofTree: string, parents: string[], message: string, author?: RawCommit['author']) => (await git.run(
		['commit-tree', ofTree, ...parents.flatMap((p) => ['-p', p]), ...(sign ? ['-S'] : [])], undefined,
		{ input: message, env: author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date } : undefined },
	)).trim();

	let commit: string;
	if (how === 'amend') {
		const was = await readCommit(git, on.sha);
		commit = await commitTree(tree, was.parents, was.message, was.author);
	} else {
		// a fixup of a fixup is a fixup of the same commit
		const subject = /^(fixup|squash|amend)! /.test(on.subject) ? on.subject : `fixup! ${on.subject}`;
		commit = await commitTree(tree, [at], subject + '\n');
	}

	// each later commit again, on top
	const later = how === 'fixupTip' ? [] : (await git.run(['rev-list', '--reverse', '--topo-order', `${on.sha}..${head}`])).split('\n').filter(Boolean);
	const moved = new Map(how === 'fixupTip' ? [] : [[on.sha, commit]]);
	let tip = commit;
	for (const sha of later) {
		const was = await readCommit(git, sha);
		const replay = await replayedTree(git, was.parents[0], tip, sha);
		if (!replay) {
			throw new EditError('The commits after it could not be replayed (this takes git 2.40 or newer). Nothing was changed.');
		}
		if (replay.conflicts.length) {
			const subject = was.message.split('\n')[0];
			throw new EditError(`The edit conflicts with a later commit, ${short(sha)} ${subject}, in ${replay.conflicts.join(', ')}. Nothing was changed.`);
		}
		tip = await commitTree(replay.tree, [tip], was.message, was.author);
		moved.set(sha, tip);
	}

	const reason = `betterdiff: ${how} ${on.short}`;
	await checkOut(git, head, tip, reason);

	const branches: string[] = [];
	if (moved.size && updateRefs?.trim() === 'true') {
		const current = (await tryRun(git, ['symbolic-ref', '--quiet', 'HEAD']))?.trim();
		const refs = await tryRun(git, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(worktreepath)', 'refs/heads']) ?? '';
		for (const line of refs.split('\n').filter(Boolean)) {
			const [ref, was, worktree] = line.split('\t');
			const to = moved.get(was);
			// one checked out in another worktree stays: its files would no longer be its commit's
			if (to && ref !== current && !worktree && await tryRun(git, ['update-ref', '-m', reason, ref, to, was]) !== undefined) {
				branches.push(ref.replace(/^refs\/heads\//, ''));
			}
		}
	}
	return { commit, amended: how === 'amend' ? on.sha : undefined, head: tip, replayed: later.length, branches };
}

/**
 * Moves what is checked out from `head` to `tip`: the index, the working tree, then the
 * branch. A file that changes between the two and has uncommitted changes keeps them, merged
 * over what it becomes; when they conflict, or are staged, nothing is touched.
 */
async function checkOut(git: Git, head: string, tip: string, reason: string): Promise<void> {
	await tryRun(git, ['update-index', '-q', '--refresh']);
	const changing = (await git.run(['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '-z', head, tip, '--'])).split('\0').filter(Boolean);
	const status = changing.length ? await git.run(['-c', 'core.quotePath=false', '--literal-pathspecs', 'status', '--porcelain', '--no-renames', '-z', '--', ...changing]) : '';
	const merged = new Map<string, string>();
	for (const line of status.split('\0').filter(Boolean)) {
		const file = line.slice(3);
		if (line[0] !== ' ' || line[1] !== 'M') {
			throw new EditError(`${file} has staged or unmerged changes in the way: commit or unstage them first. Nothing was changed.`);
		}
		const kept = await mergeIntoWorkingTree(git, head, file, await fileAt(git, tip, file), 'the edit');
		if (kept.conflicts) {
			throw new EditError(`The uncommitted changes to ${file} conflict with the edit: commit or stash them first. Nothing was changed.`);
		}
		merged.set(file, kept.text);
	}
	const clean = changing.filter((f) => !merged.has(f));
	// The index alone when there are uncommitted changes to keep (-i: the files are not looked
	// at), and the other files from it; else index and files together, as a checkout would.
	const forward = async (from: string, to: string) => {
		if (merged.size === 0) {
			await git.run(['read-tree', '-m', '-u', from, to]);
			return;
		}
		await git.run(['read-tree', '-m', '-i', from, to]);
		if (clean.length) {
			await git.run(['--literal-pathspecs', 'checkout-index', '-f', '-u', '--', ...clean]);
		}
	};
	try {
		await forward(head, tip);
	} catch (e) {
		throw new EditError(`The working tree couldn't follow: commit or stash what is uncommitted first. Nothing was changed.\n${e instanceof Error ? e.message : String(e)}`);
	}
	try {
		await git.run(['update-ref', '-m', reason, 'HEAD', tip, head]);
	} catch (e) {
		await forward(tip, head).catch(() => { });
		throw e;
	}
	for (const [file, text] of merged) {
		await fs.writeFile(path.join(git.cwd, file), text);
	}
}

const isCrlf = (text: string) => text.includes('\r\n');
const withEol = (text: string, crlf: boolean) => text.replace(/\r?\n/g, crlf ? '\r\n' : '\n');

export interface WorkingTreeMerge {
	/** what the file on disk is to read: with conflict markers where `conflicts` is not 0 */
	text: string;
	conflicts: number;
	/** the file on disk as it is now */
	ours: string;
	/** the file at the commit: what the edit was made to */
	base: string;
}

/**
 * An edit made to `file` as it is at `rev`, carried to the file on disk: a three-way merge of
 * the two over the commit's file, so what changed on disk since that commit stays. Nothing is
 * written. The result has the line endings the file on disk has.
 */
export async function mergeIntoWorkingTree(git: Git, rev: string, file: string, text: string, label = 'your edit'): Promise<WorkingTreeMerge> {
	let ours: string;
	try {
		ours = await fs.readFile(path.join(git.cwd, file), 'utf8');
	} catch {
		throw new EditError(`${file} is not in the working tree.`);
	}
	if (ours.includes('�')) {
		throw new EditError(`${file} is not UTF-8 text in the working tree.`);
	}
	const base = await fileAt(git, rev, file);
	// git checks a file out with the line endings core.autocrlf asks for: compare with the commit's
	const crlf = isCrlf(ours);
	const baseCrlf = isCrlf(base) || (!base.includes('\n') && crlf);
	const mine = crlf === baseCrlf ? ours : withEol(ours, baseCrlf);
	const onDisk = (merged: string) => (crlf === baseCrlf ? merged : withEol(merged, crlf));
	if (mine === base) {
		return { text: onDisk(text), conflicts: 0, ours, base };
	}
	const merged = await mergeText(git, mine, base, text, ['working tree', short(rev), label]);
	return { text: onDisk(merged.text), conflicts: merged.conflicts, ours, base };
}
