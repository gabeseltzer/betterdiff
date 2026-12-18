import * as path from 'node:path';
import * as vscode from 'vscode';
import { ContentProvider, SCHEME, emptyUri, revUri } from './content';
import { DiffOpener, type ShowOptions, positionOf } from './diffOpener';
import { EditSaver, type SaveTo, type Saved } from './edit';
import { type PullRequest, openPullRequests } from './git/github';
import { tryRun } from './git/exec';
import { checkoutBranch, entryAt, sameOnDisk, short } from './git/model';
import { type RebaseStart, interactiveRebase } from './git/rebase';
import { LanguageForwarder } from './language/forward';
import type { MoveIndex } from './moves/annotate';
import { MoveDecorator } from './moves/decorator';
import { MovesService } from './moves/service';
import { type RepoRoot, Repositories, samePath } from './repo';
import { ReviewController } from './review/controller';
import { ReviewDecorator, type ReviewedLine, type ReviewedSides } from './review/decorator';
import { blameLines, deletedLines, patchText, sinceReviewed } from './review/state';
import { ReviewStore } from './review/store';
import { type GitExtension, SelectionFollower } from './scm';
import { BRANCH_COMPARISON, type CommitNode, type ComparisonNode, type Direction, type FileNode, type Node, type Settings, childrenOf, stepOf } from './views/nodes';
import { GraphView } from './views/graphView';
import { DiffTreeProvider, StatusDecorations } from './views/provider';
import { RepositoriesProvider, describeRoot, rootIcon } from './views/repositories';
import { type RootContext, branchRoots, commitGraph, commitRoots, stackRoots } from './views/roots';

const PR_CACHE_MS = 5 * 60 * 1000;

const config = () => vscode.workspace.getConfiguration('betterdiff');

/** The commit open in the Commits view, which the Branch view's comparison follows. */
let picked: { label: string; paths: Set<string> } | undefined;

const scopeFiles = () => config().get<'filter' | 'dim' | 'off'>('review.scopeFiles', 'filter');

function settings(): Settings {
	const c = config();
	return {
		layout: c.get<Settings['layout']>('fileLayout', 'tree'),
		commitsOrder: c.get<Settings['commitsOrder']>('commits.order', 'oldestFirst'),
		includeWorkingTree: c.get('includeWorkingTree', true),
		scopeFilter: scopeFiles() === 'filter' ? picked?.paths : undefined,
		scope: picked && scopeFiles() !== 'off' ? { label: picked.label, mode: scopeFiles() === 'filter' ? 'filter' : 'dim' } : undefined,
	};
}

