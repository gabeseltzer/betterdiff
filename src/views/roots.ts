// The top-level nodes of the views. No vscode import.
import type { Git } from '../git/exec';
import type { PullRequest } from '../git/github';
import { WORKING_TREE, aheadBehind, baseBranch, branchRef, commitComparison, commitsBetween, currentBranch, graphLog, isDirty, localStackParents, mergeBase, replayedTree, resolve, short, upstreamOf } from '../git/model';
import { LANE_COLORS, type LaneColor } from '../lanes';
import { type ReviewState, type StackedBase, pathsOf, reviewState, viewedCount } from '../review/state';
import type { ReviewData } from '../review/store';
import { type StackLayer, buildStack, mergeLinks } from '../stack';
import { type CommitNode, type ComparisonNode, type MessageNode, type Node, type Settings, message, uncommittedNode } from './nodes';

export interface RootContext {
	git: Git;
	root: string;
	settings: Settings;
	/** the configured base branch; empty to detect it */
	baseBranch: string;
	/** open pull requests; undefined when they can't be had (or aren't wanted) */
	pullRequests(): Promise<PullRequest[] | undefined>;
	/** what has been reviewed on a branch; without it nothing shows review state */
	review?(branch: string): ReviewData;
}

interface Head {
	/** the checked-out branch; undefined when detached */
	branch?: string;
	/** the branch, or "detached at 1a2b3c4" */
	name: string;
	sha: string;
	/** what comparisons end at: the commit, or the working tree */
	head: string;
	headLabel: string;
}

async function headOf({ git, settings }: RootContext): Promise<Head | undefined> {
	const sha = await resolve(git, 'HEAD');
	if (!sha) {
		return undefined;
	}
	const branch = await currentBranch(git);
	const name = branch ?? `detached at ${short(sha)}`;
	return settings.includeWorkingTree
		? { branch, name, sha, head: WORKING_TREE, headLabel: 'working tree' }
		: { branch, name, sha, head: sha, headLabel: branch ?? short(sha) };
}

export interface BranchReview {
	/** what the review is kept under: the branch, or HEAD when detached */
	key: string;
	/** where the branch forks from the base branch */
	fork: string;
	state: ReviewState;
}

/**
 * Where the branch below `head` in its stack ends (its merge base with `head`: the branch below
 * may have moved on). None for a branch that sits on the base branch.
 */
async function stackedBase(ctx: RootContext, head: Head, trunkRef: string, fork: string): Promise<StackedBase | undefined> {
	const trunk = await trunkName(ctx.git, trunkRef);
	if (!head.branch || head.branch === trunk) {
		return undefined;
	}
	const { layers } = await stackOf(ctx, head.branch, trunkRef, trunk);
	const parent = layers.find((l) => l.current)?.parent;
	const ref = parent && parent !== trunk ? await branchRef(ctx.git, parent) : undefined;
	const sha = ref && await mergeBase(ctx.git, ref, head.sha);
	return parent && sha && sha !== fork ? { sha, parent } : undefined;
}

const reviewOf = async (ctx: RootContext, head: Head, trunkRef: string, fork: string): Promise<BranchReview | undefined> => {
	const key = head.branch ?? 'HEAD';
	const data = ctx.review?.(key);
	return data && { key, fork, state: await reviewState(ctx.git, data, fork, head.sha, () => stackedBase(ctx, head, trunkRef, fork)) };
};

/** The review of the checked-out branch since it forked from the base branch: its base is in `state`. */
export async function currentReview(ctx: RootContext): Promise<BranchReview | undefined> {
	const head = await headOf(ctx);
	const base = head && await baseBranch(ctx.git, ctx.baseBranch);
	const fork = head && base && await mergeBase(ctx.git, base, head.sha);
	return head && base && fork ? reviewOf(ctx, head, base, fork) : undefined;
}

