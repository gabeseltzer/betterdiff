// A view: its roots come from views/roots.ts, everything below from views/nodes.ts.
import * as vscode from 'vscode';
import { type MoveIndex, movedLineCount } from '../moves/annotate';
import type { FileChange, Status } from '../git/model';
import { type CommitNode, type ComparisonNode, type Direction, type FileNode, type Node, type Settings, BRANCH_COMPARISON, ago, childrenOf, firstFile, locate, message, nextFile, nextStep } from './nodes';

/** File rows get their status letter and color from this scheme, not from the file on disk. */
export const STATUS_SCHEME = 'betterdiff-status';

const DIMMED = 'dim';

export const STATUS: Record<Status, { letter: string; color: string; text: string }> = {
	'A': { letter: 'A', color: 'gitDecoration.addedResourceForeground', text: 'Added' },
	'M': { letter: 'M', color: 'gitDecoration.modifiedResourceForeground', text: 'Modified' },
	'D': { letter: 'D', color: 'gitDecoration.deletedResourceForeground', text: 'Deleted' },
	'R': { letter: 'R', color: 'gitDecoration.renamedResourceForeground', text: 'Renamed' },
	'C': { letter: 'C', color: 'gitDecoration.renamedResourceForeground', text: 'Copied' },
	'T': { letter: 'T', color: 'gitDecoration.modifiedResourceForeground', text: 'Type changed' },
	'U': { letter: 'U', color: 'gitDecoration.conflictingResourceForeground', text: 'Conflict' },
	'?': { letter: 'U', color: 'gitDecoration.untrackedResourceForeground', text: 'Untracked' },
};

export class StatusDecorations implements vscode.FileDecorationProvider {
	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		if (uri.scheme !== STATUS_SCHEME) {
			return undefined;
		}
		const s = STATUS[uri.query as Status];
		// a file the picked commit didn't change, when those are dimmed and not left out
		const color = uri.fragment === DIMMED ? 'disabledForeground' : s?.color;
		return s && { badge: s.letter, color: new vscode.ThemeColor(color), tooltip: s.text };
	}
}

export interface ProviderHost {
	settings(): Settings;
	/** Starts computing an owner's moves; resolves with them, or undefined when moves are off. */
	movesFor(owner: ComparisonNode | CommitNode): Promise<MoveIndex | undefined>;
	/** A click on a conflicted file of a rebased branch opens the merge editor, not the diff. */
	conflictsInMergeEditor(): boolean;
	/** The files of an owner (already loaded) that are marked viewed. Without it, no checkboxes. */
	viewedIn?(owner: ComparisonNode | CommitNode): Promise<ReadonlySet<string>>;
	/** A commit is picked and its files are to stand out: the paths it changed. */
	scopeDim?(): ReadonlySet<string> | undefined;
}

export class DiffTreeProvider implements vscode.TreeDataProvider<Node> {
	private readonly changed = new vscode.EventEmitter<Node | undefined>();
	readonly onDidChangeTreeData = this.changed.event;
	private rootNodes: Promise<Node[]> | undefined;

	constructor(private readonly loadRoots: () => Promise<Node[]>, private readonly host: ProviderHost) { }

	refresh(): void {
		this.rootNodes = undefined;
		this.changed.fire(undefined);
	}

	roots = (): Promise<Node[]> => {
		this.rootNodes ??= this.loadRoots().catch((e: unknown) => [message('error', e instanceof Error ? e.message : String(e), { icon: 'error' })]);
		return this.rootNodes;
	};

	getParent(node: Node): Node | undefined {
		return node.parent;
	}

	async getChildren(node?: Node): Promise<Node[]> {
		if (!node) {
			return this.roots();
		}
		const children = await childrenOf(node, this.host.settings());
		if ((node.kind === 'comparison' || node.kind === 'commit') && node.viewed === undefined && this.host.viewedIn) {
			node.viewed = await this.host.viewedIn(node).catch(() => new Set<string>());
			if (node.kind === 'comparison' && node.progress) {
				// its row was drawn before its files were known: again, with how many are viewed
				setTimeout(() => this.changed.fire(node), 0);
			}
		}
		if ((node.kind === 'comparison' || node.kind === 'commit') && node.moves === undefined) {
			// the file rows say how much of each file only moved, once that's known
			void this.host.movesFor(node).then((moves) => {
				if (moves && node.moves !== moves) {
					node.moves = moves;
					if (moves.moves.length) {
						this.changed.fire(node);
					}
				}
			}, () => { });
		}
		return children;
	}

	nextFile(from: Node, dir: Direction): Promise<FileNode | undefined> {
		return nextFile(from, dir, this.roots, this.host.settings());
	}

	nextStep(from: Node, dir: Direction): Promise<FileNode | undefined> {
		return nextStep(from, dir, this.roots, this.host.settings());
	}

