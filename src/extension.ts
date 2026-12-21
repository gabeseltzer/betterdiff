import * as path from 'node:path';
import * as vscode from 'vscode';
import { ContentProvider, SCHEME, emptyUri, revUri } from './content';
import { seedDemo } from './demo';
import { ThreeWayDecorator, lineHunks } from './threeWay';
import { DiffOpener, type ShowOptions, positionOf } from './diffOpener';
import { EditSaver, type SaveTo, type Saved } from './edit';
import { type PullRequest, openPullRequests } from './git/github';
import { tryRun } from './git/exec';
import { baseBranch, checkoutBranch, entryAt, sameOnDisk, short } from './git/model';
import { type RebaseStart, interactiveRebase } from './git/rebase';
import { LanguageForwarder } from './language/forward';
import type { MoveIndex } from './moves/annotate';
import { MoveDecorator } from './moves/decorator';
import { MovesService } from './moves/service';
import { type RepoRoot, Repositories, samePath } from './repo';
import { ReviewController } from './review/controller';
import { ReviewDecorator, type ReviewedLine, type ReviewedSides } from './review/decorator';
import { type SinceReviewed, blameLines, deletedLines, patchText, sinceReviewed } from './review/state';
import { ReviewStore } from './review/store';
import { type GitExtension, SelectionFollower } from './scm';
import { BRANCH_COMPARISON, type CommitNode, type ComparisonNode, type Direction, type FileNode, type Node, type Settings, childrenOf, stepOf } from './views/nodes';
import { GraphView, type ReviewOptions } from './views/graphView';
import { DiffTreeProvider, StatusDecorations } from './views/provider';
import { RepositoriesProvider, describeRoot, rootIcon } from './views/repositories';
import { type RootContext, branchRoots, commitGraph, commitRoots, stackRoots, thisBranchRoots } from './views/roots';

const PR_CACHE_MS = 5 * 60 * 1000;

const config = () => vscode.workspace.getConfiguration('betterdiff');

/** How the Review view lists the review, kept per workspace. */
const REVIEW_OPTIONS = 'betterdiff.review.options';

function settings(): Settings {
	const c = config();
	return {
		layout: c.get<Settings['layout']>('fileLayout', 'tree'),
		commitsOrder: c.get<Settings['commitsOrder']>('commits.order', 'oldestFirst'),
		includeWorkingTree: c.get('includeWorkingTree', true),
	};
}

export interface Api {
	/** for the integration tests */
	readonly views: Record<'review' | 'branch' | 'stack' | 'commits', DiffTreeProvider>;
	/** the Commits view: the stack's graph */
	readonly graph: GraphView;
	/** the Review view */
	readonly reviewView: GraphView;
	readonly opener: DiffOpener;
	readonly decorator: MoveDecorator;
	readonly review: ReviewController;
	readonly saver: EditSaver;
	readonly languages: LanguageForwarder;
	readonly reviewDecorator: ReviewDecorator;
	readonly repositories: Repositories;
	refresh(): Promise<void>;
}

