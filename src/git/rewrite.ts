// Saving an edit made to a file as it is at a commit: into that commit, into a fixup commit right
// above it, or into the file on disk. No vscode import.
//
// The commits are written with plumbing, in the object database alone: the commit (or its
// fixup), then each later commit replayed onto it. Only when all of them are there does the
// branch move and the working tree follow, so an edit a later commit conflicts with changes
// nothing.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Git, tryRun } from './exec';
import { fileAt, replayedTree, resolve, short } from './model';

/** Something the user is told as it is: why an edit can't be saved. */
export class EditError extends Error { }

export interface CommitTarget {
	sha: string;
	short: string;
	subject: string;
	/** the commits between it and HEAD, which a change to it rewrites */
	later: number;
}

const count = async (git: Git, ...args: string[]) => Number((await tryRun(git, ['rev-list', '--count', ...args]))?.trim() ?? 0);

/**
 * The commit `rev` as one an edit can be committed to, or why it can't be: it has to be in the
 * history of what is checked out, with no merges after it, and nothing else under way.
 */
export async function commitTarget(git: Git, rev: string): Promise<CommitTarget | string> {
	const [sha, head] = await Promise.all([resolve(git, rev), resolve(git, 'HEAD')]);
	if (!sha || !head) {
		return 'It is not a commit.';
	}
	if ((await tryRun(git, ['merge-base', sha, head]))?.trim() !== sha) {
		return `${short(sha)} is not in the history of what is checked out.`;
	}
	if (await count(git, '--merges', `${sha}..${head}`) > 0) {
		return `There are merge commits after ${short(sha)}.`;
	}
	for (const ref of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
		if (await tryRun(git, ['rev-parse', '--verify', '--quiet', ref])) {
			return 'A merge, rebase, cherry-pick or revert is under way.';
		}
	}
	for (const dir of ['rebase-merge', 'rebase-apply']) {
		const at = (await tryRun(git, ['rev-parse', '--path-format=absolute', '--git-path', dir]))?.trim();
		if (at && await fs.stat(at).then(() => true, () => false)) {
			return 'A rebase is under way.';
		}
	}
	const subject = (await tryRun(git, ['log', '-1', '--format=%s', sha]))?.trim() ?? '';
	return { sha, short: short(sha), subject, later: await count(git, `${sha}..${head}`) };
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

export interface Rewrite {
	/** the commit that has the edit: the amended one, or the fixup */
	commit: string;
	/** what is checked out now */
	head: string;
	/** how many later commits were replayed */
	replayed: number;
	/** other branches that pointed into the rewritten commits and were moved along (`rebase.updateRefs`) */
	branches: string[];
}

/**
 * Makes `file` at the commit `rev` read `text`: in the commit itself (`amend`), or in a
 * `fixup!` commit right above it (`fixup`). The commits after it are replayed on top, and the
 * branch, the index and the working tree move to the result. Undefined when `text` is what the
 * commit has. Throws an EditError, having changed nothing, when a later commit or an uncommitted
 * change conflicts with the edit.
 */
export async function rewriteCommit(git: Git, rev: string, file: string, text: string, how: 'amend' | 'fixup'): Promise<Rewrite | undefined> {
	file = file.replace(/\\/g, '/');
	const target = await commitTarget(git, rev);
	if (typeof target === 'string') {
		throw new EditError(target);
	}
	const head = (await git.run(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
	const entry = /^(\d+) blob ([0-9a-f]+)\t/.exec(await tryRun(git, ['--literal-pathspecs', 'ls-tree', '-z', target.sha, '--', file]) ?? '');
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
		await git.run(['read-tree', target.sha], undefined, { env });
		await git.run(['update-index', '--add', '--cacheinfo', `${entry?.[1] ?? '100644'},${blob},${file}`], undefined, { env });
		tree = (await git.run(['write-tree'], undefined, { env })).trim();
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}

	const sign = (await tryRun(git, ['config', '--get', '--type=bool', 'commit.gpgsign']))?.trim() === 'true';
	const commitTree = async (ofTree: string, parents: string[], message: string, author?: RawCommit['author']) => (await git.run(
		['commit-tree', ofTree, ...parents.flatMap((p) => ['-p', p]), ...(sign ? ['-S'] : [])], undefined,
		{ input: message, env: author ? { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date } : undefined },
	)).trim();

	let commit: string;
	if (how === 'amend') {
		const was = await readCommit(git, target.sha);
		commit = await commitTree(tree, was.parents, was.message, was.author);
	} else {
		// a fixup of a fixup is a fixup of the same commit
		const subject = /^(fixup|squash|amend)! /.test(target.subject) ? target.subject : `fixup! ${target.subject}`;
		commit = await commitTree(tree, [target.sha], subject + '\n');
	}

	// each later commit again, on top
	const later = (await git.run(['rev-list', '--reverse', '--topo-order', `${target.sha}..${head}`])).split('\n').filter(Boolean);
	const moved = new Map([[target.sha, commit]]);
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

	// The index and the working tree first, as a checkout would: it refuses, having touched
	// nothing, when a file that changes has uncommitted changes.
	await tryRun(git, ['update-index', '-q', '--refresh']);
	try {
		await git.run(['read-tree', '-m', '-u', head, tip]);
	} catch (e) {
		throw new EditError(`The working tree has uncommitted changes in the way (${file}, most likely): commit or stash them first. Nothing was changed.\n${e instanceof Error ? e.message : String(e)}`);
	}
	const reason = `betterdiff: ${how} ${target.short}`;
	try {
		await git.run(['update-ref', '-m', reason, 'HEAD', tip, head]);
	} catch (e) {
		await tryRun(git, ['read-tree', '-m', '-u', tip, head]);
		throw e;
	}

	const branches: string[] = [];
	if ((await tryRun(git, ['config', '--get', '--type=bool', 'rebase.updateRefs']))?.trim() === 'true') {
		const current = (await tryRun(git, ['symbolic-ref', '--quiet', 'HEAD']))?.trim();
		const refs = await tryRun(git, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(worktreepath)', 'refs/heads']) ?? '';
		for (const line of refs.split('\n').filter(Boolean)) {
			const [ref, at, worktree] = line.split('\t');
			const to = moved.get(at);
			// one checked out in another worktree stays: its files would no longer be its commit's
			if (to && ref !== current && !worktree && await tryRun(git, ['update-ref', '-m', reason, ref, to, at]) !== undefined) {
				branches.push(ref.replace(/^refs\/heads\//, ''));
			}
		}
	}
	return { commit, head: tip, replayed: later.length, branches };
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
export async function mergeIntoWorkingTree(git: Git, rev: string, file: string, text: string): Promise<WorkingTreeMerge> {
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
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'betterdiff-merge-'));
	try {
		const names = ['ours', 'base', 'theirs'].map((n) => path.join(scratch, n));
		await Promise.all([mine, base, text].map((t, i) => fs.writeFile(names[i], t)));
		// it exits with the number of conflicts
		const merged = await git.run(['merge-file', '-p', '-L', 'working tree', '-L', short(rev), '-L', 'your edit', ...names], Array.from({ length: 127 }, (_, i) => i + 1));
		return { text: onDisk(merged), conflicts: (merged.match(/^<<<<<<< working tree\r?$/gm) ?? []).length, ours, base };
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}
