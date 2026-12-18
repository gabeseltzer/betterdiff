// What the review commands do to the store. No vscode import.
import type { Git } from '../git/exec';
import { type Commit, type FileChange, type Comparison, WORKING_TREE, changedFiles, commitsBetween, currentBranch } from '../git/model';
import { BRANCH_COMPARISON, type CommitNode, type ComparisonNode, type FileNode, type Node } from '../views/nodes';
import { type BranchReview, type RootContext, currentReview, stackRoots } from '../views/roots';
import { fingerprint, fingerprints, patchId, patchIdsOf, pathsOf, sinceReviewed } from './state';
import { MERGE_BASE, type ReviewData, type ReviewStore } from './store';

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
		const to = on ?? !at.state.reviewed.has(sha);
		const [mark, carry] = await Promise.all([
			this.marking(at.git, commit, id, to),
			pathsOf(at.git, [commit]).then((paths) => this.carrying([sha], paths.get(sha) ?? [], to)),
		]);
		await this.store.update(at.root, at.key, (data) => {
			mark(data);
			carry(data);
		});
	}

	/**
	 * A commit that was reviewed and then amended keeps its files viewed where the amend left them
	 * as they were reviewed: only those it changed are to be looked at again. Once that is all of
	 * them viewed (an amend that changed nothing those files show), it is reviewed again. Each
	 * amend is carried once, so a file unticked since stays unticked.
	 */
	async carryAmended(): Promise<void> {
		const at = await this.current();
		if (!at || at.state.amendedFrom.size === 0) {
			return;
		}
		const data = this.store.data(at.root, at.key);
		const steps: ((data: ReviewData) => void)[] = [];
		for (const [sha, was] of at.state.amendedFrom) {
			const commit = at.state.commits.find((c) => c.sha === sha);
			const id = at.state.patchIds.get(sha);
			const [oldId, record] = Object.entries(data.reviewed).find(([, r]) => r.sha === was) ?? [];
			if (!commit || !id || !oldId || !record || record.carriedTo === id) {
				continue;
			}
			const [since, paths] = await Promise.all([sinceReviewed(at.git, was, commit), pathsOf(at.git, [commit]).then((all) => all.get(sha) ?? [])]);
			const changed = new Set([...(since?.files ?? []).flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]), ...(since?.conflicts ?? [])]);
			const seen = data.viewed[`commit:${oldId}`] ?? {};
			// unknown what changed (the commit as it was reviewed is gone): nothing is carried
			const kept = since ? paths.filter((p) => !changed.has(p) && seen[p] !== undefined) : [];
			const all = kept.length === paths.length && paths.length > 0;
			const carry = await this.carrying([sha], kept, true);
			steps.push((data) => {
				const theirs = data.viewed[`commit:${id}`] ??= {};
				for (const p of kept) {
					theirs[p] = COMMIT_FILE;
				}
				if (all) {
					data.reviewed[id] = { subject: commit.subject, sha };
					delete data.reviewed[oldId];
					delete data.viewed[`commit:${oldId}`];
				} else if (data.reviewed[oldId]) {
					data.reviewed[oldId].carriedTo = id;
				}
				carry(data);
			});
		}
		if (steps.length > 0) {
			await this.store.update(at.root, at.key, (data) => steps.forEach((step) => step(data)));
		}
	}

	/**
	 * A commit that was amended from here (`was`, as `now`: an edit saved into it) while it was
	 * being reviewed keeps viewed the files the amend left as they were: the review goes on where
	 * it was, with only what the amend changed to look at again. With that all its files viewed, it
	 * is reviewed. One that was reviewed already is `carryAmended`'s.
	 */
	async carryRewritten(was: string, now: string): Promise<void> {
		const at = await this.current();
		const commit = at?.state.commits.find((c) => c.sha === now);
		const id = at?.state.patchIds.get(now);
		if (!at || !commit || !id) {
			return;
		}
		// an amend keeps the commit's parents
		const oldId = await patchId(at.git, { sha: was, parents: commit.parents });
		const data = this.store.data(at.root, at.key);
		const seen = data.viewed[`commit:${oldId}`];
		if (oldId === id || !seen || data.reviewed[oldId]) {
			return;
		}
		const [since, paths] = await Promise.all([sinceReviewed(at.git, was, commit), pathsOf(at.git, [commit]).then((all) => all.get(now) ?? [])]);
		if (!since) {
			return;
		}
		const changed = new Set([...since.files.flatMap((f) => [f.path, ...(f.oldPath ? [f.oldPath] : [])]), ...since.conflicts]);
		const kept = paths.filter((p) => !changed.has(p) && seen[p] !== undefined);
		const carry = await this.carrying([now], kept, true);
		// another commit of the branch that changes the same has the same files viewed: they stay its
		const gone = ![...at.state.patchIds.values()].includes(oldId);
		await this.store.update(at.root, at.key, (data) => {
			const theirs = data.viewed[`commit:${id}`] ??= {};
			for (const p of kept) {
				theirs[p] = COMMIT_FILE;
			}
			if (kept.length === paths.length && paths.length > 0) {
				data.reviewed[id] = { subject: commit.subject, sha: now };
			}
			if (gone) {
				delete data.viewed[`commit:${oldId}`];
			}
			carry(data);
		});
	}

	/** Starts the branch comparison at `sha`: it and everything below it leave the comparison. */
	async setBase(sha: string, alsoReview = false): Promise<void> {
		const at = await this.current();
		const commit = at?.state.commits.find((c) => c.sha === sha);
		const id = at?.state.patchIds.get(sha);
		if (!at || !commit || !id) {
			return;
		}
		// the commit leaves the branch's comparison, but not its branch's in the Stack view
		const [review, carry] = alsoReview ? await Promise.all([
			this.marking(at.git, commit, id, true),
			pathsOf(at.git, [commit]).then((paths) => this.carrying([sha], paths.get(sha) ?? [], true, (scope) => scope !== BRANCH_COMPARISON)),
		]) : [];
		await this.store.update(at.root, at.key, (data) => {
			data.base = { sha, patchId: id };
			review?.(data);
			carry?.(data);
		});
		await this.rebased();
	}

	/**
	 * The review base moved: a file of the branch's comparison is viewed when every commit that is
	 * above the base now and changed it has it viewed. (One that was viewed stays so for as long
	 * as its diff is the same.)
	 */
	private async rebased(): Promise<void> {
		const at = await this.current();
		if (!at) {
			return;
		}
		const above = at.state.commits.filter((c) => !at.state.folded.has(c.sha));
		const paths = [...new Set([...(await pathsOf(at.git, above)).values()].flat())];
		const carry = await this.carrying(above.map((c) => c.sha), paths, true, (scope) => scope === BRANCH_COMPARISON);
		await this.store.update(at.root, at.key, carry);
	}

	/**
	 * Moves the base a commit up (the commit right above it leaves the comparison) or down (the
	 * commit it is at comes back in; from the branch's first commit, to the merge base). False
	 * when there is nowhere to go.
	 */
	async moveBase(dir: 1 | -1): Promise<boolean> {
		const state = (await this.current())?.state;
		if (!state) {
			return false;
		}
		const at = state.base ? state.commits.findIndex((c) => c.sha === state.base?.sha) : -1;
		const to = state.commits[at + dir];
		if (to) {
			await this.setBase(to.sha);
		} else if (dir === -1 && at === 0) {
			await this.resetBase('merge-base');
		}
		return to !== undefined || (dir === -1 && at === 0);
	}

	/** Moves the base up over the reviewed commits right above it. False when there are none. */
	async fold(): Promise<boolean> {
		const to = (await this.current())?.state.fold?.to;
		if (to) {
			await this.setBase(to.sha);
		}
		return to !== undefined;
	}

	/**
	 * Puts the base back at the merge base with the base branch, where it stays; or, with
	 * `default`, where a branch nobody set a base on has it: for a stacked branch, the tip of the
	 * branch below.
	 */
	/** The branch below in the stack, when the base isn't following it: `resetBase('default')` would. */
	async canFollowStack(): Promise<string | undefined> {
		const state = (await this.current())?.state;
		return state?.stackedOn ? undefined : state?.below;
	}

	async resetBase(to: 'merge-base' | 'default' = 'merge-base'): Promise<void> {
		const at = await this.current();
		if (at) {
			await this.store.update(at.root, at.key, (data) => {
				if (to === 'default') {
					delete data.base;
				} else {
					data.base = MERGE_BASE;
				}
			});
			await this.rebased();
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
	private commitsOf(at: BranchReview & { git: Git }, change: FileChange): Promise<{ commit: Commit; id: string; path: string; paths: string[] }[]> {
		return this.changing(at.git, at.state.commits.filter((c) => !at.state.folded.has(c.sha)), change);
	}

	/** Those of `commits` that changed a file, each with the paths it changed. */
	private async changing(git: Git, commits: readonly Commit[], change: FileChange): Promise<{ commit: Commit; id: string; path: string; paths: string[] }[]> {
		const names = new Set([change.path, ...(change.oldPath ? [change.oldPath] : [])]);
		const [changed, ids] = await Promise.all([pathsOf(git, commits), patchIdsOf(git, commits)]);
		return commits.flatMap((commit, i) => {
			const paths = changed.get(commit.sha) ?? [];
			const path = paths.find((p) => names.has(p));
			return path !== undefined ? [{ commit, id: ids[i], path, paths }] : [];
		});
	}

	/**
	 * The comparisons whose files' checkboxes follow those of commits: the branch's with the review
	 * base (its commits above the base), and each branch's of the Stack view (that branch's commits).
	 * The others (with the remote branch, the uncommitted changes) show what no commit does.
	 */
	private async followers(): Promise<{ scope: string; cmp: Comparison; /** where its commits end */ tip: string; commits: Commit[] }[]> {
		const ctx = this.context();
		const at = await this.current();
		if (!ctx || !at) {
			return [];
		}
		const tip = at.state.commits.at(-1)?.sha;
		const branch = tip ? [{
			scope: BRANCH_COMPARISON, tip, commits: at.state.commits.filter((c) => !at.state.folded.has(c.sha)),
			cmp: { base: at.state.base?.sha ?? at.fork, head: ctx.settings.includeWorkingTree ? WORKING_TREE : tip, baseLabel: '', headLabel: '' },
		}] : [];
		const layers = (await stackRoots(ctx).catch((): Node[] => [])).flatMap((n) => (n.kind === 'comparison' && n.commits ? [{ ...n, range: n.commits }] : []));
		return [...branch, ...await Promise.all(layers.map(async (n) => ({
			scope: n.id, cmp: n.cmp, tip: n.range.head, commits: await commitsBetween(ctx.git, n.range.base, n.range.head),
		})))];
	}

	/**
	 * How to carry what was just done to `paths` of the commits `shas` over to the comparisons that
	 * have one of them (see `followers`; `to` picks among them). A file of one is viewed once it is
	 * viewed in every commit of the comparison that changed it (and nothing uncommitted is in its
	 * diff: no commit showed that), and not viewed once it isn't in one of them. So a commit at or
	 * below the review base carries nothing to the branch's comparison.
	 */
	private async carrying(shas: readonly string[], paths: readonly string[], viewed: boolean, to: (scope: string) => boolean = () => true): Promise<(data: ReviewData) => void> {
		const git = this.context()?.git;
		if (!git || shas.length === 0) {
			return () => { };
		}
		const followers = (await this.followers()).filter((f) => to(f.scope) && f.commits.some((c) => shas.includes(c.sha)));
		const steps = await Promise.all(followers.map(async ({ scope, cmp, tip, commits }): Promise<(data: ReviewData) => void> => {
			const files = (await changedFiles(git, cmp.base, cmp.head)).filter((f) => paths.includes(f.path) || (f.oldPath !== undefined && paths.includes(f.oldPath)));
			if (!viewed) {
				return (data) => {
					for (const file of files) {
						delete data.viewed[scope]?.[file.path];
					}
				};
			}
			const [prints, committed] = await Promise.all([fingerprints(git, cmp, files), fingerprints(git, { ...cmp, head: tip }, files)]);
			const seen = await Promise.all(files.filter((f) => prints.has(f.path) && prints.get(f.path) === committed.get(f.path))
				.map(async (file) => ({ file, changed: await this.changing(git, commits, file) })));
			return (data) => {
				for (const { file, changed } of seen) {
					if (changed.length > 0 && changed.every((c) => data.viewed[`commit:${c.id}`]?.[c.path] !== undefined)) {
						(data.viewed[scope] ??= {})[file.path] = prints.get(file.path)!;
					}
				}
			};
		}));
		return (data) => steps.forEach((step) => step(data));
	}

	/**
	 * Marks a file viewed or not. A commit is reviewed when all its files are viewed, and not
	 * while one of them isn't. A file of the branch's comparison with the base, or of a branch in
	 * the Stack view, takes the commits of it that changed the file along: viewed there is viewed
	 * in each of them, and the same for not. Whatever that does to a commit's file, the other
	 * comparisons that commit is in follow (see `carrying`).
	 */
	async setViewed(file: FileNode, viewed: boolean): Promise<void> {
		const { owner, change } = file;
		const [key, scope, print, before, at] = await Promise.all([
			this.keyOf(owner), this.scopeOf(owner), fingerprint(owner.git, owner.cmp, change, owner.kind === 'commit'), this.viewedIn(owner), this.current(),
		]);
		const all = viewed && (owner.files ?? []).every((f) => f === file || before.has(f.change.path));
		const id = owner.kind === 'commit' ? await patchId(owner.git, owner.commit) : undefined;
		// a branch of the stack: its commits, whichever branch is checked out
		const layer = owner.kind === 'comparison' && owner.id !== BRANCH_COMPARISON ? owner.commits : undefined;
		const commits = layer ? await this.changing(owner.git, await commitsBetween(owner.git, layer.base, layer.head), change)
			: at && owner.id === BRANCH_COMPARISON ? await this.commitsOf(at, change) : [];
		// only a commit of the checked-out branch has a checkbox of its own
		const mine = (sha: string) => at?.state.patchIds.has(sha) === true;
		const carry = owner.kind === 'commit' ? await this.carrying([owner.commit.sha], [change.path], viewed)
			: await this.carrying(commits.map((c) => c.commit.sha), [...new Set(commits.map((c) => c.path))], viewed, (other) => other !== scope);
		await this.store.update(owner.root, key, (data) => {
			for (const c of commits) {
				const theirs = data.viewed[`commit:${c.id}`] ??= {};
				if (viewed) {
					theirs[c.path] = COMMIT_FILE;
					if (mine(c.commit.sha) && c.paths.every((p) => theirs[p] !== undefined)) {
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
				if (all && mine(owner.commit.sha)) {
					data.reviewed[id] = { subject: owner.commit.subject, sha: owner.commit.sha };
				} else if (!viewed) {
					delete data.reviewed[id];
				}
			}
			carry(data);
		});
	}
}