const NO_COMMITS = (view: string) => [message(`${view}/no-head`, 'No commits yet', { icon: 'info' })];
const NO_BASE = (view: string) => [message(`${view}/no-base`, 'No base branch found', {
	description: 'set one', icon: 'warning', command: { command: 'betterdiff.setBaseBranch', title: 'Set Base Branch…' },
})];

/**
 * The checked-out branch as three questions: what the review is of (the branch since the review
 * start: the Review view lists it by file), what isn't pushed, and what a rebase or merge changed.
 * `only`: just the first of them (the Review view's), or just the rest (the This Branch view's);
 * a branch with no base says so either way.
 */
export async function branchRoots(ctx: RootContext, only?: 'review' | 'checks'): Promise<Node[]> {
	const { git, root } = ctx;
	const head = await headOf(ctx);
	if (!head) {
		return NO_COMMITS('branch');
	}
	const nodes: Node[] = [];
	// said only when there is something that isn't committed
	const uncommitted = head.head === WORKING_TREE && await isDirty(git) ? ' · with uncommitted' : '';

	const base = await baseBranch(git, ctx.baseBranch);
	const fork = base && await mergeBase(git, base, head.sha);
	if (!base) {
		nodes.push(...NO_BASE('branch'));
	} else if (!fork) {
		nodes.push(message('branch/unrelated', `No common ancestor with ${base}`, { icon: 'warning' }));
	} else if (only !== 'checks') {
		const review = (await reviewOf(ctx, head, base, fork))?.state;
		const from = review?.base;
		const below = review?.stackedOn;
		// Each comparison is named for what it is looked at for; what it compares comes after.
		const common = { kind: 'comparison' as const, id: 'branch/base', git, root, icon: 'git-merge', scope: true, label: 'Branch changes' };
		nodes.push(from && below ? {
			...common,
			description: `vs ${below}${uncommitted}`,
			tooltip: `Everything ${head.name} changed since it forked from ${below}, the branch below it in the stack (at ${short(from.sha)}).\nThe ${review.folded.size === 1 ? 'commit' : `${review.folded.size} commits`} of the stack below, since ${base}, are left out: Reset Review Start to Merge Base brings them in.`,
			cmp: { base: from.sha, head: head.head, baseLabel: `${below} @ ${short(from.sha)}`, headLabel: head.headLabel },
		} : from ? {
			...common,
			description: `since ${short(from.sha)}${uncommitted}`,
			tooltip: `What ${head.name} changed since the review start (${short(from.sha)} ${from.subject}).\nThe ${review.folded.size === 1 ? 'commit' : `${review.folded.size} commits`} up to it since ${base} are left out.`,
			cmp: { base: from.sha, head: head.head, baseLabel: `review start ${short(from.sha)}`, headLabel: head.headLabel },
		} : {
			...common,
			description: `vs ${base}${uncommitted}`,
			tooltip: `Everything ${head.name} changed since it forked from ${base} (at ${short(fork)})`,
			cmp: { base: fork, head: head.head, baseLabel: `${base} @ ${short(fork)}`, headLabel: head.headLabel },
		});
	}

	if (only === 'review') {
		return nodes;
	}
	const upstream = head.branch && await upstreamOf(git, head.branch);
	const upstreamSha = upstream && await resolve(git, upstream);
	if (!upstream || !upstreamSha) {
		nodes.push(message('branch/no-upstream', head.branch ? `${head.branch} is not on the remote` : 'Detached HEAD: no remote branch', { icon: 'cloud' }));
	} else {
		const { ahead, behind } = await aheadBehind(git, upstreamSha, head.sha);
		nodes.push({
			kind: 'comparison', id: 'branch/upstream', git, root, icon: 'cloud', scope: true,
			label: 'Not pushed',
			description: `${ahead} to push · ${behind} to pull · vs ${upstream}${uncommitted}`,
			tooltip: `What differs between ${upstream} (left) and ${head.name} (right): ${ahead} to push, ${behind} to pull`,
			cmp: { base: upstreamSha, head: head.head, baseLabel: upstream, headLabel: head.headLabel },
		});
		// The branch was rebased since it was pushed: the comparison above is full of what the base
		// branch brought in. Against the pushed commits replayed onto the new fork point, only what
		// the rebase itself changed is left: conflict resolutions, and edits made since.
		// The same goes for a branch the base branch was merged into: it is only ahead of what was
		// pushed, and the replay is that merge as git alone would do it. Either way the fork point
		// moved, which is what tells both from a branch that just has new commits.
		const oldFork = base && fork && ahead > 0 ? await mergeBase(git, base, upstreamSha) : undefined;
		const replay = base && fork && oldFork && oldFork !== fork ? await replayedTree(git, oldFork, fork, upstream) : undefined;
		if (base && fork && replay) {
			const n = replay.conflicts.length;
			const merged = behind === 0;
			const rebased = merged ? `${upstream} with ${base} merged` : `${upstream} rebased`;
			nodes.push({
				kind: 'comparison', id: 'branch/rebased', git, root, icon: 'git-compare', scope: true,
				label: merged ? 'Merge check' : 'Rebase check',
				description: [`what the ${merged ? 'merge' : 'rebase'} changed`, n > 0 && `${n === 1 ? '1 conflict' : `${n} conflicts`}`].filter(Boolean).join(' · ') + uncommitted,
				tooltip: [
					merged ? `${base} was merged into ${head.name} since it was pushed.` : `${head.name} was rebased onto a newer ${base} since it was pushed.`,
					merged
						? `Left: ${upstream} with ${base} (at ${short(fork)}) merged into it by git alone. Right: ${head.name}.`
						: `Left: what ${upstream} changed, replayed onto the new fork point (${short(fork)}). Right: ${head.name}.`,
					`What ${base} brought in is on both sides, so only what the ${merged ? 'merge' : 'rebase'} changed shows.`,
					n > 0 && `${n === 1 ? '1 file' : `${n} files`} conflicted in the replay: there the left side has conflict markers, and the diff shows how they were resolved.`,
				].filter(Boolean).join('\n'),
				conflicts: new Set(replay.conflicts),
				replay: { oldBase: oldFork!, newBase: fork, newBaseLabel: base, tip: upstreamSha, tipLabel: upstream },
				emptyLabel: `Same as ${upstream}, apart from the ${merged ? 'merge' : 'rebase'}`,
				cmp: { base: replay.tree, head: head.head, baseLabel: rebased, headLabel: head.headLabel },
			});
		}
	}
	return nodes;
}

