// Saving the right side of a diff of commits, which is a file as it is at a commit: to the file
// on disk, to a fixup commit right above the commit, or into the commit itself.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type ContentProvider, type SavedEdit, isEditable, revUri } from './content';
import type { Git } from './git/exec';
import { fileAt, short } from './git/model';
import { type CommitTarget, EditError, type How, type Rewrite, commitTarget, mergeIntoWorkingTree, rewriteCommit, writersOf } from './git/rewrite';
import { samePath } from './repo';

export type SaveTo = 'workingTree' | How;

/** Where an edit goes, and for a commit, which one: the one open, or the one that wrote the lines. */
interface Choice {
	to: SaveTo;
	target?: string;
}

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
	private readonly chosen = new Map<string, Choice>();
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
		const q = JSON.parse(uri.query) as { root: string; rev: string; vs?: string };
		const to = this.setting() === 'ask' ? await this.choose({ root: q.root, rev: q.rev, vs: q.vs, path: uri.path.slice(1), text: doc.getText() }) : undefined;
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

	/**
	 * The commits an edit can go to: the one open, and the one that wrote the lines it changed,
	 * when that is one other commit of the comparison (in the diff of a whole branch, the commit
	 * open is its tip, whichever commit a line is from).
	 */
	private async targets(edit: SavedEdit): Promise<{ open: CommitTarget | string; wrote?: CommitTarget }> {
		const git = this.gitFor(edit.root);
		const open = await commitTarget(git, edit.rev);
		if (typeof open === 'string' || !edit.vs) {
			return { open };
		}
		const writers = await writersOf(git, edit.vs, { rev: edit.rev, file: edit.path, text: edit.text }).catch(() => []);
		const wrote = writers.length === 1 && writers[0] !== open.sha ? await commitTarget(git, writers[0]) : undefined;
		return { open, wrote: typeof wrote === 'string' ? undefined : wrote };
	}

	private async choose(edit: SavedEdit): Promise<Choice | undefined> {
		type Item = vscode.QuickPickItem & { choice?: Choice };
		const { open, wrote } = await this.targets(edit);
		const items: Item[] = [{
			choice: { to: 'workingTree' }, label: '$(file) Save to the working tree',
			detail: `Merges the edit into ${edit.path} on disk, keeping what changed there since ${short(edit.rev)}. No commit changes.`,
		}];
		// what a remote has of the commits a choice rewrites
		const force = (pushed: number) => (pushed ? ` $(warning) ${pushed === 1 ? 'One of them is' : `${pushed} of them are`} on a remote already: pushing takes a force push.` : '');
		const offer = (target: CommitTarget, heading: string) => {
			const name = `${target.short} ${target.subject}`;
			const after = plural(target.later, 'commit') + ' after it';
			items.push({ kind: vscode.QuickPickItemKind.Separator, label: heading });
			if (target.later) {
				items.push({
					choice: { to: 'fixupTip', target: target.sha }, label: `$(git-commit) Add a fixup commit at the tip, for ${name}`,
					detail: 'A new commit on top of what is checked out: no commit is rewritten. git rebase --autosquash folds it in.',
				});
			}
			items.push({
				choice: { to: 'fixup', target: target.sha }, label: `$(git-commit) Add a fixup commit ${target.later ? 'right above' : 'for'} ${name}`,
				detail: target.later ? `Rewrites ${after}, on top of the fixup.${force(target.pushed.later)}` : 'A new commit on top of what is checked out: no commit is rewritten.',
			}, {
				choice: { to: 'amend', target: target.sha }, label: `$(edit) Amend ${name}`,
				detail: (target.later ? `Rewrites the commit and ${after}.` : 'Rewrites the commit.') + force(target.pushed.later + (target.pushed.self ? 1 : 0)).replace('One of them is', target.later ? 'One of them is' : 'It is'),
			});
		};
		if (wrote) {
			offer(wrote, 'The commit that wrote the lines you changed');
		}
		if (typeof open !== 'string') {
			offer(open, wrote ? 'The commit open in this diff' : 'Commit it');
		}
		const picked = await vscode.window.showQuickPick(items, {
			title: `Save the edit of ${path.basename(edit.path)} at ${short(edit.rev)}`,
			placeHolder: typeof open === 'string' ? `It can't be committed: ${open}` : 'Where the edit goes',
		});
		return picked?.choice;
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
		let choice = this.chosen.get(key);
		const setting = this.setting();
		if (!choice && setting !== 'ask') {
			// as the picker would list first: the commit that wrote the lines, else the one open
			choice = { to: setting, target: setting === 'workingTree' ? undefined : (await this.targets(edit)).wrote?.sha };
		}
		if (!choice) {
			if (reason !== undefined && reason !== vscode.TextDocumentSaveReason.Manual) {
				throw new EditError('Auto save can\'t choose where the edit of a commit goes. Save it yourself, or set betterdiff.edit.saveTo.');
			}
			choice = await this.choose(edit);
			if (!choice) {
				throw new EditError('Nothing was chosen to save the edit to.');
			}
		}
		const { to } = choice;
		let rewrite: Rewrite | undefined;
		let then: (() => void) | undefined;
		if (to === 'workingTree') {
			then = await this.toWorkingTree(git, edit);
		} else {
			const target = choice.target ?? edit.rev;
			rewrite = await rewriteCommit(git, { rev: edit.rev, file: edit.path, text: edit.text }, to, target);
			const was = short(target);
			vscode.window.setStatusBarMessage(!rewrite ? `${was} already has this text`
				: (to === 'amend' ? `$(edit) Amended ${was} as ${short(rewrite.commit)}` : `$(git-commit) Added fixup ${short(rewrite.commit)} ${to === 'fixup' ? 'above' : 'at the tip, for'} ${was}`)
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
