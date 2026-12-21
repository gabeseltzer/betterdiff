// The two webview views (media/graph.js). Commits, in the Stack container: the stack's commits as
// a graph, with nothing to tick. Review, in its own container: the checked-out branch from the
// review start on, by commit or by file, with a checkbox on each and a header that says how far
// the review is. The commits and files are nodes of the tree providers: the webview names them by id.
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { type Folder, buildFileTree } from '../fileTree';
import type { MoveIndex } from '../moves/annotate';
import { type DividerModel, type RowModel, dividerModel, graphRows } from './graph';
import { type CommitNode, type ComparisonNode, type FileNode, type MessageNode, type Node, type Settings, childrenOf } from './nodes';
import { STATUS, describe } from './provider';
import type { CommitGraph } from './roots';

export interface GraphHost {
	/** the graph to draw; undefined without a repository */
	graph(): Promise<CommitGraph | undefined>;
	/** a commit or a file by its id, as the views have it now */
	locate(id: string): Promise<Node | undefined>;
	settings(): Settings;
	movesFor(owner: ComparisonNode | CommitNode): Promise<MoveIndex | undefined>;
	open(file: FileNode): Promise<void>;
	review: {
		toggle(sha: string): Promise<void>;
		setViewed(file: FileNode, viewed: boolean): Promise<void>;
		viewedIn(owner: ComparisonNode | CommitNode): Promise<ReadonlySet<string>>;
	};
	/** what changed in a commit since it was viewed */
	showChanged(sha: string): Promise<void>;
	/** Review only: the branch since the review start, whose files are the list by file */
	branch?(): Promise<ComparisonNode | undefined>;
	/** Review only: the order its list of commits is drawn in (they are walked in the order of the settings) */
	order?(): Settings['commitsOrder'];
	/** Review only: a file is left to view, in the commits or in the branch's files: Continue has somewhere to go */
	left?(): Promise<boolean>;
	/** Review only: said beside the view's name (which repository, when there are several) */
	label?(): string | undefined;
	/** Review only: how the list is grouped, and whether what is viewed is left out */
	options?(): ReviewOptions;
	setOptions?(options: Partial<ReviewOptions>): void;
}

export interface ReviewOptions {
	group: 'commit' | 'file';
	hideViewed: boolean;
}

/** What the Review view says above its list. */
interface HeaderModel {
	branch: string;
	pr?: { number: number; url?: string };
	/** where the review starts, and where it ends */
	from?: string;
	to: string;
}

interface FolderModel {
	name: string;
	path: string;
	folders: FolderModel[];
	files: FileModel[];
}

/** The commands the Review view's header runs. */
const HEADER_COMMANDS = ['betterdiff.review.setStart', 'betterdiff.review.setEnd', 'betterdiff.review.continue', 'betterdiff.review.resetStart', 'betterdiff.openPullRequest'];

interface FileModel {
	id: string;
	/** the file, whichever list it is in */
	path: string;
	name: string;
	description: string;
	tooltip: string;
	letter: string;
	status: string;
	viewed: boolean;
}

interface MessageModel {
	label: string;
	description?: string;
	command?: string;
}

type FromWebview =
	| { type: 'ready' }
	| { type: 'files'; id: string }
	| { type: 'open'; id: string }
	| { type: 'command'; command: string }
	| { type: 'review'; sha: string }
	| { type: 'viewed'; id: string; viewed: boolean }
	| { type: 'changed'; sha: string }
	| { type: 'options'; options: Partial<ReviewOptions> }
	| { type: 'rendered'; rows: number; files: number; selected?: string };

type ToWebview =
	| { type: 'model'; rows: RowModel[]; messages: MessageModel[]; divider?: DividerModel; progress?: CommitGraph['progress']; header?: HeaderModel; options?: ReviewOptions; walk?: Settings['commitsOrder']; order?: Settings['commitsOrder'] }
	| { type: 'files'; id: string; files: FileModel[] }
	| { type: 'branch'; left?: boolean; id: string; tree: FolderModel; total: number; viewed: number }
	| { type: 'select'; id: string; owner: string; path: string };

export class GraphView implements vscode.WebviewViewProvider {
	private view: vscode.WebviewView | undefined;
	private generation = 0;
	/** the pull request the Review view's header names */
	private prUrl: string | undefined;
	/** the commands the messages on screen may run */
	private commands = new Set<string>();
	/** what the webview last drew (for the integration tests) */
	rendered: { rows: number; files: number; selected?: string } | undefined;
	/** the view came into sight with its graph drawn: nothing is selected in it yet */
	onShown: (() => void) | undefined;