/**
 * This Branch view: everything the branch changed (since the branch below it in the stack, or the
 * base branch: where the review starts until it is moved), then what isn't pushed, what a rebase changed, and what
 * isn't committed. Nothing here is ticked off: that is the Review view's.
 */
export async function thisBranchRoots(ctx: RootContext): Promise<Node[]> {
	const { git, root } = ctx;
	const checks = await branchRoots(ctx, 'checks');
	const head = await headOf(ctx);
	if (!head) {
		return checks; // no commits yet
	}
	const base = await baseBranch(git, ctx.baseBranch);
	const fork = base && await mergeBase(git, base, head.sha);
	const uncommitted = await uncommittedNode(git, root, head.sha, head.branch ?? short(head.sha), 'branch');
	const dirty = uncommitted ? [{ ...uncommitted, label: 'Uncommitted', scope: true }] : [];
	if (!base || !fork) {
		// no base branch, or no common ancestor: said as it is. What isn't committed needs neither.
		return [...checks, ...dirty];
	}
	// as the review has it: a branch below that this one isn't on (it wasn't restacked) is not where it starts
	const stacked = await stackedBase(ctx, head, base, fork);
	const below = stacked && (await commitsBetween(git, fork, head.sha)).some((c) => c.sha === stacked.sha) ? stacked : undefined;
	const from = below?.sha ?? fork;
	const against = below?.parent ?? base;
	const all: ComparisonNode = {
		kind: 'comparison', id: 'branch/all', git, root, icon: 'git-merge', scope: true, label: 'All changes',
		description: `vs ${against}${head.head === WORKING_TREE && uncommitted ? ' · with uncommitted' : ''}`,
		tooltip: `Everything ${head.name} changed since it forked from ${against} (at ${short(from)})`,
		cmp: { base: from, head: head.head, baseLabel: `${against} @ ${short(from)}`, headLabel: head.headLabel },
	};
	// on the base branch itself the two are one list: what isn't pushed says more (how many to push and to pull)
	const same = checks.some((n) => n.kind === 'comparison' && n.id === 'branch/upstream' && n.cmp.base === from);
	return [...(same ? [] : [all]), ...checks, ...dirty];
}

