// Saving the right side of a diff of commits, which is a file as it is at a commit: to the file
// on disk, to a fixup commit right above the commit, or into the commit itself.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type ContentProvider, type SavedEdit, isEditable, revUri } from './content';
import type { Git } from './git/exec';
import { fileAt, short } from './git/model';
import { EditError, type Rewrite, commitTarget, mergeIntoWorkingTree, rewriteCommit } from './git/rewrite';
import { samePath } from './repo';

export type SaveTo = 'workingTree' | 'fixup' | 'amend';

export interface Saved {
	uri: vscode.Uri;
	edit: SavedEdit;
	to: SaveTo;
	/** the commits written; undefined when none were (the working tree, or nothing to change) */
	rewrite?: Rewrite;
}

const plural = (n: number, one: string) => (n === 1 ? `the ${one}` : `the ${n} ${one}s`);

export class EditSaver implements vscode.Disposable {
	/** why each document is being saved: a save doesn't say by itself */
	private readonly reasons = new Map<string, vscode.TextDocumentSaveReason>();
	/** what was picked before the save was started (the Save command) */
	private readonly chosen = new Map<string, SaveTo>();
	/** what to do once the editor has the document down as saved */
	private readonly after = new Map<string, () => void>();
	private readonly subscriptions: vscode.Disposable[];

	constructor(
		private readonly content: ContentProvider,
		private readonly gitFor: (root: string) => Git,
		private readonly setting: () => 'ask' | SaveTo,
		/** the edit is where it was saved to, and the document is no longer dirty */
		private readonly done: (saved: Saved) => void,
	) {
		content.save = (uri, edit) => this.save(uri, edit);
		this.subscriptions = [
			vscode.workspace.onWillSaveTextDocument((e) => {
				if (isEditable(e.document.uri)) {
					this.reasons.set(e.document.uri.toString(), e.reason);
				}
			}),
			vscode.workspace.onDidSaveTextDocument((doc) => this.settle(doc.uri.toString())),
		];
	}

	private settle(key: string): void {
		const run = this.after.get(key);
		this.after.delete(key);
		run?.();
	}

