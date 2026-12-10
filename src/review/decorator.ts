// Dims, in a diff, the lines that commits already reviewed wrote (on the right) or deleted (on the
// left): what is left to look at in a comparison stands out, wherever in the branch the reviewed
// commits are.
import * as vscode from 'vscode';

export interface ReviewedLine {
	/** 1-based */
	line: number;
	/** the commit that wrote it, or deleted it: "1a2b3c4 subject" */
	commit: string;
}

/** What reviewed commits did to a file: the lines they deleted (left) and wrote (right). */
export interface ReviewedSides {
	left: ReviewedLine[];
	right: ReviewedLine[];
}

const pair = (left: vscode.Uri, right: vscode.Uri) => `${left.toString()}\n${right.toString()}`;

export class ReviewDecorator implements vscode.Disposable {
	// by the two documents of a diff
	private readonly diffs = new Map<string, ReviewedSides>();
	private readonly dim = vscode.window.createTextEditorDecorationType({ isWholeLine: true, opacity: '0.5' });
	private readonly subscriptions: vscode.Disposable[];

	constructor() {
		this.subscriptions = [
			this.dim,
			vscode.window.onDidChangeVisibleTextEditors(() => this.refresh()),
			vscode.window.tabGroups.onDidChangeTabs(() => this.refresh()),
		];
	}

	register(left: vscode.Uri, right: vscode.Uri, sides: ReviewedSides): void {
		this.diffs.set(pair(left, right), sides);
		this.refresh();
	}

	prune(isOpen: (left: string, right: string) => boolean): void {
		for (const key of [...this.diffs.keys()]) {
			const [left, right] = key.split('\n');
			if (!isOpen(left, right)) {
				this.diffs.delete(key);
			}
		}
	}

	/** The lines dimmed in the diff of these two documents (for the tests). */
	lines(left: vscode.Uri, right: vscode.Uri): ReviewedSides {
		return this.diffs.get(pair(left, right)) ?? { left: [], right: [] };
	}

	refresh(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			editor.setDecorations(this.dim, this.rangesFor(editor));
		}
	}

	private rangesFor(editor: vscode.TextEditor): vscode.DecorationOptions[] {
		const uri = editor.document.uri.toString();
		// only as a side of the diff in front: the same file may be open on its own
		for (const group of vscode.window.tabGroups.all) {
			const input = group.activeTab?.input;
			if (!(input instanceof vscode.TabInputTextDiff) || (editor.viewColumn !== undefined && editor.viewColumn !== group.viewColumn)) {
				continue;
			}
			const sides = this.diffs.get(pair(input.original, input.modified));
			const onRight = input.modified.toString() === uri;
			if (sides && (onRight || input.original.toString() === uri)) {
				const last = editor.document.lineCount;
				return (onRight ? sides.right : sides.left).filter((l) => l.line <= last).map((l) => ({
					range: new vscode.Range(l.line - 1, 0, l.line - 1, 0),
					hoverMessage: `${onRight ? 'Reviewed in' : 'Deleted by the reviewed'} ${l.commit}`,
				}));
			}
		}
		return [];
	}

	dispose(): void {
		for (const s of this.subscriptions) {
			s.dispose();
		}
	}
}