/** origin/master is the branch pull requests call master. */
async function trunkName(git: Git, trunkRef: string): Promise<string> {
	return await resolve(git, `refs/remotes/${trunkRef}`) ? trunkRef.slice(trunkRef.indexOf('/') + 1) : trunkRef;
}

/** The stack `branch` is in, bottom first, from open pull requests and from history. */
async function stackOf(ctx: RootContext, branch: string, trunkRef: string, trunk: string): Promise<{ layers: StackLayer[]; prs?: PullRequest[] }> {
	const [prs, fromGit] = await Promise.all([ctx.pullRequests(), localStackParents(ctx.git, branch, trunkRef, trunk)]);
	return { layers: buildStack(branch, trunk, mergeLinks(fromGit, prs ?? [])), prs };
}

/** A branch name on a commit of the graph. */
export interface GraphBadge {
	label: string;
	color: LaneColor;
	/** the branch to check out; none for the base branch */
	branch?: string;
	current: boolean;
	pr?: PullRequest;
	/** the branch as it is on the remote: what is above it isn't pushed */
	remote?: boolean;
}

/** The line across the graph where the review starts: the branch comparison is of what is above it. */
export interface ReviewDivider {
	/** the row it sits above; at the bottom without one */
	before?: string;
	label: string;
	/** where that is: the branch below, the merge base, a commit */
	detail: string;
	/** what the review starts from, as the Review view's header names it */
	from: string;
	/** moved off the merge base */
	set: boolean;
	/** the branch below in the stack, when the start isn't following it: it can be put back there */
	below?: string;
	/** the viewed commits right above it, which it can pass */
	fold?: { sha: string; count: number };
	/** it can move up a commit (there is one above it), and down one */
	up: boolean;
	down: boolean;
}

export interface GraphRow {
	/** the commit, or the uncommitted changes above HEAD */
	node: CommitNode | ComparisonNode;
	/** the commit; WORKING_TREE for the uncommitted changes */
	sha: string;
	/** the parents the graph draws lines to: none below a commit of the base branch */
	parents: string[];
	/** a commit of the base branch that the stack forks from: there for context, not a step */
	boundary: boolean;
	head: boolean;
	badges: GraphBadge[];
	/** said in place of the author */
	note?: string;
	/** a commit of the checked-out branch: it can be marked viewed */
	review?: {
		reviewed: boolean;
		/** below the review start */
		folded: boolean;
		/** viewed as another commit, and changed since */
		amended: boolean;
		/** some of its files are viewed, not all */
		partial: boolean;
		/** its files that are not viewed */
		left: number;
	};
}

export interface CommitGraph {
	/** newest first: children before their parents */
	rows: GraphRow[];
	/** which color a branch's tip starts */
	colors: Map<string, LaneColor>;
	/** what to say when there is no graph to draw */
	empty?: MessageNode[];
	/** said above the graph: the stack's branches it leaves out */
	notes?: MessageNode[];
	divider?: ReviewDivider;
	/** how far the review is: of the commits above the review start, those viewed, and those changed since */
	progress?: { viewed: number; total: number; changed: number };
	/** what is checked out, and its pull request */
	head?: { name: string; pr?: PullRequest };
}

/**
 * Commits view: every commit of the stack the current branch is in (of the branch alone, when
 * nothing is stacked), as a graph down to where it forks from the base branch.
 */