export async function activate(context: vscode.ExtensionContext): Promise<Api> {
	const repos = new Repositories(context.workspaceState);
	const moves = new MovesService();
	const content = new ContentProvider((root) => repos.git(root));
	const decorator = new MoveDecorator();
	decorator.enabled = config().get('moves.enabled', true);

	const movesFor = async (owner: ComparisonNode | CommitNode): Promise<MoveIndex | undefined> => {
		const c = config();
		if (!c.get('moves.enabled', true)) {
			return undefined;
		}
		const index = await moves.get(repos.git(owner.root), owner.cmp.base, owner.cmp.head, {
			minLines: c.get('moves.minLines', 3),
			minAlnum: c.get('moves.minCharacters', 20),
			lookahead: c.get('moves.bridgeLines', 2),
		});
		owner.moves = index;
		return index;
	};
	// What is reviewed: kept per repository and branch in the workspace's state. A repository's
	// worktrees share it, so a branch's review is there in whichever of them it is checked out.
	let reviewChanged = () => { };
	const store = new ReviewStore(context.workspaceState, () => reviewChanged(), (root) => repos.home(root));
	const review = new ReviewController(store, () => rootContext());
	const reviewDecorator = new ReviewDecorator();
	const threeWayDecorator = new ThreeWayDecorator();
	context.subscriptions.push(threeWayDecorator);
	// the lines of a comparison's file that reviewed commits wrote (right) and deleted (left)
	const reviewedLines = async (node: FileNode): Promise<ReviewedSides> => {
		const { change, owner } = node;
		const sides: ReviewedSides = { left: [], right: [] };
		if (!config().get('review.dimViewed', true) || owner.kind !== 'comparison' || change.binary) {
			return sides;
		}
		const state = (await review.current())?.state;
		if (!state || state.reviewed.size === 0) {
			return sides;
		}
		const git = repos.git(owner.root);
		const commits = new Map(state.commits.map((c) => [c.sha, c]));
		const reviewed = (blamed: Map<number, string>): ReviewedLine[] => [...blamed].flatMap(([line, sha]) => {
			const commit = state.reviewed.has(sha) ? commits.get(sha) : undefined;
			return commit ? [{ line, commit: `${commit.short} ${commit.subject}` }] : [];
		});
		const [wrote, deleted] = await Promise.all([
			change.status === 'D' ? undefined : blameLines(git, owner.cmp.base, owner.cmp.head, change.path),
			change.status === 'A' || change.status === '?' ? undefined : deletedLines(git, owner.cmp.base, owner.cmp.head, change.oldPath ?? change.path, state.commits.map((c) => c.sha)),
		]);
		return { left: deleted ? reviewed(deleted) : [], right: wrote ? reviewed(wrote) : [] };
	};
	// A commit that was viewed and then amended: what the amend changed, file by file in one
	// multi-diff editor. The left side is the commit as it was viewed, carried onto the commit's
	// parent (so a rebase in between isn't in it), the right side the commit as it is; the message
	// comes first when it changed too. Where git can't carry it, each commit as its message and patch.
	const showChanged = async (sha: string) => {
		const at = await review.current();
		const commit = at?.state.commits.find((c) => c.sha === sha);
		const was = at?.state.amendedFrom.get(sha);
		if (!at || !commit || !was) {
			return void vscode.window.showInformationMessage('Nothing is recorded of this commit as it was viewed.');
		}
		const git = repos.git(at.root);
		const title = `Since viewed: ${commit.subject} (${short(was)} ↔ ${commit.short})`;
		const since = await sinceReviewed(git, was, commit);
		if (!since) {
			const [before, after] = await Promise.all([patchText(git, was), patchText(git, sha)]);
			if (before === undefined || after === undefined) {
				return void vscode.window.showInformationMessage(`The commit as it was viewed (${short(was)}) is no longer in the repository.`);
			}
			const left = content.blockUri(`${short(was)}.diff`, before);
			const right = content.blockUri(`${commit.short}.diff`, after);
			return void await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
		}
		const message = (rev: string) => tryRun(git, ['show', '-s', '--format=%B', rev, '--']).then((m) => m ?? '');
		const [oldMessage, newMessage] = await Promise.all([message(was), message(sha)]);
		const resources: [vscode.Uri, vscode.Uri, vscode.Uri][] = [];
		if (oldMessage !== newMessage) {
			const right = content.blockUri('COMMIT_EDITMSG', newMessage);
			resources.push([right, content.blockUri('COMMIT_EDITMSG', oldMessage), right]);
		}
		for (const change of since.files) {
			const before = change.oldPath ?? change.path;
			resources.push([
				vscode.Uri.file(path.join(at.root, change.path)),
				change.status === 'A' ? emptyUri(at.root, before, sha) : revUri(at.root, since.base, before, sha),
				change.status === 'D' ? emptyUri(at.root, change.path, since.base) : revUri(at.root, sha, change.path, since.base),
			]);
		}
		if (resources.length === 0) {
			return void vscode.window.showInformationMessage(`${commit.short} ${commit.subject} changes nothing that it didn't when it was viewed (as ${short(was)}).`);
		}
		await vscode.commands.executeCommand('vscode.changes', title, resources);
		const n = since.conflicts.length;
		if (n > 0) {
			void vscode.window.showInformationMessage(`${n === 1 ? '1 file' : `${n} files`} of the commit as it was viewed conflicted when carried onto its new parent: the left side has conflict markers there.`);
		}
	};
	const opener = new DiffOpener(content, decorator, movesFor, { decorator: reviewDecorator, lines: reviewedLines });
	opener.editable = config().get('edit.enabled', true);
	// A file at a commit that is the same as the file on disk has what a language's extension
	// knows of that file: as the side of the diff itself, or passed on to the commit's document.
	const sameFile = (root: string, rev: string, file: string) => sameOnDisk(repos.git(root), rev, file);
	const languages = new LanguageForwarder(context.storageUri ?? context.globalStorageUri, sameFile);
	const configureLanguages = () => {
		opener.onDisk = config().get('languageFeatures.fileOnDisk', true) ? sameFile : undefined;
		languages.enabled = config().get('languageFeatures.enabled', true);
		languages.highlightOnly = config().get<string[]>('languageFeatures.highlightOnly', []);
		languages.refresh();
	};
	configureLanguages();

	// open pull requests per repository, asked for at most every few minutes
	const prCache = new Map<string, { at: number; prs: Promise<PullRequest[] | undefined> }>();
	const pullRequests = (root: string) => {
		if (!config().get('stack.useGitHubCli', true)) {
			return Promise.resolve(undefined);
		}
		let hit = prCache.get(root);
		if (!hit || Date.now() - hit.at > PR_CACHE_MS) {
			hit = { at: Date.now(), prs: openPullRequests(root) };
			prCache.set(root, hit);
		}
		return hit.prs;
	};

	const rootContext = (): RootContext | undefined => {
		const git = repos.session();
		const root = repos.active;
		if (!git || !root) {
			return undefined;
		}
		const resource = vscode.Uri.file(root);
		return {
			git, root, settings: settings(),
			baseBranch: vscode.workspace.getConfiguration('betterdiff', resource).get('baseBranch', ''),
			pullRequests: () => pullRequests(root),
			review: (branch) => store.data(root, branch),
		};
	};
	const rootsWith = (build: (ctx: RootContext) => Promise<Node[]>) => async (): Promise<Node[]> => {
		const ctx = rootContext();
		return ctx ? build(ctx) : [];
	};
	const host = {
		settings, movesFor, conflictsInMergeEditor: () => config().get('conflicts.openIn', 'mergeEditor') === 'mergeEditor',
	};
	// what is ticked off: the Review view's lists, and the branches of the stack that aren't checked out
	const ticking = { ...host, viewedIn: (owner: ComparisonNode | CommitNode) => review.viewedIn(owner) };
	const providers = {
		// the branch since the review start: the Review view's list by file (it has no tree of its own)
		review: new DiffTreeProvider(rootsWith(async (ctx) => (await branchRoots(ctx, 'review')).filter((n) => n.id === BRANCH_COMPARISON)), ticking),
		branch: new DiffTreeProvider(rootsWith(thisBranchRoots), host),
		stack: new DiffTreeProvider(rootsWith(stackRoots), ticking),
		commits: new DiffTreeProvider(rootsWith(commitRoots), host),
	};
	const views = {
		branch: vscode.window.createTreeView('betterdiff.branch', { treeDataProvider: providers.branch, showCollapseAll: true }),
		stack: vscode.window.createTreeView('betterdiff.stack', { treeDataProvider: providers.stack, showCollapseAll: true, manageCheckboxStateManually: true }),
	};
	const repositories = new RepositoriesProvider(repos);
	const repositoriesView = vscode.window.createTreeView('betterdiff.repositories', { treeDataProvider: repositories });
	// The one the views show is the row selected, as in the Source Control view. Only while the
	// view is open: revealing a row would open it.
	const showActiveRepository = () => {
		const active = repos.entry(repos.active);
		if (active && repositoriesView.visible) {
			void Promise.resolve(repositoriesView.reveal(active, { select: true, focus: false })).catch(() => { });
		}
	};
	// a row of the Repositories view
	const onRoot = (run: (entry: RepoRoot) => unknown) => (entry?: Partial<RepoRoot>) => {
		const known = repos.entry(entry?.root);
		return known && run(known);
	};
	const openFolder = (forceNewWindow: boolean) => onRoot((entry) => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(entry.root), { forceNewWindow }));
	// a file's checkbox: viewed
	const checked = async (e: vscode.TreeCheckboxChangeEvent<Node>) => {
		for (const [node, state] of e.items) {
			if (node.kind === 'file') {
				await review.setViewed(node, state === vscode.TreeItemCheckboxState.Checked);
			}
		}
	};
	const describeBranch = () => {
		const name = repos.active && repos.entries.length > 1 ? path.basename(repos.active) : undefined;
		showActiveRepository();
		views.branch.description = name;
	};
	const viewKeys = Object.keys(providers) as (keyof typeof providers)[];
	// A node's id starts with the view it is in; the branch since the review start is the Review view's.
	const keyOf = (id: string | undefined) => (id === undefined ? undefined
		: id === BRANCH_COMPARISON || id.startsWith(BRANCH_COMPARISON + '/') ? 'review' as const
			: viewKeys.find((k) => id.startsWith(k + '/')));
	const reviewOptions = (): ReviewOptions => ({ group: 'commit', hideViewed: false, ...context.workspaceState.get<Partial<ReviewOptions>>(REVIEW_OPTIONS) });
	// The Commits and Review views are webviews. Their commits are the `commits` provider's nodes,
	// which Next / Previous walk like any other view's; the Review view's files, the `review` provider's.
	const graphHost = {
		graph: async () => {
			const ctx = rootContext();
			return ctx && commitGraph(ctx);
		},
		locate: async (id: string) => {
			const key = keyOf(id);
			return key && providers[key].locate(id);
		},
		settings,
		movesFor,
		open: (file: FileNode) => show(file, { preserveFocus: true }),
		review: {
			toggle: (sha: string) => review.setReviewed(sha),
			setViewed: (file: FileNode, viewed: boolean) => review.setViewed(file, viewed),
			viewedIn: (owner: ComparisonNode | CommitNode) => review.viewedIn(owner),
		},
		showChanged,
	};
	const graph = new GraphView(context.extensionUri, graphHost);
	const reviewView = new GraphView(context.extensionUri, {
		...graphHost,
		branch: async () => {
			const [node] = await providers.review.roots();
			return node?.kind === 'comparison' ? node : undefined;
		},
		order: () => config().get<Settings['commitsOrder']>('review.order', 'newestFirst'),
		left: async () => (await unviewedIn('commit') ?? await unviewedIn('file')) !== undefined,
		label: () => (repos.active && repos.entries.length > 1 ? path.basename(repos.active) : undefined),
		options: reviewOptions,
		setOptions: (change) => void context.workspaceState.update(REVIEW_OPTIONS, { ...reviewOptions(), ...change }),
	}, 'review');

	// The diffs a window had open when it was loaded again are tabs of ours with no file behind
	// them: each is given the file of a list that opens as that diff, so it is walked and ticked
	// from as before. The Review view's lists first: its files are the ones that are ticked.
	let adopting = false;
	/** the diffs no list has a file for (of a commit that is gone, say): not looked for again */
	const orphans = new Set<string>();
	const adoptRestored = async () => {
		const pending = () => opener.unlinked().filter(([l, r]) => !orphans.has(`${l.toString()}\n${r.toString()}`));
		if (adopting || pending().length === 0) {
			return;
		}
		adopting = true;
		try {
			const s = settings();
			const owners = (await Promise.all([providers.review, providers.commits, providers.stack, providers.branch].map((p) => p.roots().catch(() => []))))
				.flat().filter((n): n is ComparisonNode | CommitNode => n.kind === 'comparison' || n.kind === 'commit');
			for (const [left, right] of pending()) {
				const key = `${left.toString()}\n${right.toString()}`;
				const name = (right.scheme === 'file' ? vscode.workspace.asRelativePath(right, false) : right.path.slice(1)).replace(/\\/g, '/');
				for (const owner of owners) {
					// a commit's diff names the commit: the files of the others aren't asked for
					if (owner.kind === 'commit' && !key.includes(owner.commit.sha)) {
						continue;
					}
					await childrenOf(owner, s).catch(() => []);
					const file = owner.files?.find((f) => {
						if (!name.endsWith(f.change.path)) {
							return false;
						}
						const sides = opener.sides(f);
						return sides.left.toString() === left.toString() && sides.right.toString() === right.toString();
					});
					if (file) {
						opener.adopt(file, left, right);
						break;
					}
				}
				if (opener.unlinked().some(([l, r]) => `${l.toString()}\n${r.toString()}` === key)) {
					orphans.add(key);
				}
			}
		} finally {
			adopting = false;
		}
		await updateActive();
	};
	const refreshViews = () => {
		orphans.clear(); // the lists changed: one of them may have the file now
		void adoptRestored().catch(() => { });
		moves.forgetWorkingTree();
		for (const key of viewKeys) {
			providers[key].refresh();
		}
		graph.refresh();
		reviewView.refresh();
		repositories.refresh();
		describeBranch();
		// an amend since the last look keeps the files it left as they were reviewed viewed
		void review.carryAmended().catch(() => { });
	};
	reviewChanged = () => {
		refreshViews();
		opener.redecorate();
		void updateActive();
	};

	// Nodes are rebuilt on every refresh, so a diff opened earlier holds an old one: find it
	// again by its id, which starts with the view it is in.
	const current = async (node: Pick<FileNode, 'id'> | undefined) => {
		const key = keyOf(node?.id);
		const fresh = node && key ? await providers[key].locate(node.id) : undefined;
		return key && fresh ? { key, node: fresh } : undefined;
	};

	// A commit that changed since it was viewed can be shown against the commit as it was viewed:
	// the mode stays on from file to file, and applies wherever there is such a commit.
	let sinceMode = false;
	const sinceOf = async (node: FileNode) => {
		const { owner } = node;
		const was = owner.kind === 'commit' ? (await review.current())?.state.amendedFrom.get(owner.commit.sha) : undefined;
		return owner.kind === 'commit' && was ? sinceReviewed(repos.git(owner.root), was, owner.commit) : undefined;
	};
	const changedSince = (node: FileNode, since: SinceReviewed | undefined) => {
		const paths = [node.change.path, ...(node.change.oldPath ? [node.change.oldPath] : [])];
		return since !== undefined && (since.files.some((f) => paths.includes(f.path) || (f.oldPath !== undefined && paths.includes(f.oldPath))) || since.conflicts.some((p) => paths.includes(p)));
	};
	async function show(node: FileNode, options: ShowOptions = {}): Promise<void> {
		const since = sinceMode ? await sinceOf(node).catch(() => undefined) : undefined;
		// a file the commit has as it was viewed has nothing to show since: it opens as the commit's
		if (since && changedSince(node, since)) {
			const inBase = await entryAt(repos.git(node.owner.root), since.base, node.change.oldPath ?? node.change.path) !== undefined;
			await opener.showSince(node, since.base, inBase, options);
		} else {
			await opener.show(node, options);
		}
	}

	// What the diff in front is of, for the buttons on its title bar and the status bar: whether
	// its file is viewed, whether its commit changed since it was viewed, and how far the review is.
	const position = vscode.window.createStatusBarItem('betterdiff.position', vscode.StatusBarAlignment.Left, 0);
	position.name = 'Better Diff';
	position.command = 'betterdiff.review.focus';
	const setContext = (key: string, value: boolean) => void vscode.commands.executeCommand('setContext', key, value);
	let updating = 0;
	// The file a diff's tick goes to. The lists of This Branch are not ticked off, but All changes
	// is the review's own list by file while the review starts where the branch does: then it is
	// that file (the two open as the same diff). Otherwise none.
	const tickable = async (node: FileNode): Promise<FileNode | undefined> => {
		if (keyOf(node.id) !== 'branch') {
			return node;
		}
		const [root] = await providers.review.roots();
		const { owner } = node;
		if (owner.id !== 'branch/all' || root?.kind !== 'comparison' || root.cmp.base !== owner.cmp.base || root.cmp.head !== owner.cmp.head) {
			return undefined;
		}
		await childrenOf(root, settings());
		return root.files?.find((f) => f.change.path === node.change.path);
	};
	async function updateActive(): Promise<void> {
		const turn = ++updating;
		const fresh = (await current(opener.active()))?.node;
		const node = fresh?.kind === 'file' ? fresh : undefined;
		const ticked = node && await tickable(node).catch(() => undefined);
		const [viewed, state] = node ? await Promise.all([
			ticked ? review.viewedIn(ticked.owner).catch(() => new Set<string>()) : undefined, review.current().then((at) => at?.state, () => undefined),
		]) : [];
		const changed = node?.owner.kind === 'commit' && state?.amended.has(node.owner.commit.sha) === true;
		// the file itself is another than it was viewed as, not only its commit
		const fileChanged = node && changed ? changedSince(node, await sinceOf(node).catch(() => undefined)) : false;
		if (turn !== updating) {
			return; // a newer one is on its way
		}
		setContext('betterdiff.activeReviewable', ticked !== undefined);
		setContext('betterdiff.activeViewed', ticked !== undefined && viewed?.has(ticked.change.path) === true);
		setContext('betterdiff.activeChanged', changed);
		setContext('betterdiff.activeFileChanged', fileChanged);
		setContext('betterdiff.sinceViewed', sinceMode && fileChanged);
		if (!node) {
			position.hide();
			return;
		}
		const at = positionOf(node);
		const above = state?.commits.filter((c) => !state.folded.has(c.sha)) ?? [];
		position.text = [
			`$(diff) ${at ? `file ${at.at} of ${at.of}` : path.basename(node.change.path)}`,
			above.length > 0 && `${above.filter((c) => state?.reviewed.has(c.sha)).length} of ${above.length} commits viewed`,
		].filter(Boolean).join(' · ');
		position.tooltip = 'Better Diff: where the diff in front is in its list, and how far the review of the branch is. Click for the Review view.';
		position.show();
	}

	// The row of a file whose diff is in front is the one selected in the view it was opened from:
	// when it is opened, when its tab is come back to, and when the view comes into sight.
	const selectRow = async (node: FileNode | undefined) => {
		const at = await current(node);
		if (node && (at?.key === 'commits' || at?.key === 'review')) {
			// a commit's file is a row of the graph and of the review by commit
			if (at.key === 'commits') {
				graph.select(node);
			}
			reviewView.select(node);
		} else if (at && at.key !== 'commits' && at.key !== 'review' && views[at.key].visible) {
			await Promise.resolve(views[at.key].reveal(at.node, { select: true, focus: false })).catch(() => { });
		}
	};
	const selectActive = () => void selectRow(opener.active()).catch(() => { });
	graph.onShown = selectActive;
	reviewView.onShown = selectActive;

	const open = async (node: FileNode, announceStep: boolean) => {
		await show(node);
		await selectRow(node);
		const step = announceStep ? stepOf(node) : undefined;
		if (step) {
			vscode.window.setStatusBarMessage(step.kind === 'commit' ? `$(git-commit) ${step.commit.short} ${step.commit.subject}` : `$(edit) ${step.label}`, 5000);
		}
	};

	// An edit of a commit's file was saved. A commit that was written has another id: the diff
	// moves on to the same file in the commit that has the edit now (the amended commit, or the
	// fixup). The document that was edited is read again either way: it is named for the commit
	// it was opened at, which doesn't have the edit.
	const afterSave = async ({ uri, rewrite }: Saved) => {
		const node = opener.shownAs(uri);
		if (rewrite) {
			// don't wait for the watcher on HEAD
			repos.invalidate();
		}
		if (rewrite?.amended) {
			// the review of the commit goes on: the files the amend didn't change stay viewed
			await review.carryRewritten(rewrite.amended, rewrite.commit).catch(() => { });
		}
		if (rewrite && node) {
			const { owner } = node;
			const id = owner.kind === 'commit' ? node.id.replace(`commit:${owner.commit.sha}`, `commit:${rewrite.commit}`) : node.id;
			const fresh = await current({ id });
			if (fresh?.node.kind === 'file' && opener.sides(fresh.node).right.toString() !== uri.toString()) {
				await open(fresh.node, false);
				const stale = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === uri.toString());
				await Promise.resolve(vscode.window.tabGroups.close(stale)).catch(() => { });
			}
		}
		content.reload(uri);
	};
	const saver = new EditSaver(content, (root) => repos.git(root), () => config().get<'ask' | SaveTo>('edit.saveTo', 'ask'), (saved) => void afterSave(saved));

	// Next / Previous: from the diff in front, in the view it was opened from.
	const move = async (dir: Direction, byCommit: boolean) => {
		const from = await current(opener.active());
		const step = stepOf(from?.node);
		let next: FileNode | undefined;
		if (byCommit && !step && dir === -1) {
			next = undefined; // not in a commit yet: none is before it
		} else if (byCommit && !step) {
			// not in a commit yet: start the walk. From the Review view, where the review is; else at the stack's first commit
			next = (reviewView.visible ? await unviewedIn('commit') : undefined) ?? await providers.commits.firstFile();
		} else if (from) {
			next = byCommit ? await providers[from.key].nextStep(from.node, dir) : await providers[from.key].nextFile(from.node, dir);
		}
		// From the Review view the walk is of the review: it ends where the commits it lists do.
		if (byCommit && next && from?.key === 'commits' && reviewView.visible && await inReview(step) && !await inReview(stepOf(next))) {
			vscode.window.setStatusBarMessage(dir === 1 ? 'Last commit of the review' : 'First commit of the review', 3000);
			return;
		}
		if (!next) {
			vscode.window.setStatusBarMessage(byCommit ? (dir === 1 ? 'No next commit' : 'No previous commit') : (dir === 1 ? 'Last file' : 'First file'), 3000);
			return;
		}
		// say so when this lands in another commit
		await open(next, stepOf(next) !== step);
	};

	// A commit the review lists: of the checked-out branch, above the review start.
	async function inReview(step: ReturnType<typeof stepOf>): Promise<boolean> {
		if (step?.kind !== 'commit') {
			return step !== undefined;
		}
		const state = (await review.current())?.state;
		return state?.patchIds.has(step.commit.sha) === true && !state.folded.has(step.commit.sha);
	}
	// The file of the diff in front is viewed: on to the next one. In a list of commits the last
	// file of a commit leads to the next commit's first, and the commit is then viewed too. The
	// review's last commit is where it ends: the walk doesn't go on into the branch above.
	const markViewed = async (viewed: boolean, thenNext: boolean) => {
		const from = await current(opener.active());
		if (from?.node.kind !== 'file') {
			return;
		}
		const ticked = await tickable(from.node);
		if (!ticked) {
			vscode.window.setStatusBarMessage(`${from.node.owner.kind === 'comparison' ? from.node.owner.label : 'This list'} is not ticked off: the Review view is`, 4000);
			return;
		}
		// where the walk goes next, asked before the tick: the tick draws the lists again, and this file's node is then of the old ones
		const next = thenNext && from.key === 'commits' ? await providers.commits.nextFile(from.node, 1) : undefined;
		const last = next !== undefined && await inReview(stepOf(from.node)) && !await inReview(stepOf(next));
		await review.setViewed(ticked, viewed);
		if (thenNext) {
			if (last) {
				vscode.window.setStatusBarMessage('Last file of the review', 3000);
			} else {
				await move(1, false);
			}
		}
		await updateActive();
	};
	const setSinceMode = async (on: boolean) => {
		sinceMode = on;
		const from = await current(opener.active());
		if (from?.node.kind === 'file') {
			await show(from.node);
		}
		await updateActive();
	};

	// Next / Previous Commit That Changed This File: the same file, one commit of the branch on.
	// From the newest of them, forwards, back to the branch comparison; commits below the
	// review start are passed over.
	const moveInFile = async (dir: Direction) => {
		const from = await current(opener.active());
		if (from?.node.kind !== 'file') {
			return;
		}
		const { path: file, oldPath } = from.node.change;
		const order = settings().commitsOrder;
		const commits = (await providers.commits.roots()).filter((n): n is CommitNode => n.kind === 'commit');
		const folded = (await review.current())?.state.folded;
		const touching: FileNode[] = [];
		for (const commit of order === 'newestFirst' ? [...commits].reverse() : commits) {
			if (folded?.has(commit.commit.sha)) {
				continue;
			}
			await childrenOf(commit, settings());
			const hit = commit.files?.find(({ change }) => change.path === file || change.oldPath === file || (oldPath !== undefined && change.path === oldPath));
			if (hit) {
				touching.push(hit);
			}
		}
		const step = stepOf(from.node);
		const at = step?.kind === 'commit' ? touching.findIndex((f) => f.owner.kind === 'commit' && f.owner.commit.sha === step.commit.sha) : touching.length;
		let next: FileNode | undefined;
		if (dir === -1) {
			next = at === -1 ? undefined : touching[at - 1];
		} else if (at !== -1 && at + 1 < touching.length) {
			next = touching[at + 1];
		} else if (at === touching.length - 1) {
			const final = await providers.review.locate(`${BRANCH_COMPARISON}/file:${file}`);
			next = final?.kind === 'file' ? final : undefined;
		}
		if (!next) {
			vscode.window.setStatusBarMessage(dir === 1 ? 'No later commit changed this file' : 'No earlier commit changed this file', 3000);
			return;
		}
		await open(next, true);
	};

	// A review command's commit: a tree node, what the graph's context menu passes ({ sha }), or
	// the commit the diff in front is of.
	const shaOf = (arg?: Partial<CommitNode> & { sha?: string }) => {
		const step = stepOf(opener.active());
		return arg?.commit?.sha ?? arg?.sha ?? (step?.kind === 'commit' ? step.commit.sha : undefined);
	};
	const onCommit = (run: (sha: string) => Promise<void>) => async (arg?: Partial<CommitNode> & { sha?: string }) => {
		const sha = shaOf(arg);
		if (sha) {
			await run(sha);
		} else {
			vscode.window.setStatusBarMessage('Open a commit\'s diff, or use the commit\'s row in the Review view', 4000);
		}
	};

	// An interactive rebase of what is checked out, from a commit's row in the Commits view. It
	// runs in a terminal: git's editor for the todo list, and a conflict, are a person's to answer.
	const rebase = onCommit(async (sha) => {
		const root = repos.active;
		if (!root) {
			return;
		}
		const plan = await interactiveRebase(repos.git(root), sha, {
			start: config().get<RebaseStart>('rebase.start', 'beforeCommit'), autosquash: config().get('rebase.autosquash', false),
		});
		if (typeof plan === 'string') {
			void vscode.window.showWarningMessage(`Can't start an interactive rebase: ${plan}`);
			return;
		}
		const terminal = vscode.window.createTerminal({ name: 'Interactive Rebase', cwd: root, iconPath: new vscode.ThemeIcon('git-commit') });
		terminal.show();
		terminal.sendText(`git ${plan.args.join(' ')}`);
	});

	// The first file that isn't viewed yet: by commit in the order they are walked (the commits
	// above the review start), or of the branch's files.
	async function unviewedIn(group: ReviewOptions['group']): Promise<FileNode | undefined> {
		const s = settings();
		const unviewed = async (owner: ComparisonNode | CommitNode) => {
			await childrenOf(owner, s);
			const viewed = await review.viewedIn(owner).catch(() => new Set<string>());
			return owner.files?.find((f) => !viewed.has(f.change.path));
		};
		if (group === 'file') {
			const [node] = await providers.review.roots();
			return node?.kind === 'comparison' ? unviewed(node) : undefined;
		}
		const state = (await review.current())?.state;
		for (const step of await providers.commits.roots()) {
			const inReview = step.kind === 'commit' ? state?.patchIds.has(step.commit.sha) === true && !state.folded.has(step.commit.sha) && !state.reviewed.has(step.commit.sha)
				: step.kind === 'comparison';
			const file = inReview && (step.kind === 'commit' || step.kind === 'comparison') ? await unviewed(step) : undefined;
			if (file) {
				return file;
			}
		}
		return undefined;
	}
	// In the list the Review view shows; with all of that viewed, in the other one (a file with
	// uncommitted changes is no commit's; a commit that a later one undid is no file's).
	const continueReview = async () => {
		const { group } = reviewOptions();
		const next = await unviewedIn(group) ?? await unviewedIn(group === 'file' ? 'commit' : 'file');
		if (next) {
			await open(next, true);
		} else {
			vscode.window.setStatusBarMessage('Nothing left to view', 3000);
		}
	};

	// Where the review starts: the branch below in the stack, the merge base, past the viewed
	// commits right above it, or after any commit of the branch.
	const setStart = async () => {
		const at = await review.current();
		if (!at) {
			return void vscode.window.showInformationMessage('There is no review to start: check out a branch that has a base branch.');
		}
		const { state } = at;
		type Pick = vscode.QuickPickItem & { run?: () => Promise<unknown> };
		const below = state.stackedOn ?? state.below;
		const ctx = rootContext();
		const base = (ctx && await baseBranch(ctx.git, ctx.baseBranch).catch(() => undefined)) || 'the base branch';
		const all = state.commits.length;
		const commits = (n: number) => (n === 1 ? '1 commit' : `${n} commits`);
		const now = (on: boolean) => (on ? '$(check) ' : '');
		const atBase = !state.base;
		// Each choice says what the review is then of: that is what picking a start decides.
		const items: Pick[] = [
			...(below ? [{
				label: `${now(state.stackedOn !== undefined)}$(layers) ${below} (branch below)`,
				description: state.stackedOn ? `${commits(all - state.folded.size)} to review` : undefined,
				detail: `Review only this branch's own commits: the ones on top of ${below}. Follows ${below} as it changes.`,
				run: () => review.resetBase('default'),
			}] : []),
			{
				label: `${now(atBase)}$(git-merge) ${base} (merge base)`,
				description: `${commits(all)} to review`,
				detail: below ? `Review everything since ${base}, the commits of the branches below included.` : `Review every commit of the branch: all it changed since it forked from ${base}.`,
				run: () => review.resetBase(),
			},
			...(state.fold ? [{
				label: `$(check-all) After the ${state.fold.count === 1 ? 'commit' : `${state.fold.count} commits`} already viewed`,
				description: `${state.fold.to.short} ${state.fold.to.subject}`,
				detail: 'Leave out the viewed commits right above the start, so the list by file shows only what is left.',
				run: () => review.fold(),
			}] : []),
			{ label: 'After a commit: leave it and the ones before it out', kind: vscode.QuickPickItemKind.Separator },
			...state.commits.map((c, i): Pick => ({
				label: `${now(state.base?.sha === c.sha && !state.stackedOn)}$(git-commit) ${c.subject}`,
				description: `${c.short} · ${all - i - 1 === 0 ? 'nothing' : commits(all - i - 1)} to review`,
				run: () => review.setBase(c.sha),
			})).reverse(),
		];
		const picked = await vscode.window.showQuickPick(items, {
			title: 'Review from…',
			placeHolder: 'Where the review starts. Commits before it are left out of the review; the list by file shows the changes since it.',
			matchOnDescription: true,
		});
		await picked?.run?.();
	};

	// Where the review ends: the files as they are on disk, or the last commit.
	const setEnd = async () => {
		const on = settings().includeWorkingTree;
		const head = (await review.current().catch(() => undefined))?.state.commits.at(-1)?.short;
		type Pick = vscode.QuickPickItem & { value: boolean };
		const items: Pick[] = [
			{ label: `${on ? '$(check) ' : ''}$(edit) Working tree`, description: 'the files on disk', detail: 'Uncommitted changes are part of the review, and the right side of a diff is the file itself: it can be edited.', value: true },
			{ label: `${on ? '' : '$(check) '}$(git-commit) Last commit`, description: head, detail: 'Only what is committed. Uncommitted changes are left out.', value: false },
		];
		const picked = await vscode.window.showQuickPick(items, { title: 'Review to…', placeHolder: 'Where the review ends. This is the same setting as Toggle Uncommitted Changes: it goes for every view.' });
		if (picked && picked.value !== on) {
			await config().update('includeWorkingTree', picked.value, vscode.ConfigurationTarget.Global);
		}
	};

	const toggle = async (key: string, values: [unknown, unknown]) => {
		const c = config();
		await c.update(key, c.get(key) === values[0] ? values[1] : values[0], vscode.ConfigurationTarget.Global);
	};

	// the tabs of a window that was loaded again: at once, and as they are restored
	void adoptRestored().catch(() => { });
	context.subscriptions.push(
		vscode.window.tabGroups.onDidChangeTabs(() => void adoptRestored().catch(() => { })),
		repos, decorator, reviewDecorator, opener, saver, languages, ...Object.values(views), repositoriesView, position,
		opener.onDidChangeActive(() => void updateActive()),
		vscode.commands.registerCommand('betterdiff.save', () => saver.saveActive()),
		repositoriesView.onDidChangeVisibility(showActiveRepository),
		vscode.commands.registerCommand('betterdiff.worktree.open', openFolder(false)),
		vscode.commands.registerCommand('betterdiff.worktree.openInNewWindow', openFolder(true)),
		vscode.commands.registerCommand('betterdiff.worktree.copyBranchName', onRoot((entry) => entry.branch && vscode.env.clipboard.writeText(entry.branch))),
		vscode.commands.registerCommand('betterdiff.worktree.copyCommitHash', onRoot((entry) => entry.head && vscode.env.clipboard.writeText(entry.head))),
		vscode.commands.registerCommand('betterdiff.worktree.copyPath', onRoot((entry) => vscode.env.clipboard.writeText(entry.root))),
		opener.onDidChangeActive(selectActive),
		views.branch.onDidChangeVisibility((v) => v.visible && selectActive()),
		views.stack.onDidChangeVisibility((v) => v.visible && selectActive()),
		views.stack.onDidChangeCheckboxState(checked),
		vscode.window.registerWebviewViewProvider('betterdiff.commits', graph),
		vscode.window.registerWebviewViewProvider('betterdiff.review', reviewView),
		vscode.workspace.registerFileSystemProvider(SCHEME, content, { isCaseSensitive: true }), content,
		vscode.window.registerFileDecorationProvider(new StatusDecorations()),
		repos.onDidChange(refreshViews),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('betterdiff')) {
				decorator.enabled = config().get('moves.enabled', true);
				opener.editable = config().get('edit.enabled', true);
				configureLanguages();
				refreshViews();
				opener.redecorate();
			}
		}),

		vscode.commands.registerCommand('betterdiff.refresh', async () => {
			prCache.clear();
			await repos.discover();
		}),
		vscode.commands.registerCommand('betterdiff.openFile', (node: FileNode) => show(node, { preserveFocus: true })),
		// From a file's row, or (from the button on a diff, which passes the editor's document) for
		// the diff in front: the file as it is on disk, at the line the cursor is on.
		vscode.commands.registerCommand('betterdiff.openWorkingFile', async (arg?: FileNode | vscode.Uri) => {
			const fromRow = arg && !(arg instanceof vscode.Uri) && arg.kind === 'file' ? arg : undefined;
			const node = fromRow ?? opener.active();
			if (!node) {
				return;
			}
			const { change, owner } = node;
			const file = vscode.Uri.file(path.join(owner.root, change.path));
			if (!await vscode.workspace.fs.stat(file).then(() => true, () => false)) {
				return void vscode.window.showInformationMessage(`${change.path} is not in the working tree.`);
			}
			// only the right side's lines are (about) the file's
			const editor = vscode.window.activeTextEditor;
			const onRight = !fromRow && editor?.document.uri.toString() === opener.sides(node).right.toString();
			await vscode.window.showTextDocument(file, { preview: !onRight, selection: onRight ? editor.selection : undefined });
		}),
		vscode.commands.registerCommand('betterdiff.openMergeEditor', async (node?: FileNode) => {
			if (node?.kind === 'file' && !await opener.merge(node)) {
				void vscode.window.showInformationMessage(`${node.change.path} can't be shown in the merge editor: it is not a text file in the working tree of a rebased or merged branch.`);
			}
		}),
		vscode.commands.registerCommand('betterdiff.nextFile', () => move(1, false)),
		vscode.commands.registerCommand('betterdiff.previousFile', () => move(-1, false)),
		vscode.commands.registerCommand('betterdiff.nextCommit', () => move(1, true)),
		vscode.commands.registerCommand('betterdiff.previousCommit', () => move(-1, true)),
		vscode.commands.registerCommand('betterdiff.previousFileCommit', () => moveInFile(-1)),
		vscode.commands.registerCommand('betterdiff.nextFileCommit', () => moveInFile(1)),
		vscode.commands.registerCommand('betterdiff.review.toggleViewed', onCommit((sha) => review.setReviewed(sha))),
		vscode.commands.registerCommand('betterdiff.review.startAfter', onCommit((sha) => review.setBase(sha))),
		vscode.commands.registerCommand('betterdiff.review.viewAndStartAfter', onCommit((sha) => review.setBase(sha, true))),
		vscode.commands.registerCommand('betterdiff.review.skipViewed', async () => {
			if (!await review.fold()) {
				vscode.window.setStatusBarMessage('No viewed commits right above the review start', 3000);
			}
		}),
		vscode.commands.registerCommand('betterdiff.review.moveStartUp', async () => {
			if (!await review.moveBase(1)) {
				vscode.window.setStatusBarMessage('The review start is above the branch\'s last commit', 3000);
			}
		}),
		vscode.commands.registerCommand('betterdiff.review.moveStartDown', async () => {
			if (!await review.moveBase(-1)) {
				vscode.window.setStatusBarMessage('The review start is at the merge base', 3000);
			}
		}),
		vscode.commands.registerCommand('betterdiff.review.resetStart', () => review.resetBase()),
		vscode.commands.registerCommand('betterdiff.review.startAtBranchBelow', async () => {
			if (await review.canFollowStack()) {
				await review.resetBase('default');
			} else {
				const state = (await review.current())?.state;
				vscode.window.setStatusBarMessage(state?.stackedOn ? `The review already starts at ${state.stackedOn}, the branch below` : 'No branch below this one in a stack', 3000);
			}
		}),
		vscode.commands.registerCommand('betterdiff.review.showChanged', onCommit(showChanged)),
		vscode.commands.registerCommand('betterdiff.review.setStart', setStart),
		vscode.commands.registerCommand('betterdiff.review.continue', continueReview),
		vscode.commands.registerCommand('betterdiff.review.viewedNext', () => markViewed(true, true)),
		vscode.commands.registerCommand('betterdiff.review.unmarkViewed', () => markViewed(false, false)),
		vscode.commands.registerCommand('betterdiff.review.sinceViewed', () => setSinceMode(true)),
		vscode.commands.registerCommand('betterdiff.review.wholeCommit', () => setSinceMode(false)),
		vscode.commands.registerCommand('betterdiff.review.threeWay', async () => {
			const node = (await current(opener.active()))?.node;
			const since = node?.kind === 'file' ? await sinceOf(node).catch(() => undefined) : undefined;
			if (node?.kind !== 'file' || !since) {
				return void vscode.window.showInformationMessage('The diff in front is not of a commit that changed since it was viewed.');
			}
			if (node.change.binary) {
				return void vscode.window.showInformationMessage(`${node.change.path} is not a text file.`);
			}
			if (!changedSince(node, since)) {
				return void vscode.window.showInformationMessage(`${node.change.path} is as it was when its commit was viewed.`);
			}
			const inBase = await entryAt(repos.git(node.owner.root), since.base, node.change.oldPath ?? node.change.path) !== undefined;
			const { viewed, now } = await opener.threeWay(node, since.base, inBase);
			// what changed since, marked as a diff marks it: the merge editor only frames it
			const { change, owner } = node;
			const hunks = inBase && change.status !== 'D' ? await lineHunks(repos.git(owner.root), `${since.base}:${change.oldPath ?? change.path}`, `${owner.cmp.head}:${change.path}`) : [];
			await threeWayDecorator.register(viewed, now, hunks);
		}),
		// one command per title: the menu shows the one `betterdiff.rebase.start` is set to
		vscode.commands.registerCommand('betterdiff.rebase.beforeCommit', rebase),
		vscode.commands.registerCommand('betterdiff.rebase.atCommit', rebase),
		vscode.commands.registerCommand('betterdiff.toggleFileLayout', () => toggle('fileLayout', ['tree', 'list'])),
		vscode.commands.registerCommand('betterdiff.review.setEnd', setEnd),
		vscode.commands.registerCommand('betterdiff.toggleWorkingTree', () => toggle('includeWorkingTree', [true, false])),
		vscode.commands.registerCommand('betterdiff.toggleConflictView', () => toggle('conflicts.openIn', ['mergeEditor', 'diff'])),
		vscode.commands.registerCommand('betterdiff.toggleMoves',() => toggle('moves.enabled', [true, false])),
		vscode.commands.registerCommand('betterdiff.goToMove', (...args: unknown[]) => opener.goToMove(...args)),
		vscode.commands.registerCommand('betterdiff.compareMove', (...args: unknown[]) => opener.compareMove(...args)),
		// These take a tree node, or what the graph's context menu passes: { sha, branch, prUrl }.
		vscode.commands.registerCommand('betterdiff.copySha', (node?: Partial<CommitNode> & { sha?: string }) => {
			const sha = node?.commit?.sha ?? node?.sha;
			return sha && vscode.env.clipboard.writeText(sha);
		}),
		vscode.commands.registerCommand('betterdiff.openPullRequest', (node?: Partial<ComparisonNode> & { prUrl?: string }) => {
			const url = node?.pr?.url ?? node?.prUrl;
			if (url) {
				void vscode.env.openExternal(vscode.Uri.parse(url));
			}
		}),
		vscode.commands.registerCommand('betterdiff.checkoutBranch', async (node?: Partial<ComparisonNode>) => {
			const root = node?.root ?? repos.active;
			if (!node?.branch || !root) {
				return;
			}
			try {
				await checkoutBranch(repos.git(root), node.branch);
			} catch (e) {
				void vscode.window.showErrorMessage(`Couldn't check out ${node.branch}: ${e instanceof Error ? e.message : String(e)}`);
			}
			// don't wait for the watcher on HEAD
			repos.invalidate();
		}),
		// From a row of the Repositories view (its root), or to pick one.
		vscode.commands.registerCommand('betterdiff.selectRepository', async (root?: string) => {
			if (typeof root !== 'string') {
				const items = repos.entries.map((entry) => ({
					label: `$(${rootIcon(entry)}) ${path.basename(entry.root)}`,
					description: [describeRoot(entry, true), repos.active && samePath(entry.root, repos.active) ? 'shown' : undefined].filter(Boolean).join(' · '),
					detail: entry.root, root: entry.root,
				}));
				root = (await vscode.window.showQuickPick(items, { placeHolder: 'Repository or worktree to show in Better Diff', matchOnDescription: true, matchOnDetail: true }))?.root;
			}
			if (root && repos.entry(root)) {
				await repos.select(root);
			}
		}),
		vscode.commands.registerCommand('betterdiff.setBaseBranch', async () => {
			const git = repos.session();
			if (!git || !repos.active) {
				return;
			}
			const refs = (await tryRun(git, ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/remotes', 'refs/heads']) ?? '')
				.split('\n').map((r) => r.trim()).filter((r) => r && !r.endsWith('/HEAD'));
			const detect = { label: '$(sparkle) Detect', description: "the remote's default branch, then origin/master, origin/main, master, main", ref: '' };
			const picked = await vscode.window.showQuickPick([detect, ...refs.map((ref) => ({ label: ref, description: '', ref }))], { placeHolder: 'Branch to compare the current branch with (at their merge base)' });
			if (picked) {
				const scoped = vscode.workspace.getConfiguration('betterdiff', vscode.Uri.file(repos.active));
				await scoped.update('baseBranch', picked.ref || undefined, vscode.ConfigurationTarget.Workspace);
			}
		}),
	);

	await repos.discover();
	// a repository of scripts/demo-repo.mjs has its commits viewed as they were before its rebase
	if (context.extensionMode === vscode.ExtensionMode.Development && process.env.BETTERDIFF_DEMO && repos.active) {
		await seedDemo(repos.active, repos.git(repos.active), store, context.workspaceState).then((seeded) => {
			if (seeded) {
				void vscode.commands.executeCommand('betterdiff.review.focus');
			}
		}, () => { });
	}
	followSourceControl(context, repos);
	return { views: providers, graph, reviewView, opener, decorator, review, saver, languages, reviewDecorator, repositories: repos, refresh: () => repos.discover() };
}

/**
 * The repository or worktree selected alone in the Source Control view becomes the one shown
 * here. Not the other way round: VS Code has nothing for an extension to select one with.
 */
function followSourceControl(context: vscode.ExtensionContext, repos: Repositories): void {
	const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
	if (!extension) {
		return;
	}
	const follow = async (root: string) => {
		if (!config().get('followSourceControl', true)) {
			return;
		}
		if (!repos.entry(root)) {
			// a worktree made a moment ago
			await repos.discover();
		}
		const entry = repos.entry(root);
		if (entry && !(repos.active && samePath(entry.root, repos.active))) {
			await repos.select(entry.root);
		}
	};
	let follower: SelectionFollower | undefined;
	context.subscriptions.push({ dispose: () => follower?.dispose() });
	void Promise.resolve(extension.activate()).then((git) => {
		const attach = (enabled: boolean) => {
			follower?.dispose();
			follower = enabled ? new SelectionFollower(git.getAPI(1), (root) => void follow(root)) : undefined;
		};
		attach(git.enabled);
		context.subscriptions.push(git.onDidChangeEnablement(attach));
	}, () => { /* no git extension to follow */ });
}

export function deactivate(): void { }
