// What has been reviewed, kept per repository and branch. No vscode import.

/** The part of vscode.Memento the store needs. */
export interface Memento {
	get<T>(key: string): T | undefined;
	update(key: string, value: unknown): PromiseLike<void>;
}

export interface ReviewData {
	/** reviewed commits by patch id, so a rebase keeps them; the subject tells an amended one */
	reviewed: Record<string, {
		subject: string;
		/** the commit as it was reviewed */
		sha?: string;
		/** the patch id of the amended commit its viewed files were carried to (see `ReviewController.carryAmended`) */
		carriedTo?: string;
	}>;
	/**
	 * The commit the branch comparison starts from, or MERGE_BASE for the merge base with the base
	 * branch. Not set: the tip of the branch below in the stack, and the merge base without one.
	 */
	base?: { sha: string; patchId: string } | typeof MERGE_BASE;
	/** viewed files: scope (a comparison's id, or `commit:<patch id>`) → path → what was viewed */
	viewed: Record<string, Record<string, string>>;
}

/** The review base was put back at the merge base: it doesn't follow the stack. */
export const MERGE_BASE = 'merge-base';

const empty = (): ReviewData => ({ reviewed: {}, viewed: {} });

export class ReviewStore {
	/**
	 * `home` names the repository a worktree belongs to (its main worktree), so that a branch's
	 * review is the same in whichever worktree the branch is checked out.
	 */
	constructor(private readonly memento: Memento, private readonly changed: () => void = () => { }, private readonly home: (root: string) => string = (root) => root) { }

	private key(root: string, branch: string): string {
		// a detached HEAD is each worktree's own
		return `betterdiff.review:${branch === 'HEAD' ? root : this.home(root)}:${branch}`;
	}

	/** A copy: change it with `update`. */
	data(root: string, branch: string): ReviewData {
		const stored = this.memento.get<Partial<ReviewData>>(this.key(root, branch));
		return structuredClone({ ...empty(), ...stored });
	}

	async update(root: string, branch: string, change: (data: ReviewData) => void): Promise<void> {
		const data = this.data(root, branch);
		change(data);
		for (const [scope, files] of Object.entries(data.viewed)) {
			if (Object.keys(files).length === 0) {
				delete data.viewed[scope];
			}
		}
		await this.memento.update(this.key(root, branch), data);
		this.changed();
	}
}