export async function commitGraph(ctx: RootContext): Promise<CommitGraph> {
	const { git, root, settings } = ctx;
	const colors = new Map<string, LaneColor>();
	const head = await headOf(ctx);
	if (!head) {
		return { rows: [], colors, empty: NO_COMMITS('commits') };
	}
	const base = await baseBranch(git, ctx.baseBranch);
	const fork = base && await mergeBase(git, base, head.sha);
	if (!base || !fork) {
		return { rows: [], colors, empty: NO_BASE('commits') };
	}
	const review = (await reviewOf(ctx, head, base, fork))?.state;
	const trunk = await trunkName(git, base);

	const badges = new Map<string, GraphBadge[]>();
	const badge = (sha: string, b: GraphBadge) => badges.set(sha, [...(badges.get(sha) ?? []), b]);
	const tips = new Set([head.sha]);
	colors.set(head.sha, 'ref');
	// the stack's branches, top first, with the commit each is at
	const stacked: { layer: StackLayer; sha: string }[] = [];
	if (head.branch && head.branch !== trunk) {
		const { layers } = await stackOf(ctx, head.branch, base, trunk);
		for (const layer of [...layers].reverse()) {
			const ref = layer.current ? head.branch : await branchRef(git, layer.branch);
			const sha = ref && await resolve(git, ref);
			if (!sha) {
				continue; // a pull request's branch that isn't fetched
			}
			tips.add(sha);
			stacked.push({ layer, sha });
		}
	} else if (head.branch) {
		badge(head.sha, { label: head.branch, color: 'ref', current: true });
	}

	const log = await graphLog(git, [...tips], base);
	// A branch the stack (its pull request, mostly) puts above HEAD that doesn't contain it, or
	// below HEAD that HEAD doesn't contain, wasn't restacked after a rebase: drawn, it is a
	// second history beside ours, with the rebased commits twice. It is left out, and said so.
	const parentsOf = new Map(log.filter((c) => !c.boundary).map((c) => [c.sha, c.parents]));
	const reach = (from: Iterable<string>) => {
		const seen = new Set<string>();
		const todo = [...from];
		for (let sha = todo.pop(); sha !== undefined; sha = todo.pop()) {
			if (!seen.has(sha)) {
				seen.add(sha);
				todo.push(...parentsOf.get(sha) ?? []);
			}
		}
		return seen;
	};
	const belowHead = reach([head.sha]);
	const currentDepth = stacked.find((s) => s.layer.current)?.layer.depth ?? 0;
	const apart = stacked.filter(({ layer, sha }) => !layer.current && (layer.depth > currentDepth ? !reach([sha]).has(head.sha) : !belowHead.has(sha)));
	const kept = stacked.filter((s) => !apart.includes(s));
	let rotating = 0;
	for (const { layer, sha } of kept) {
		const color: LaneColor = layer.current ? 'ref' : rotating++ % LANE_COLORS;
		if (!colors.has(sha)) {
			colors.set(sha, color);
		}
		badge(sha, { label: layer.branch, color, branch: layer.branch, current: layer.current, pr: layer.pr });
	}
	const drawn = apart.length ? reach([head.sha, ...kept.map((s) => s.sha)]) : undefined;
	const notes = apart.map(({ layer }) => message(`commits/apart:${layer.branch}`, `${layer.branch} needs restacking`, {
		description: layer.depth > currentDepth ? `it doesn't contain ${head.branch}: left out` : `${head.branch} isn't on it: left out`,
		icon: 'warning',
	}));

	const upstream = head.branch && await upstreamOf(git, head.branch);
	const upstreamSha = upstream && await resolve(git, upstream);
	if (upstream && upstreamSha) {
		badge(upstreamSha, { label: upstream, color: 'ref', current: false, remote: true });
	}

	const baseSha = await resolve(git, base);
	// a commit's files that are viewed: some of them is a commit half looked at
	const data = review && ctx.review?.(head.branch ?? 'HEAD');
	const changedPaths = review ? await pathsOf(git, review.commits) : undefined;
	const filesLeft = (sha: string) => {
		const paths = changedPaths?.get(sha) ?? [];
		const seen = data?.viewed[`commit:${review?.patchIds.get(sha)}`] ?? {};
		return { all: paths.length, left: paths.filter((p) => seen[p] === undefined).length };
	};
	// the commits of the branches left out go too, and so do the merge bases only they reach
	const shown = drawn ? log.filter((c) => drawn.has(c.sha)) : log;
	const rows: GraphRow[] = shown.map((logged) => {
		const { boundary, ...commit } = logged;
		if (boundary) {
			colors.set(commit.sha, 'base');
			if (commit.sha === baseSha) {
				badge(commit.sha, { label: base, color: 'base', current: false });
			}
		}
		return {
			node: { kind: 'commit', id: `commits/commit:${commit.sha}`, git, root, commit, cmp: commitComparison(commit) },
			sha: commit.sha, parents: boundary ? [] : commit.parents, boundary, head: commit.sha === head.sha,
			badges: badges.get(commit.sha) ?? [],
			note: boundary && commit.sha !== baseSha ? `merge base with ${base}` : undefined,
			review: review && !boundary && review.patchIds.has(commit.sha) ? (() => {
				const reviewed = review.reviewed.has(commit.sha);
				const { all, left } = filesLeft(commit.sha);
				return { reviewed, folded: review.folded.has(commit.sha), amended: review.amended.has(commit.sha), partial: !reviewed && left < all, left: reviewed ? 0 : left };
			})() : undefined,
		};
	});

	const uncommitted = settings.includeWorkingTree ? await uncommittedNode(git, root, head.sha, head.branch ?? short(head.sha), 'commits') : undefined;
	if (uncommitted) {
		// the newest step of the walk: right above the commit it sits on
		colors.set(WORKING_TREE, 'ref');
		const at = Math.max(rows.findIndex((r) => r.head), 0);
		rows.splice(at, 0, { node: uncommitted, sha: WORKING_TREE, parents: [head.sha], boundary: false, head: false, badges: [] });
	}
	const steps = rows.some((r) => !r.boundary);
	const at = review?.base ? review.commits.findIndex((c) => c.sha === review.base?.sha) : -1;
	const divider: ReviewDivider | undefined = review && review.commits.length > 0 ? {
		before: review.base?.sha ?? rows.find((r) => r.boundary)?.sha,
		label: 'Review starts here',
		detail: review.stackedOn ? `above ${review.stackedOn}, the branch below` : review.base ? `above ${short(review.base.sha)}` : `at the merge base with ${base}`,
		from: review.stackedOn ? `${review.stackedOn} (branch below)` : review.base ? `after ${short(review.base.sha)} ${review.base.subject}` : `${base} (merge base)`,
		set: review.base !== undefined,
		below: review.stackedOn ? undefined : review.below,
		fold: review.fold && { sha: review.fold.to.sha, count: review.fold.count },
		up: at + 1 < review.commits.length,
		down: at >= 0,
	} : undefined;
	const above = review?.commits.filter((c) => !review.folded.has(c.sha)) ?? [];
	const progress = review && above.length ? {
		viewed: above.filter((c) => review.reviewed.has(c.sha)).length, total: above.length, changed: above.filter((c) => review.amended.has(c.sha)).length,
	} : undefined;
	const pr = stacked.find((s) => s.layer.current)?.layer.pr;
	return { rows, colors, divider, progress, head: { name: head.name, pr }, notes: notes.length ? notes : undefined, empty: steps ? undefined : [message('commits/empty', `No commits since ${base}`, { icon: 'info' })] };
}

