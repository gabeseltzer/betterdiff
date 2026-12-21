// Opens a changed file as a side-by-side diff, and knows which of our diffs is in front.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type ContentProvider, SCHEME, editableUri, emptyUri, revUri } from './content';
import { WORKING_TREE, short } from './git/model';
import { type MoveIndex, annotationAt, lineSpan } from './moves/annotate';
import type { DecoratedSide, MoveDecorator, Side } from './moves/decorator';
import type { ReviewDecorator, ReviewedSides } from './review/decorator';
import type { CommitNode, ComparisonNode, FileNode } from './views/nodes';

export interface ShowOptions {
	preserveFocus?: boolean;
	/** put the cursor on this line (1-based) of one side */
	reveal?: { side: Side; line: number };
}

/** The two documents of a file's diff, and the tab's title. */
export interface Sides {
	left: vscode.Uri;
	right: vscode.Uri;
	title: string;
	/** the side that is the file on disk in place of the file at a commit, which it is the same as */
	onDisk?: Side;
	/** not the comparison's own two sides (a commit since it was viewed): nothing known of the comparison is drawn on it */
	plain?: boolean;
}

/** A commit's subject, short enough for a tab. */
const clip = (text: string) => (text.length > 40 ? text.slice(0, 39) + '…' : text);

/** What a file's diff is a part of, as its tab says it: the comparison's name, or the commit. */
export const ownerTitle = (owner: ComparisonNode | CommitNode) => (owner.kind === 'commit' ? `${owner.commit.short} ${clip(owner.commit.subject)}` : owner.label);

/** Where `node` is in its list (from 1), and how long the list is; undefined before the list is loaded. */
export function positionOf(node: FileNode): { at: number; of: number } | undefined {
	const files = node.owner.files ?? [];
	const at = files.findIndex((f) => f.change.path === node.change.path);
	return at === -1 ? undefined : { at: at + 1, of: files.length };
}

const pairKey = (left: vscode.Uri | string, right: vscode.Uri | string) => `${left.toString()}\n${right.toString()}`;

// What the built-in Git extension serves a file at a revision under: it knows how to show images
// and other binaries, which our own text documents can't.
const gitUri = (file: string, ref: string) => vscode.Uri.from({ scheme: 'git', path: vscode.Uri.file(file).path, query: JSON.stringify({ path: file, ref }) });

export class DiffOpener implements vscode.Disposable {
	private readonly shown = new Map<string, FileNode>();
	private readonly subscriptions: vscode.Disposable[];
	private readonly changedActive = new vscode.EventEmitter<FileNode | undefined>();
	/** Another of our diffs came to the front (or none is any more). */
	readonly onDidChangeActive = this.changedActive.event;
	/** the right side of a diff of commits can be edited, and saved to a commit */
	editable = false;
	/**
	 * Is a repository's file on disk the one a commit has. When set, such a side of a diff is the
	 * file on disk: there a language's extension knows it as it knows any file of the workspace.
	 */
	onDisk: ((root: string, rev: string, path: string) => Promise<boolean>) | undefined;
	/** the sides each diff was opened with: what is on disk may be another file since */
	private readonly opened = new WeakMap<FileNode, Sides>();
	private readonly reopening = new Set<FileNode>();

	constructor(
		private readonly content: ContentProvider,
		private readonly decorator: MoveDecorator,
		private readonly movesFor: (owner: ComparisonNode | CommitNode) => Promise<MoveIndex | undefined>,
		/** dims the lines of a file that reviewed commits wrote */
		private readonly review?: { decorator: ReviewDecorator; lines(node: FileNode): Promise<ReviewedSides> },
	) {
		this.subscriptions = [
			this.changedActive,
			vscode.window.tabGroups.onDidChangeTabs(() => this.tabsChanged()),
			vscode.window.tabGroups.onDidChangeTabGroups(() => this.tabsChanged()),
			vscode.workspace.onDidChangeTextDocument((e) => this.fileChanged(e.document)),
			vscode.workspace.onDidSaveTextDocument((document) => this.fileChanged(document)),
		];
	}

	/** The sides of a file's diff: those it was opened with, or else each side as it is at its commit. */
	sides(node: FileNode): Sides {
		return this.opened.get(node) ?? this.revisions(node);
	}

