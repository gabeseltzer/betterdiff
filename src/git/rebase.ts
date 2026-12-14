// An interactive rebase from a commit: what to run. No vscode import. Git's editor has to be
// answered by a person, so the command is run in a terminal, not here.
import { type Git, tryRun } from './exec';
import { resolve, short } from './model';
import { UNDER_WAY, underWay } from './rewrite';

/**
 * Where the rebase starts: `beforeCommit` has the commit as the first line of the todo list (it
 * can be edited, dropped or squashed into); `atCommit` has the commit as the base, and only
 * those after it in the list.
 */
export type RebaseStart = 'beforeCommit' | 'atCommit';

export interface RebaseOptions {
	start: RebaseStart;
	/** `--autosquash`: `fixup!` and `squash!` commits are moved to the commits they are for */
	autosquash: boolean;
}

export interface RebasePlan {
	/** what to give git */
	args: string[];
	/** how many commits are in the todo list (merge commits, which a rebase leaves out, included) */
	commits: number;
}

/**
 * The interactive rebase of what is checked out from the commit `rev`, or why there is none: the
 * commit has to be in the history of what is checked out, with nothing else under way.
 *
 * The commits are named by their full ids, never as `<sha>^`: `^` means something to cmd.exe.
 */
export async function interactiveRebase(git: Git, rev: string, options: RebaseOptions): Promise<RebasePlan | string> {
	const [sha, head, gitDir] = await Promise.all([resolve(git, rev), resolve(git, 'HEAD'), tryRun(git, ['rev-parse', '--absolute-git-dir'])]);
	if (!sha || !head) {
		return 'It is not a commit.';
	}
	const [base, parent, later, busy] = await Promise.all([
		tryRun(git, ['merge-base', sha, head]),
		resolve(git, `${sha}^`),
		tryRun(git, ['rev-list', '--count', `${sha}..${head}`]),
		underWay(gitDir),
	]);
	if (base?.trim() !== sha) {
		return `${short(sha)} is not in the history of what is checked out.`;
	}
	if (busy) {
		return UNDER_WAY;
	}
	const after = Number(later?.trim() ?? 0);
	const flags = ['rebase', '--interactive', ...(options.autosquash ? ['--autosquash'] : [])];
	if (options.start === 'atCommit') {
		if (after === 0) {
			return `${short(sha)} is what is checked out: there are no commits after it to rebase.`;
		}
		return { args: [...flags, sha], commits: after };
	}
	// the first commit of the repository has nothing before it to name
	return { args: [...flags, parent ?? '--root'], commits: after + 1 };
}
