// What changed since a commit was viewed, marked in the merge editor's panes as the diff editor
// marks a change. The merge editor frames a place where the commit and its amend both changed
// something as one conflict and says no more: here the lines the amend took out are red in the
// commit as it was viewed, the ones it put in green in the commit as it is, and within a line that
// was changed, the part of it that was.
import * as vscode from 'vscode';
import { type Git, tryRun } from './git/exec';

/** Lines of the old side (from `oldStart`, 1-based) in place of which the new side has its own. */
export interface LineHunk {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
}

/** The hunks between two files, each named as git names a file at a commit or in a tree (`rev:path`). */
export async function lineHunks(git: Git, before: string, after: string): Promise<LineHunk[]> {
	const out = await tryRun(git, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', before, after]);
	return [...(out ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
		oldStart: Number(m[1]), oldCount: Number(m[2] ?? 1), newStart: Number(m[3]), newCount: Number(m[4] ?? 1),
	}));
}

interface Marks {
	side: 'old' | 'new';
	lines: vscode.Range[];
	text: vscode.Range[];
}

/** The part of each of two lines that isn't the same at their start and end. */
function changedPart(a: string, b: string): [number, number, number, number] {
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) {
		start++;
	}
	let end = 0;
	while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) {
		end++;
	}
	return [start, a.length - end, start, b.length - end];
}

export class ThreeWayDecorator implements vscode.Disposable {
	private readonly types = {
		old: {
			lines: vscode.window.createTextEditorDecorationType({
				isWholeLine: true, backgroundColor: new vscode.ThemeColor('diffEditor.removedLineBackground'),
				overviewRulerColor: new vscode.ThemeColor('diffEditorOverview.removedForeground'), overviewRulerLane: vscode.OverviewRulerLane.Full,
			}),
			text: vscode.window.createTextEditorDecorationType({ backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground') }),
		},
		new: {
			lines: vscode.window.createTextEditorDecorationType({
				isWholeLine: true, backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
				overviewRulerColor: new vscode.ThemeColor('diffEditorOverview.insertedForeground'), overviewRulerLane: vscode.OverviewRulerLane.Full,
			}),
			text: vscode.window.createTextEditorDecorationType({ backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground') }),
		},
	};
	private readonly marks = new Map<string, Marks>();
	private readonly subscription = vscode.window.onDidChangeVisibleTextEditors(() => this.apply());

	/** `hunks` are from the document `viewed` (the commit as it was viewed) to `now` (as it is). */
	async register(viewed: vscode.Uri, now: vscode.Uri, hunks: LineHunk[]): Promise<void> {
		const [before, after] = await Promise.all([viewed, now].map((uri) => vscode.workspace.openTextDocument(uri)));
		const old: Marks = { side: 'old', lines: [], text: [] };
		const fresh: Marks = { side: 'new', lines: [], text: [] };
		const whole = (document: vscode.TextDocument, start: number, count: number) => new vscode.Range(start - 1, 0, Math.min(start + count - 2, document.lineCount - 1), 0);
		for (const h of hunks) {
			if (h.oldCount > 0) {
				old.lines.push(whole(before, h.oldStart, h.oldCount));
			}
			if (h.newCount > 0) {
				fresh.lines.push(whole(after, h.newStart, h.newCount));
			}
			// as many lines as there were: each is the one in its place, changed
			if (h.oldCount === h.newCount) {
				for (let i = 0; i < h.oldCount; i++) {
					const [a, b] = [h.oldStart - 1 + i, h.newStart - 1 + i];
					if (a >= before.lineCount || b >= after.lineCount) {
						break;
					}
					const [from, to, newFrom, newTo] = changedPart(before.lineAt(a).text, after.lineAt(b).text);
					if (to > from) {
						old.text.push(new vscode.Range(a, from, a, to));
					}
					if (newTo > newFrom) {
						fresh.text.push(new vscode.Range(b, newFrom, b, newTo));
					}
				}
			}
		}
		this.marks.set(viewed.toString(), old);
		this.marks.set(now.toString(), fresh);
		// the oldest go once there are many: a closed tab doesn't need its marks
		for (const key of this.marks.keys()) {
			if (this.marks.size <= 40) {
				break;
			}
			this.marks.delete(key);
		}
		this.apply();
	}

	private apply(): void {
		for (const editor of vscode.window.visibleTextEditors) {
			const marks = this.marks.get(editor.document.uri.toString());
			if (marks) {
				editor.setDecorations(this.types[marks.side].lines, marks.lines);
				editor.setDecorations(this.types[marks.side].text, marks.text);
			}
		}
	}

	dispose(): void {
		this.subscription.dispose();
		for (const side of Object.values(this.types)) {
			side.lines.dispose();
			side.text.dispose();
		}
	}
}