export interface Api {
	/** for the integration tests */
	readonly views: Record<'branch' | 'stack' | 'commits', DiffTreeProvider>;
	readonly graph: GraphView;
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
		viewedIn: (owner: ComparisonNode | CommitNode) => review.viewedIn(owner),
		scopeDim: () => (scopeFiles() === 'dim' ? picked?.paths : undefined),
	};
	const providers = {
		branch: new DiffTreeProvider(rootsWith(branchRoots), host),
		stack: new DiffTreeProvider(rootsWith(stackRoots), host),
		commits: new DiffTreeProvider(rootsWith(commitRoots), host),
	};
	const views = {
		branch: vscode.window.createTreeView('betterdiff.branch', { treeDataProvider: providers.branch, showCollapseAll: true, manageCheckboxStateManually: true }),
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
		// that it follows the open commit is said by a row under Branch changes
		views.branch.description = name;
	};
	// The commit opened in the graph: the branch comparison lists (or highlights) only its files.
	const pick = (owner: ComparisonNode | CommitNode | undefined) => {
		picked = owner?.kind === 'commit'
			? { label: `${owner.commit.short} ${owner.commit.subject}`, paths: new Set((owner.files ?? []).flatMap(({ change }) => [change.path, ...(change.oldPath ? [change.oldPath] : [])])) }
			: undefined;
		void vscode.commands.executeCommand('setContext', 'betterdiff.commitPicked', picked !== undefined && scopeFiles() !== 'off');
		providers.branch.refresh();
		describeBranch();
	};
	// The Commits view is a graph in a webview. Its commits are the `commits` provider's nodes,
	// which Next / Previous walk like any other view's.
	const graph = new GraphView(context.extensionUri, {
		graph: async () => {
			const ctx = rootContext();
			return ctx && commitGraph(ctx);
		},
		provider: providers.commits,
		settings,
		movesFor,
		open: (file) => show(file, { preserveFocus: true }),
		review: {
			toggle: (sha) => review.setReviewed(sha),
			moveStart: (dir) => review.moveBase(dir),
			fold: () => review.fold(),
			setViewed: (file, viewed) => review.setViewed(file, viewed),
			viewedIn: (owner) => review.viewedIn(owner),
		},
		showChanged,
		pick,
	});
	const viewKeys = Object.keys(providers) as (keyof typeof providers)[];

	const refreshViews = () => {
		moves.forgetWorkingTree();
		for (const key of viewKeys) {
			providers[key].refresh();
		}
		graph.refresh();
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
		const key = viewKeys.find((k) => node?.id.startsWith(k + '/'));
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
	async function show(node: FileNode, options: ShowOptions = {}): Promise<void> {
		const since = sinceMode ? await sinceOf(node).catch(() => undefined) : undefined;
		if (since) {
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
	position.command = 'betterdiff.commits.focus';
	const setContext = (key: string, value: boolean) => void vscode.commands.executeCommand('setContext', key, value);
	let updating = 0;
	async function updateActive(): Promise<void> {
		const turn = ++updating;
		const fresh = (await current(opener.active()))?.node;
		const node = fresh?.kind === 'file' ? fresh : undefined;
		const [viewed, state] = node ? await Promise.all([review.viewedIn(node.owner).catch(() => new Set<string>()), review.current().then((at) => at?.state, () => undefined)]) : [];
		if (turn !== updating) {
			return; // a newer one is on its way
		}
		const changed = node?.owner.kind === 'commit' && state?.amended.has(node.owner.commit.sha) === true;
		setContext('betterdiff.activeViewed', node !== undefined && viewed?.has(node.change.path) === true);
		setContext('betterdiff.activeChanged', changed);
		setContext('betterdiff.sinceViewed', sinceMode && changed);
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
		position.tooltip = 'Better Diff: where the diff in front is in its list, and how far the review of the branch is. Click for the Commits view.';
		position.show();
	}

	// The row of a file whose diff is in front is the one selected in the view it was opened from:
	// when it is opened, when its tab is come back to, and when the view comes into sight.
	const selectRow = async (node: FileNode | undefined) => {
		const at = await current(node);
		if (node && at?.key === 'commits') {
			graph.select(node);
		} else if (at && at.key !== 'commits' && views[at.key].visible) {
			await Promise.resolve(views[at.key].reveal(at.node, { select: true, focus: false })).catch(() => { });
		}
	};
	const selectActive = () => void selectRow(opener.active()).catch(() => { });
	graph.onShown = selectActive;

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
		if (byCommit && !step) {
			// not in a commit yet: start the walk
			next = await providers.commits.firstFile();
		} else if (from) {
			next = byCommit ? await providers[from.key].nextStep(from.node, dir) : await providers[from.key].nextFile(from.node, dir);
		}
		if (!next) {
			vscode.window.setStatusBarMessage(byCommit ? (dir === 1 ? 'No next commit' : 'No previous commit') : (dir === 1 ? 'Last file' : 'First file'), 3000);
			return;
		}
		// say so when this lands in another commit
		await open(next, stepOf(next) !== step);
	};

	// The file of the diff in front is viewed: on to the next one. In the Commits view the last
	// file of a commit leads to the next commit's first, and the commit is then viewed too.
	const markViewed = async (viewed: boolean, thenNext: boolean) => {
		const from = await current(opener.active());
		if (from?.node.kind !== 'file') {
			return;
		}
		await review.setViewed(from.node, viewed);
		if (thenNext) {
			await move(1, false);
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
			const final = await providers.branch.locate(`${BRANCH_COMPARISON}/file:${file}`);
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
			vscode.window.setStatusBarMessage('Open a commit\'s diff, or use the commit\'s row in the Commits view', 4000);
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

	const toggle = async (key: string, values: [unknown, unknown]) => {
		const c = config();
		await c.update(key, c.get(key) === values[0] ? values[1] : values[0], vscode.ConfigurationTarget.Global);
	};

	context.subscriptions.push(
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
		views.branch.onDidChangeCheckboxState(checked),
		views.stack.onDidChangeCheckboxState(checked),
		vscode.window.registerWebviewViewProvider('betterdiff.commits', graph),
		vscode.workspace.registerFileSystemProvider(SCHEME, content, { isCaseSensitive: true }), content,
		vscode.window.registerFileDecorationProvider(new StatusDecorations()),
		repos.onDidChange(refreshViews),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('betterdiff')) {
				decorator.enabled = config().get('moves.enabled', true);
				opener.editable = config().get('edit.enabled', true);
				configureLanguages();
				void vscode.commands.executeCommand('setContext', 'betterdiff.commitPicked', picked !== undefined && scopeFiles() !== 'off');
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
		vscode.commands.registerCommand('betterdiff.review.clearPick', () => pick(undefined)),
		vscode.commands.registerCommand('betterdiff.review.viewedNext', () => markViewed(true, true)),
		vscode.commands.registerCommand('betterdiff.review.unmarkViewed', () => markViewed(false, false)),
		vscode.commands.registerCommand('betterdiff.review.sinceViewed', () => setSinceMode(true)),
		vscode.commands.registerCommand('betterdiff.review.wholeCommit', () => setSinceMode(false)),
		// one command per title: the menu shows the one `betterdiff.rebase.start` is set to
		vscode.commands.registerCommand('betterdiff.rebase.beforeCommit', rebase),
		vscode.commands.registerCommand('betterdiff.rebase.atCommit', rebase),
		vscode.commands.registerCommand('betterdiff.toggleFileLayout', () => toggle('fileLayout', ['tree', 'list'])),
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
	followSourceControl(context, repos);
	return { views: providers, graph, opener, decorator, review, saver, languages, reviewDecorator, repositories: repos, refresh: () => repos.discover() };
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