	private revisions(node: FileNode): Sides {
		const { change, owner } = node;
		const { root, cmp } = owner;
		const basePath = change.oldPath ?? change.path;
		const file = path.join(root, change.path);
		const added = change.status === 'A' || change.status === '?';
		const onDisk = cmp.head === WORKING_TREE;
		let left: vscode.Uri;
		let right: vscode.Uri;
		if (change.binary) {
			left = gitUri(path.join(root, basePath), cmp.base);
			right = onDisk ? vscode.Uri.file(file) : gitUri(file, cmp.head);
		} else {
			left = added ? emptyUri(root, basePath, cmp.head) : revUri(root, cmp.base, basePath, cmp.head);
			right = change.status === 'D' ? emptyUri(root, change.path, cmp.base) : onDisk ? vscode.Uri.file(file) : (this.editable ? editableUri : revUri)(root, cmp.head, change.path, cmp.base);
		}
		// the file, where it is in its list, and the list: what is compared is in the list's own row
		const position = positionOf(node);
		return { left, right, title: [path.basename(change.path), position && `${position.at} of ${position.of}`, ownerTitle(owner)].filter(Boolean).join(' · ') };
	}

	/**
	 * The sides to open: a side that is the same as the file on disk is that file. Only one side
	 * can be (a diff of a file with itself shows nothing), and never the right side while it can be
	 * edited: a save there goes where it is asked to, a save of the file on disk only to the disk.
	 */
	private async withFileOnDisk(node: FileNode): Promise<Sides> {
		const sides = this.revisions(node);
		const { change, owner: { root, cmp } } = node;
		const same = this.onDisk;
		if (!same || change.binary || cmp.head === WORKING_TREE) {
			return sides;
		}
		// unsaved edits make its document another text than the commit's
		const unedited = (file: vscode.Uri) => !vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === file.toString());
		const fileIf = async (rev: string, at: string) => {
			const file = vscode.Uri.file(path.join(root, at));
			return unedited(file) && await same(root, rev, at).catch(() => false) ? file : undefined;
		};
		const right = change.status === 'D' || this.editable ? undefined : await fileIf(cmp.head, change.path);
		if (right) {
			return { ...sides, right, onDisk: 'right' };
		}
		const left = change.status === 'A' || change.status === '?' ? undefined : await fileIf(cmp.base, change.oldPath ?? change.path);
		return left ? { ...sides, left, onDisk: 'left' } : sides;
	}

	async show(node: FileNode, options: ShowOptions = {}): Promise<void> {
		await this.open(node, await this.withFileOnDisk(node), options);
	}

	/**
	 * A file of a commit that changed since it was viewed, against the commit as it was viewed
	 * (`base`: that commit carried onto this one's parent; without the file there, `inBase` is
	 * false) in place of the commit's parent: only what changed since is a change. It is the same
	 * file of the same list, so Next / Previous and its checkbox work as in its own diff.
	 */
	async showSince(node: FileNode, base: string, inBase: boolean, options: ShowOptions = {}): Promise<void> {
		const { change, owner } = node;
		const sides = this.revisions(node);
		const before = change.oldPath ?? change.path;
		const left = inBase ? revUri(owner.root, base, before, owner.cmp.head) : emptyUri(owner.root, before, owner.cmp.head);
		const position = positionOf(node);
		const title = [path.basename(change.path), position && `${position.at} of ${position.of}`, 'since viewed', ownerTitle(owner)].filter(Boolean).join(' · ');
		await this.open(node, { ...sides, left, title, plain: true }, options);
	}

	private async open(node: FileNode, sides: Sides, options: ShowOptions & { viewColumn?: vscode.ViewColumn; preview?: boolean }): Promise<void> {
		const { left, right, title } = sides;
		this.opened.set(node, sides);
		this.shown.set(pairKey(left, right), node);
		const line = options.reveal?.side === 'right' ? options.reveal.line : undefined;
		await vscode.commands.executeCommand('vscode.diff', left, right, title, {
			preview: options.preview ?? true,
			preserveFocus: options.preserveFocus,
			viewColumn: options.viewColumn,
			selection: line === undefined ? undefined : new vscode.Range(line - 1, 0, line - 1, 0),
		} satisfies vscode.TextDocumentShowOptions);
		// again: tab events while the diff was opening pruned what no tab showed yet
		this.shown.set(pairKey(left, right), node);
		if (options.reveal?.side === 'left') {
			const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === left.toString());
			if (editor) {
				const at = new vscode.Position(Math.min(options.reveal.line, editor.document.lineCount) - 1, 0);
				editor.selection = new vscode.Selection(at, at);
				editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
			}
		}
		this.tabsChanged();
		if (sides.plain) {
			return;
		}
		this.dimReviewed(node);
		// the diff is up; moved code is marked when it's known
		const { change, owner } = node;
		void this.movesFor(owner).then((moves) => {
			if (moves && this.shown.get(pairKey(left, right)) === node) {
				this.decorator.register(left, right, node, moves.left.get(change.oldPath ?? change.path) ?? [], moves.right.get(change.path) ?? []);
			}
		}, () => { });
	}

	/**
	 * A file of a replayed comparison in the three-way merge editor: the base branch's side and the
	 * pushed side over their common ancestor, with the file on disk as the result, where each
	 * conflict shows which side it was resolved to. False when the file has no three sides.
	 */
	async merge(node: FileNode): Promise<boolean> {
		const { change, owner } = node;
		const replay = owner.kind === 'comparison' ? owner.replay : undefined;
		const output = vscode.Uri.file(path.join(owner.root, change.path));
		if (!replay || change.binary || !await vscode.workspace.fs.stat(output).then(() => true, () => false)) {
			return false;
		}
		const at = (rev: string) => revUri(owner.root, rev, change.oldPath ?? change.path, 'merge');
		// The workbench's own command, as the built-in Git extension opens a conflicted file: there
		// is no public API for the merge editor.
		await vscode.commands.executeCommand('_open.mergeEditor', {
			base: at(replay.oldBase),
			input1: { uri: at(replay.newBase), title: replay.newBaseLabel, description: short(replay.newBase) },
			input2: { uri: at(replay.tip), title: replay.tipLabel, description: 'as pushed' },
			output,
		});
		return true;
	}

	/**
	 * Experimental: a file of a commit that changed since it was viewed, as three columns in the
	 * workbench's merge editor: the commit's parent, the commit as it was viewed (`base`: carried onto
	 * this one's parent; without the file there, `inBase` is false), and the commit as it is. The
	 * merge editor diffs each side against its base, so the commit as viewed is the base and, a
	 * second time, the result in the middle (read-only: nothing is merged).
	 */
	async threeWay(node: FileNode, base: string, inBase: boolean): Promise<{ viewed: vscode.Uri; now: vscode.Uri }> {
		const { change, owner } = node;
		const { root, cmp } = owner;
		const before = change.oldPath ?? change.path;
		const added = change.status === 'A' || change.status === '?';
		const viewed = (vs: string) => inBase ? revUri(root, base, before, vs) : emptyUri(root, before, vs);
		const now = change.status === 'D' ? emptyUri(root, change.path, 'three-way-now') : revUri(root, cmp.head, change.path, 'three-way');
		// another document than the base: one model in both roles is not something the merge editor expects
		const output = viewed('three-way-viewed');
		await vscode.commands.executeCommand('_open.mergeEditor', {
			base: viewed('three-way'),
			input1: { uri: added ? emptyUri(root, before, 'three-way') : revUri(root, cmp.base, before, 'three-way'), title: 'Parent', description: short(cmp.base) },
			input2: { uri: now, title: 'Now', description: short(cmp.head) },
			output,
		});
		// parent | as viewed | now. It is the user's own layout preference that this sets: the merge
		// editor has no layout of its own per tab.
		await vscode.commands.executeCommand('merge.columnLayout');
		return { viewed: output, now };
	}

	// A side that is the file on disk shows whatever the file is: once it is saved or read again
	// from disk as another text (an edit, a checkout), the diff would no longer be of the commit.
	private fileChanged(document: vscode.TextDocument): void {
		if (document.uri.scheme !== 'file' || document.isDirty) {
			return;
		}
		for (const node of this.shown.values()) {
			const sides = this.opened.get(node);
			if (sides?.onDisk && sides[sides.onDisk].toString() === document.uri.toString()) {
				void this.reopenIfChanged(node, sides).catch(() => { });
			}
		}
	}

	// Opens the diff again with the file at the commit where the file on disk was, in the tabs it is in.
	private async reopenIfChanged(node: FileNode, sides: Sides): Promise<void> {
		const { change, owner: { root, cmp } } = node;
		const [rev, at] = sides.onDisk === 'right' ? [cmp.head, change.path] : [cmp.base, change.oldPath ?? change.path];
		if (this.reopening.has(node) || !this.onDisk) {
			return;
		}
		this.reopening.add(node);
		try {
			if (await this.onDisk(root, rev, at)) {
				return;
			}
			const key = pairKey(sides.left, sides.right);
			const stale = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
				.filter((tab) => tab.input instanceof vscode.TabInputTextDiff && pairKey(tab.input.original, tab.input.modified) === key);
			for (const tab of stale) {
				await this.open(node, this.revisions(node), { viewColumn: tab.group.viewColumn, preview: tab.isPreview, preserveFocus: !(tab.isActive && tab.group.isActive) });
			}
			await Promise.resolve(vscode.window.tabGroups.close(stale, true)).catch(() => { });
		} finally {
			this.reopening.delete(node);
		}
	}

	private dimReviewed(node: FileNode): void {
		const { left, right, plain } = this.sides(node);
		if (plain) {
			return;
		}
		void this.review?.lines(node).then((sides) => {
			if (this.shown.get(pairKey(left, right)) === node) {
				this.review?.decorator.register(left, right, sides);
			}
		}, () => { });
	}

	/** What is reviewed changed: dim the open diffs again. */
	redecorate(): void {
		for (const node of this.shown.values()) {
			this.dimReviewed(node);
		}
	}

	/** The file whose diff has `right` as its right side. */
	shownAs(right: vscode.Uri): FileNode | undefined {
		for (const [key, node] of this.shown) {
			if (key.endsWith('\n' + right.toString())) {
				return node;
			}
		}
		return undefined;
	}

	/**
	 * The diffs of ours in tabs that no file is known for: the ones the window had open when it was
	 * loaded again. Each as [left, right].
	 */
	unlinked(): [vscode.Uri, vscode.Uri][] {
		const pairs: [vscode.Uri, vscode.Uri][] = [];
		for (const group of vscode.window.tabGroups.all) {
			for (const { input } of group.tabs) {
				if (input instanceof vscode.TabInputTextDiff && (input.original.scheme === SCHEME || input.modified.scheme === SCHEME) && !this.shown.has(pairKey(input.original, input.modified))) {
					pairs.push([input.original, input.modified]);
				}
			}
		}
		return pairs;
	}

	/** The diff of `left` and `right` in a tab is `node`'s: Next / Previous and its checkbox work from it again. */
	adopt(node: FileNode, left: vscode.Uri, right: vscode.Uri): void {
		this.shown.set(pairKey(left, right), node);
		this.tabsChanged();
	}

	/** The file whose diff is in front in the active editor group. */
	active(): FileNode | undefined {
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		return input instanceof vscode.TabInputTextDiff ? this.shown.get(pairKey(input.original, input.modified)) : undefined;
	}

	private lastActive: FileNode | undefined;

	private tabsChanged(): void {
		const open = new Set<string>();
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.input instanceof vscode.TabInputTextDiff) {
					open.add(pairKey(tab.input.original, tab.input.modified));
				}
			}
		}
		for (const key of [...this.shown.keys()]) {
			if (!open.has(key)) {
				this.shown.delete(key);
			}
		}
		this.decorator.prune((l, r) => open.has(pairKey(l, r)));
		this.review?.decorator.prune((l, r) => open.has(pairKey(l, r)));
		const active = this.active();
		void vscode.commands.executeCommand('setContext', 'betterdiff.diffActive', active !== undefined);
		if (active !== this.lastActive) {
			this.lastActive = active;
			this.changedActive.fire(active);
		}
	}

	// A move the cursor is in, or the one a hover's link names: [document, other document, move id].
	private moveAt(args: unknown[]): { side: DecoratedSide; annotation: NonNullable<ReturnType<typeof annotationAt>> } | undefined {
		if (typeof args[0] === 'string' && typeof args[1] === 'string' && typeof args[2] === 'number') {
			const side = this.decorator.lookup(args[0], args[1]);
			const annotation = side?.annotations.find((a) => a.id === args[2]);
			return side && annotation ? { side, annotation } : undefined;
		}
		const editor = vscode.window.activeTextEditor;
		const side = editor && this.decorator.sideOf(editor);
		const annotation = side && annotationAt(side.annotations, editor.selection.active.line + 1);
		return side && annotation ? { side, annotation } : undefined;
	}

	/** Opens the diff of the file a block moved to or from, at that block. */
	async goToMove(...args: unknown[]): Promise<void> {
		const found = this.moveAt(args);
		if (!found) {
			void vscode.window.showInformationMessage('The cursor is not in moved code.');
			return;
		}
		const { side, annotation } = found;
		const otherSide: Side = side.side === 'right' ? 'left' : 'right';
		const target = (side.node.owner.files ?? []).find(({ change }) => otherSide === 'left'
			? change.status !== 'A' && change.status !== '?' && (change.oldPath ?? change.path) === annotation.other.path
			: change.status !== 'D' && change.path === annotation.other.path);
		if (!target) {
			void vscode.window.showWarningMessage(`${annotation.other.path} is not in this comparison any more.`);
			return;
		}
		await this.show(target, { reveal: { side: otherSide, line: annotation.other.start } });
	}

	/** A diff of just the block, before and after the move: the edits made on the way. */
	async compareMove(...args: unknown[]): Promise<void> {
		const found = this.moveAt(args);
		const move = found && found.side.node.owner.moves?.moves[found.annotation.id];
		if (!move) {
			void vscode.window.showInformationMessage('The cursor is not in moved code.');
			return;
		}
		const { source, dest } = move;
		const left = this.content.blockUri(source.path, source.lines.join('\n') + '\n');
		const right = this.content.blockUri(dest.path, dest.lines.join('\n') + '\n');
		const title = `Moved: ${path.basename(source.path)}:${lineSpan(source.start, source.lines.length)} ↔ ${path.basename(dest.path)}:${lineSpan(dest.start, dest.lines.length)}`;
		await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
	}

	dispose(): void {
		for (const s of this.subscriptions) {
			s.dispose();
		}
	}
}