	/**
	 * Save, for the diff in front: asks where to first, so that choosing nothing is no failed
	 * save. Any other document is saved as ever.
	 */
	async saveActive(): Promise<void> {
		const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
		const uri = input instanceof vscode.TabInputTextDiff ? input.modified : undefined;
		const doc = uri && isEditable(uri) ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) : undefined;
		if (!uri || !doc) {
			await vscode.commands.executeCommand('workbench.action.files.save');
			return;
		}
		if (!doc.isDirty) {
			return;
		}
		const q = JSON.parse(uri.query) as { root: string; rev: string };
		const to = this.setting() === 'ask' ? await this.choose(q.root, q.rev, uri.path.slice(1)) : undefined;
		if (this.setting() === 'ask' && !to) {
			return;
		}
		if (to) {
			this.chosen.set(uri.toString(), to);
		}
		try {
			await doc.save();
		} finally {
			this.chosen.delete(uri.toString());
		}
	}

	private async choose(root: string, rev: string, file: string): Promise<SaveTo | undefined> {
		const target = await commitTarget(this.gitFor(root), rev);
		const items: (vscode.QuickPickItem & { to: SaveTo })[] = [{
			to: 'workingTree', label: '$(file) Save to the working tree',
			detail: `Merges the edit into ${file} on disk, keeping what changed there since ${short(rev)}. No commit changes.`,
		}];
		if (typeof target !== 'string') {
			const after = target.later ? plural(target.later, 'commit') + ' after it' : undefined;
			items.push({
				to: 'fixup', label: `$(git-commit) Add a fixup commit above ${target.short} ${target.subject}`,
				detail: after ? `Rewrites ${after}, on top of the fixup.` : 'A new commit, on top of what is checked out.',
			}, {
				to: 'amend', label: `$(edit) Amend ${target.short} ${target.subject}`,
				detail: after ? `Rewrites the commit, and ${after}.` : 'Rewrites the commit.',
			});
		}
		const picked = await vscode.window.showQuickPick(items, {
			title: `Save the edit of ${path.basename(file)} at ${short(rev)}`,
			placeHolder: typeof target === 'string' ? `It can't be committed: ${target}` : 'Where the edit goes',
		});
		return picked?.to;
	}

	// What the file system does with a save. Rejecting fails the save: the document stays dirty.
	private async save(uri: vscode.Uri, edit: SavedEdit): Promise<void> {
		const key = uri.toString();
		const reason = this.reasons.get(key);
		this.reasons.delete(key);
		const git = this.gitFor(edit.root);
		if ((await fileAt(git, edit.rev, edit.path)).includes('�')) {
			throw new EditError(`${edit.path} is not UTF-8 text at ${short(edit.rev)}: it can't be saved from here.`);
		}
		let to = this.chosen.get(key) ?? (this.setting() === 'ask' ? undefined : this.setting() as SaveTo);
		if (!to) {
			if (reason !== undefined && reason !== vscode.TextDocumentSaveReason.Manual) {
				throw new EditError('Auto save can\'t choose where the edit of a commit goes. Save it yourself, or set betterdiff.edit.saveTo.');
			}
			to = await this.choose(edit.root, edit.rev, edit.path);
			if (!to) {
				throw new EditError('Nothing was chosen to save the edit to.');
			}
		}
		let rewrite: Rewrite | undefined;
		let then: (() => void) | undefined;
		if (to === 'workingTree') {
			then = await this.toWorkingTree(git, edit);
		} else {
			rewrite = await rewriteCommit(git, edit.rev, edit.path, edit.text, to);
			const was = short(edit.rev);
			vscode.window.setStatusBarMessage(!rewrite ? `${was} already has this text`
				: (to === 'amend' ? `$(edit) Amended ${was} as ${short(rewrite.commit)}` : `$(git-commit) Added fixup ${short(rewrite.commit)} above ${was}`)
					+ (rewrite.replayed ? `, and replayed ${plural(rewrite.replayed, 'commit')} after it` : '')
					+ (rewrite.branches.length ? ` (moved ${rewrite.branches.join(', ')})` : ''), 8000);
		}
		const saved: Saved = { uri, edit, to, rewrite };
		this.after.set(key, () => {
			then?.();
			this.done(saved);
		});
		// a save that is not a document's (workspace.fs) is never announced
		setTimeout(() => this.settle(key), 2000);
	}

	// Writes the edit to the file on disk, merged with what changed there. What it returns is
	// for when the save is over.
	private async toWorkingTree(git: Git, edit: SavedEdit): Promise<() => void> {
		const file = vscode.Uri.file(path.join(edit.root, edit.path));
		if (vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'file' && samePath(d.uri.fsPath, file.fsPath))) {
			throw new EditError(`${edit.path} has unsaved changes in another editor: save or revert them first.`);
		}
		const merged = await mergeIntoWorkingTree(git, edit.rev, edit.path, edit.text);
		if (merged.conflicts) {
			const resolve = 'Resolve in Merge Editor';
			const picked = await vscode.window.showWarningMessage(
				`Your edit conflicts with ${edit.path} on disk in ${merged.conflicts === 1 ? 'one place' : `${merged.conflicts} places`}.`,
				{ modal: true, detail: 'The file on disk gets conflict markers until they are resolved. The merge editor has the file as it is now as "Working tree".' },
				resolve,
			);
			if (picked !== resolve) {
				throw new EditError('The edit was not saved.');
			}
		}
		await vscode.workspace.fs.writeFile(file, new TextEncoder().encode(merged.text));
		if (!merged.conflicts) {
			return () => {
				const open = 'Open File';
				void vscode.window.showInformationMessage(`Saved to ${edit.path} in the working tree.`, open).then((picked) => {
					if (picked === open) {
						void vscode.window.showTextDocument(file);
					}
				});
			};
		}
		// The workbench's own command, as the built-in Git extension opens a conflicted file: it
		// sees the markers in the result and merges again, leaving the conflicts to resolve.
		return () => void vscode.commands.executeCommand('_open.mergeEditor', {
			base: revUri(edit.root, edit.rev, edit.path, 'edit'),
			input1: { uri: this.content.blockUri(edit.path, merged.ours), title: 'Working tree', description: 'as it was on disk' },
			input2: { uri: this.content.blockUri(edit.path, edit.text), title: 'Your edit', description: `of ${short(edit.rev)}` },
			output: file,
		});
	}

	dispose(): void {
		this.content.save = undefined;
		for (const s of this.subscriptions) {
			s.dispose();
		}
	}
}