/** The graph's commits as the steps Next / Previous Commit walk through, in the configured order. */
export async function commitRoots(ctx: RootContext): Promise<Node[]> {
	const graph = await commitGraph(ctx);
	if (graph.empty) {
		return graph.empty;
	}
	const steps = graph.rows.filter((r) => !r.boundary).map((r) => r.node);
	return ctx.settings.commitsOrder === 'newestFirst' ? steps : steps.reverse();
}

/**
 * Stack view: every branch of the stack, the top first, with how far its review is. A branch that
 * isn't checked out opens to its changes against the branch below it.
 */
export async function stackRoots(ctx: RootContext): Promise<Node[]> {
	const { git, root } = ctx;
	const head = await headOf(ctx);
	if (!head) {
		return NO_COMMITS('stack');
	}
	if (!head.branch) {
		return [message('stack/detached', 'Detached HEAD: check out a branch to see its stack', { icon: 'info' })];
	}
	const trunkRef = await baseBranch(git, ctx.baseBranch);
	if (!trunkRef) {
		return NO_BASE('stack');
	}
	const trunk = await trunkName(git, trunkRef);
	if (head.branch === trunk) {
		return [message('stack/trunk', `On ${trunk}: nothing is stacked below it`, { icon: 'info' })];
	}

	const { layers, prs } = await stackOf(ctx, head.branch, trunkRef, trunk);
	const data = ctx.review?.(head.branch);

	const nodes: Node[] = [];
	for (const layer of [...layers].reverse()) {
		const id = `stack/${layer.branch}`;
		const ref = layer.current ? head.branch : await branchRef(git, layer.branch);
		const parentRef = layer.parent === trunk ? trunkRef : await branchRef(git, layer.parent);
		const sha = ref && await resolve(git, ref);
		const parentSha = parentRef && await resolve(git, parentRef);
		const fork = sha && parentSha && await mergeBase(git, parentSha, sha);
		if (!sha || !parentSha || !fork) {
			const missing = !sha ? layer.branch : !parentSha ? layer.parent : undefined;
			nodes.push(message(id, layer.branch, { description: missing ? `← ${layer.parent} · ${missing} isn't fetched` : `← ${layer.parent} · no common ancestor`, icon: 'warning' }));
			continue;
		}
		// The parent moved on (it was rebased or got new commits): the diff is still this
		// branch's own changes, but the branch needs restacking. Being behind the trunk is normal.
		const behindParent = layer.parent !== trunk && fork !== parentSha;
		// how far through the branch the review is, by its commits
		const commits = data ? await commitsBetween(git, fork, sha) : [];
		const viewed = data && commits.length ? `${await viewedCount(git, data, commits)} of ${commits.length} viewed` : undefined;
		const description = [layer.pr && `#${layer.pr.number}`, layer.pr?.draft && 'draft', behindParent && 'needs restack', layer.current && 'checked out', viewed].filter(Boolean).join(' · ') || undefined;
		const onDisk = layer.current && head.head === WORKING_TREE;
		const node: ComparisonNode = {
			// the branch checked out is This Branch's list: here it is only its place in the stack
			kind: 'comparison', id, git, root, scope: true, leaf: layer.current,
			icon: layer.current ? 'target' : 'git-branch',
			label: layer.branch,
			description,
			tooltip: [
				`${layer.branch} against ${layer.parent} (merge base ${short(fork)})`,
				layer.pr && `#${layer.pr.number} ${layer.pr.title}`,
				layer.source === 'git' ? 'Stacked according to git history' : 'Stacked according to its pull request',
				behindParent && `${layer.parent} has commits ${layer.branch} doesn't: restack it`,
				layer.current && 'Checked out: its files are under This Branch, and in the Review view to tick off',
			].filter(Boolean).join('\n'),
			// what the context menu offers: no checkout of the branch we're on
			contextValue: ['betterdiff.layer', layer.current && 'current', layer.pr?.url && 'pr'].filter(Boolean).join('.'),
			pr: layer.pr,
			branch: layer.branch,
			commits: { base: fork, head: sha },
			cmp: { base: fork, head: onDisk ? WORKING_TREE : sha, baseLabel: layer.parent, headLabel: onDisk ? 'working tree' : layer.branch },
		};
		nodes.push(node);
	}
	if (layers.length === 1 && !prs?.length) {
		nodes.push(message('stack/alone', 'No other branches in this stack', { icon: 'info' }));
	}
	return nodes;
}