	/** The first file of the view's first commit or comparison that has one. */
	async firstFile(): Promise<FileNode | undefined> {
		for (const root of await this.roots()) {
			const file = await firstFile(root, 1, this.host.settings());
			if (file) {
				return file;
			}
		}
		return undefined;
	}

	/** The node with this id as the view has it now (nodes are rebuilt on every refresh). */
	locate(id: string): Promise<Node | undefined> {
		return locate(id, this.roots, this.host.settings());
	}

	getTreeItem(node: Node): vscode.TreeItem {
		const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
		switch (node.kind) {
			case 'message': {
				const item = new vscode.TreeItem(node.label, None);
				item.id = node.id;
				item.description = node.description;
				item.iconPath = node.icon ? new vscode.ThemeIcon(node.icon) : undefined;
				item.command = node.command;
				return item;
			}
			case 'comparison': {
				const item = new vscode.TreeItem(node.label, node.leaf ? None : node.expanded ? Expanded : Collapsed);
				item.id = node.id;
				// how far through it the review is, once its files are known
				const progress = node.progress && node.viewed && node.files?.length ? `${node.viewed.size} of ${node.files.length} viewed` : undefined;
				item.description = [node.description, progress].filter(Boolean).join(' · ') || undefined;
				item.tooltip = node.tooltip;
				item.iconPath = new vscode.ThemeIcon(node.icon);
				item.contextValue = node.contextValue ?? 'betterdiff.comparison';
				return item;
			}
			case 'commit': {
				const { commit } = node;
				const item = new vscode.TreeItem(commit.subject, Collapsed);
				item.id = node.id;
				item.description = `${commit.short} · ${commit.author} · ${ago(commit.date)}`;
				item.tooltip = `${commit.sha}\n${commit.author}, ${new Date(commit.date).toLocaleString()}\n\n${commit.subject}`;
				item.iconPath = new vscode.ThemeIcon(commit.parents.length > 1 ? 'git-merge' : 'git-commit');
				item.contextValue = 'betterdiff.commit';
				return item;
			}
			case 'folder': {
				const item = new vscode.TreeItem(node.folder.name, Expanded);
				item.id = node.id;
				item.resourceUri = vscode.Uri.from({ scheme: STATUS_SCHEME, path: '/' + node.folder.path });
				item.iconPath = vscode.ThemeIcon.Folder;
				return item;
			}
			case 'file': {
				const { change, owner } = node;
				const slash = change.path.lastIndexOf('/');
				const item = new vscode.TreeItem(change.path.slice(slash + 1), None);
				item.id = node.id;
				const scope = owner.id === BRANCH_COMPARISON ? this.host.scopeDim?.() : undefined;
				const dimmed = scope !== undefined && !scope.has(change.path) && !(change.oldPath !== undefined && scope.has(change.oldPath));
				item.resourceUri = vscode.Uri.from({ scheme: STATUS_SCHEME, path: '/' + change.path, query: change.status, fragment: dimmed ? DIMMED : undefined });
				if (owner.viewed) {
					item.checkboxState = {
						state: owner.viewed.has(change.path) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked,
						tooltip: owner.viewed.has(change.path) ? 'Viewed' : 'Mark as viewed',
					};
				}
				const inList = this.host.settings().layout === 'list';
				item.description = [inList && slash > 0 && change.path.slice(0, slash), describe(change, owner.moves)].filter(Boolean).join(' · ') || undefined;
				item.tooltip = [
					change.path,
					change.oldPath && `${STATUS[change.status].text.toLowerCase()} from ${change.oldPath}`,
					change.conflict && `Conflicted in the replay (${owner.cmp.baseLabel}): the left side has the conflict markers, the right side how they were resolved`,
				].filter(Boolean).join('\n');
				// a file of a replay has three sides: it opens in the merge editor too
				const mergeable = owner.kind === 'comparison' && owner.replay && !change.binary && change.status !== 'D';
				item.contextValue = mergeable ? 'betterdiff.file.merge' : 'betterdiff.file';
				item.command = mergeable && change.conflict && this.host.conflictsInMergeEditor()
					? { command: 'betterdiff.openMergeEditor', title: 'Open in Merge Editor', arguments: [node] }
					: { command: 'betterdiff.openFile', title: 'Open Changes', arguments: [node] };
				return item;
			}
		}
	}
}

/** What a file row says after its name: where it was renamed from, its size, what only moved. */
export function describe(change: FileChange, moves: MoveIndex | undefined): string {
	const parts: string[] = [];
	if (change.conflict) {
		parts.push('⚠ conflict');
	}
	if (change.oldPath) {
		parts.push(`← ${change.oldPath.slice(change.oldPath.lastIndexOf('/') + 1)}`);
	}
	if (change.binary) {
		parts.push('binary');
	} else if (change.added !== undefined) {
		parts.push(`+${change.added} −${change.deleted ?? 0}`);
	}
	const moved = moves ? movedLineCount(moves, change.path, change.oldPath) : 0;
	if (moved) {
		parts.push(`⇄ ${moved} moved`);
	}
	return parts.join(' ');
}
