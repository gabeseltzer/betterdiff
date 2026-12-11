// What the review commands do to the store. No vscode import.
import type { Git } from '../git/exec';
import { type Commit, currentBranch } from '../git/model';
import { BRANCH_COMPARISON, type CommitNode, type ComparisonNode, type FileNode } from '../views/nodes';
import { type BranchReview, type RootContext, currentReview } from '../views/roots';
import { fingerprint, fingerprints, patchId, pathsOf } from './state';
import type { ReviewData, ReviewStore } from './store';

type Owner = ComparisonNode | CommitNode;

/** what a commit's file is viewed as: it never changes (see `fingerprint`) */
const COMMIT_FILE = 'commit';

export class ReviewController {
	constructor(private readonly store: ReviewStore, private readonly context: () => RootContext | undefined) { }

	/** The checked-out branch's review as it stands. */
	async current(): Promise<(BranchReview & { root: string; git: Git }) | undefined> {
		const ctx = this.context();
		const review = ctx && await currentReview(ctx);
		return ctx && review ? { ...review, root: ctx.root, git: ctx.git } : undefined;
	}

	/**
	 * How to mark a commit reviewed (its files are then viewed too) or not (nor are its files),
	 * so that the commit's checkbox and its files' never disagree.
	 */
	private async marking(git: Git, commit: Commit, id: string, on: boolean): Promise<(data: ReviewData) => void> {
		const paths = on ? (await pathsOf(git, [commit])).get(commit.sha) ?? [] : [];
		return (data) => {
			if (on) {
				data.reviewed[id] = { subject: commit.subject, sha: commit.sha };
				data.viewed[`commit:${id}`] = Object.fromEntries(paths.map((p) => [p, COMMIT_FILE]));
			} else {
				delete data.reviewed[id];
				delete data.viewed[`commit:${id}`];
			}
		};
	}

	/** Marks a commit of the branch reviewed or not; toggles it without `on`. */
	async setReviewed(sha: string, on?: boolean): Promise<void> {
		const at = await this.current();
		const commit = at?.state.commits.find((c) => c.sha === sha);
		const id = at?.state.patchIds.get(sha);
		if (!at || !commit || !id) {
			return;
		}
		await this.store.update(at.root, at.key, await this.marking(at.git, commit, id, on ?? !at.state.reviewed.has(sha)));
	}

	/** Starts the branch comparison at `sha`: it and everything below it leave the comparison. */
	async setBase(sha: string, alsoReview = false): Promise<void> {
		const at = await this.current();
		const commit = at?.state.commits.find((c) => c.sha === sha);
		const id = at?.state.patchIds.get(sha);
		if (!at || !commit || !id) {
			return;
		}
		const review = alsoReview ? await this.marking(at.git, commit, id, true) : undefined;
		await this.store.update(at.root, at.key, (data) => {
			data.base = { sha, patchId: id };
			review?.(data);
		});
	}

	/** Moves the base up over the reviewed commits right above it. False when there are none. */
	async fold(): Promise<boolean> {
		const to = (await this.current())?.state.fold?.to;
		if (to) {
			await this.setBase(to.sha);
		}
		return to !== undefined;
	}

	async resetBase(): Promise<void> {
		const at = await this.current();
		if (at) {
			await this.store.update(at.root, at.key, (data) => {
				delete data.base;
			});
		}
	}

	/** Where an owner's viewed files are kept: a commit's go with its patch id, through a rebase. */
	private async scopeOf(owner: Owner): Promise<string> {
		return owner.kind === 'commit' ? `commit:${await patchId(owner.git, owner.commit)}` : owner.id;
	}

	private async keyOf(owner: Owner): Promise<string> {
		return await currentBranch(owner.git) ?? 'HEAD';
	}

	/** The files of `owner` (already loaded) that were marked viewed and haven't changed since. */
	async viewedIn(owner: Owner): Promise<Set<string>> {
		const marked = this.store.data(owner.root, await this.keyOf(owner)).viewed[await this.scopeOf(owner)];
		const viewed = new Set<string>();
		if (!marked) {
			return viewed;
		}
		const files = (owner.files ?? []).map((f) => f.change);
		// a commit's files never change; a comparison's are viewed until their diff does
		const prints = owner.kind === 'commit' || !files.some((c) => marked[c.path] !== undefined) ? undefined : await fingerprints(owner.git, owner.cmp, files);
		for (const { path } of files) {
			if (marked[path] !== undefined && marked[path] === (prints ? prints.get(path) : COMMIT_FILE)) {
				viewed.add(path);
			}
		}
		return viewed;
	}

	/**
	 * The commits above the review base that changed a file of the branch's comparison with it,
	 * each with the paths it changed: seeing the file there is seeing what each of them did to it.
	 */
	private async commitsOf(file: FileNode): Promise<{ commit: Commit; id: string; path: string; paths: string[] }[]> {
		const at = file.owner.id === BRANCH_COMPARISON ? await this.current() : undefined;
		if (!at) {
			return [];
		}
		const names = new Set([file.change.path, ...(file.change.oldPath ? [file.change.oldPath] : [])]);
		const above = at.state.commits.filter((c) => !at.state.folded.has(c.sha));
		const changed = await pathsOf(at.git, above);
		return above.flatMap((commit) => {
			const paths = changed.get(commit.sha) ?? [];
			const path = paths.find((p) => names.has(p));
			const id = at.state.patchIds.get(commit.sha);
			return path !== undefined && id ? [{ commit, id, path, paths }] : [];
		});
	}

	/**
	 * Marks a file viewed or not. A commit is reviewed when all its files are viewed, and not
	 * while one of them isn't. A file of the branch's comparison with the base takes the commits
	 * that changed it along: viewed there is viewed in each of them, and the same for not.
	 */
	async setViewed(file: FileNode, viewed: boolean): Promise<void> {
		const { owner, change } = file;
		const [key, scope, print, before] = await Promise.all([
			this.keyOf(owner), this.scopeOf(owner), fingerprint(owner.git, owner.cmp, change, owner.kind === 'commit'), this.viewedIn(owner),
		]);
		const all = viewed && (owner.files ?? []).every((f) => f === file || before.has(f.change.path));
		const id = owner.kind === 'commit' ? await patchId(owner.git, owner.commit) : undefined;
		const commits = owner.kind === 'comparison' ? await this.commitsOf(file) : [];
		await this.store.update(owner.root, key, (data) => {
			for (const c of commits) {
				const theirs = data.viewed[`commit:${c.id}`] ??= {};
				if (viewed) {
					theirs[c.path] = COMMIT_FILE;
					if (c.paths.every((p) => theirs[p] !== undefined)) {
						data.reviewed[c.id] = { subject: c.commit.subject, sha: c.commit.sha };
					}
				} else {
					delete theirs[c.path];
					delete data.reviewed[c.id];
				}
			}
			const files = data.viewed[scope] ??= {};
			if (viewed) {
				files[change.path] = print;
			} else {
				delete files[change.path];
			}
			if (id && owner.kind === 'commit') {
				if (all) {
					data.reviewed[id] = { subject: owner.commit.subject, sha: owner.commit.sha };
				} else if (!viewed) {
					delete data.reviewed[id];
				}
			}
		});
	}
}
