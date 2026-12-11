// A repository's worktrees. No vscode import.
import { type Git, tryRun } from './exec';

export interface Worktree {
	/** the folder its files are in: absolute, as git writes it (also for a worktree linked by a relative path) */
	path: string;
	head?: string;
	/** the checked-out branch; undefined when detached */
	branch?: string;
	/** the repository's own working tree (or the bare repository), which the others are linked to */
	main: boolean;
	/** a bare repository: no files of its own */
	bare?: boolean;
}

/**
 * What `git worktree list --porcelain` lists, without the worktrees whose folder is gone. The
 * first entry is the main one.
 */
export function parseWorktrees(porcelain: string): Worktree[] {
	const found: Worktree[] = [];
	porcelain.split(/\r?\n\r?\n/).forEach((block, index) => {
		let entry: Worktree | undefined;
		let skip = false;
		for (const line of block.split(/\r?\n/)) {
			const space = line.indexOf(' ');
			const [key, value] = space === -1 ? [line, ''] : [line.slice(0, space), line.slice(space + 1)];
			if (key === 'worktree') {
				entry = { path: value, main: index === 0 };
			} else if (key === 'HEAD' && entry) {
				entry.head = value;
			} else if (key === 'branch' && entry) {
				entry.branch = value.replace(/^refs\/heads\//, '');
			} else if (key === 'bare' && entry) {
				entry.bare = true;
			} else if (key === 'prunable') {
				skip = true;
			}
		}
		if (entry && !skip) {
			found.push(entry);
		}
	});
	return found;
}

/** The worktrees of the repository `git` runs in (itself included); empty when git can't say. */
export async function listWorktrees(git: Git): Promise<Worktree[]> {
	return parseWorktrees(await tryRun(git, ['worktree', 'list', '--porcelain']) ?? '');
}