	/** The view is on screen. */
	get visible(): boolean {
		return this.view?.visible === true;
	}

	/** `mode`: the stack's graph, or the review of the checked-out branch */
	constructor(private readonly extensionUri: vscode.Uri, private readonly host: GraphHost, private readonly mode: 'graph' | 'review' = 'graph') { }

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		view.webview.onDidReceiveMessage((m: FromWebview) => void this.receive(m));
		view.onDidChangeVisibility(() => {
			if (view.visible) {
				this.onShown?.();
			}
		});
		view.onDidDispose(() => {
			if (this.view === view) {
				this.view = undefined;
			}
		});
		const nonce = randomBytes(16).toString('hex');
		const uri = (file: string) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
		view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${uri('graph.css')}">
</head>
<body data-mode="${this.mode}" data-vscode-context='{"preventDefaultContextMenuItems": true}'>
	<div id="head"></div>
	<div id="list" role="tree" tabindex="0"></div>
	<script nonce="${nonce}" src="${uri('graph.js')}"></script>
</body>
</html>`;
	}

	/** The repository changed: draw the graph again. */
	refresh(): void {
		this.name();
		void this.postModel();
	}

	/** Said beside the view's name: which repository, when there are several. Also while the view is hidden. */
	get label(): string | undefined {
		return this.view?.description;
	}

	private name(): void {
		if (this.view) {
			this.view.description = this.host.label?.();
		}
	}

	/** Shows `file` as the selected row, opening its commit. */
	select(file: FileNode): void {
		if (this.view?.visible) {
			this.post({ type: 'select', id: file.id, owner: file.owner.id, path: file.change.path });
		}
	}

	private post(message: ToWebview): void {
		void this.view?.webview.postMessage(message);
	}

	private async postModel(): Promise<void> {
		const generation = ++this.generation;
		let rows: RowModel[] = [];
		let divider: DividerModel | undefined;
		let said: MessageNode[] = [];
		let progress: CommitGraph['progress'];
		let header: HeaderModel | undefined;
		const review = this.mode === 'review';
		try {
			const graph = await this.host.graph();
			if (!graph) {
				said = [{ kind: 'message', id: 'commits/no-repository', label: 'No git repository found in this workspace' }];
			} else if (graph.empty) {
				said = graph.empty;
			} else {
				rows = graphRows(graph);
				if (review) {
					divider = dividerModel(graph);
					progress = graph.progress;
					header = graph.head && {
						branch: graph.head.name, pr: graph.head.pr && { number: graph.head.pr.number, url: graph.head.pr.url },
						from: graph.divider?.from, to: this.host.settings().includeWorkingTree ? 'working tree' : 'last commit',
					};
				} else {
					// nothing is ticked in the graph: that is the Review view's
					rows = rows.map(({ review: _, ...row }) => row);
				}
				said = graph.notes ?? [];
			}
		} catch (e) {
			said = [{ kind: 'message', id: 'commits/error', label: e instanceof Error ? e.message : String(e) }];
		}
		if (generation !== this.generation) {
			return; // a newer one is on its way
		}
		this.prUrl = header?.pr?.url;
		this.commands = new Set([...said.flatMap((m) => m.command?.command ?? []), ...(review ? HEADER_COMMANDS : [])]);
		this.name();
		this.post({
			type: 'model', rows, messages: said.map((m) => ({ label: m.label, description: m.description, command: m.command?.command })), divider, progress,
			header, options: review ? this.host.options?.() : undefined, order: this.host.order?.() ?? 'newestFirst', walk: this.host.settings().commitsOrder,
		});
		if (review && header) {
			await this.postBranch(generation);
		} else if (review && this.view) {
			this.view.badge = undefined; // nothing is reviewed
		}
	}

	/** The files of the branch since the review start: the list by file, and how many are left. */
	private async postBranch(generation: number): Promise<void> {
		const node = await this.host.branch?.().catch(() => undefined);
		if (!node) {
			if (generation === this.generation) {
				// no files to list: said, not waited for
				this.post({ type: 'branch', id: 'branch/base', tree: { name: '', path: '', folders: [], files: [] }, total: 0, viewed: 0 });
				if (this.view) {
					this.view.badge = undefined;
				}
			}
			return;
		}
		const settings = this.host.settings();
		await childrenOf(node, settings);
		const viewed = await this.host.review.viewedIn(node).catch(() => new Set<string>());
		node.viewed = viewed;
		const files = node.files ?? [];
		const left = await this.host.left?.().catch(() => undefined);
		const send = () => {
			if (generation !== this.generation) {
				return;
			}
			const inList = settings.layout === 'list';
			const model = (f: FileNode) => fileModel(f, node.moves, viewed, inList);
			const folder = (f: Folder<FileNode>): FolderModel => ({ name: f.name, path: f.path, folders: f.folders.map(folder), files: f.files.map(model) });
			const tree = inList ? { name: '', path: '', folders: [], files: files.map(model) } : folder(buildFileTree(files, (f) => f.change.path));
			const done = files.filter((f) => viewed.has(f.change.path)).length;
			this.post({ type: 'branch', id: node.id, tree, total: files.length, viewed: done, left });
			if (this.view) {
				const left = files.length - done;
				this.view.badge = left > 0 ? { value: left, tooltip: `${left === 1 ? '1 file' : `${left} files`} left to view` } : undefined;
			}
		};
		send();
		if (node.moves === undefined) {
			const moves = await this.host.movesFor(node).catch(() => undefined);
			if (moves?.moves.length) {
				node.moves = moves;
				send();
			}
		}
	}

	private async receive(message: FromWebview): Promise<void> {
		switch (message.type) {
			case 'ready':
				await this.postModel();
				this.onShown?.();
				return;
			case 'files':
				return this.postFiles(message.id);
			case 'open': {
				const node = await this.host.locate(message.id);
				if (node?.kind === 'file') {
					await this.host.open(node);
				}
				return;
			}
			case 'command':
				if (this.commands.has(message.command)) {
					// the header's pull request is the branch's
					await vscode.commands.executeCommand(message.command, ...(message.command === 'betterdiff.openPullRequest' ? [{ prUrl: this.prUrl }] : []));
				}
				return;
			case 'review':
				return this.host.review.toggle(message.sha);
			case 'options':
				this.host.setOptions?.(message.options);
				return;
			case 'viewed': {
				const node = await this.host.locate(message.id);
				if (node?.kind === 'file') {
					await this.host.review.setViewed(node, message.viewed);
				}
				return;
			}
			case 'changed':
				return this.host.showChanged(message.sha);
			case 'rendered':
				this.rendered = { rows: message.rows, files: message.files, selected: message.selected };
				return;
		}
	}

	/** The files a commit changed, and again once it's known which of their lines only moved. */
	private async postFiles(id: string): Promise<void> {
		const node = await this.host.locate(id);
		if (node?.kind !== 'commit' && node?.kind !== 'comparison') {
			return this.post({ type: 'files', id, files: [] });
		}
		await childrenOf(node, this.host.settings());
		// only the Review view ticks files off
		const viewed = this.mode === 'review' ? await this.host.review.viewedIn(node).catch(() => new Set<string>()) : new Set<string>();
		node.viewed = viewed;
		const send = () => this.post({ type: 'files', id, files: (node.files ?? []).map((f) => fileModel(f, node.moves, viewed, true)) });
		send();
		if (node.moves === undefined) {
			const moves = await this.host.movesFor(node).catch(() => undefined);
			if (moves?.moves.length) {
				node.moves = moves;
				send();
			}
		}
	}
}

/** `withFolder`: the row says which folder the file is in (it isn't under a row of that folder). */
function fileModel(file: FileNode, moves: MoveIndex | undefined, viewed: ReadonlySet<string>, withFolder: boolean): FileModel {
	const { change } = file;
	const slash = change.path.lastIndexOf('/');
	const status = STATUS[change.status];
	return {
		id: file.id,
		path: change.path,
		name: change.path.slice(slash + 1),
		// the counts first: a long folder is what a narrow view cuts off
		description: [describe(change, moves), withFolder && slash > 0 && change.path.slice(0, slash)].filter(Boolean).join(' · '),
		tooltip: [change.path, change.oldPath && `${status.text.toLowerCase()} from ${change.oldPath}`].filter(Boolean).join('\n'),
		letter: status.letter,
		status: change.status === '?' ? 'untracked' : change.status,
		viewed: viewed.has(change.path),
	};
}
