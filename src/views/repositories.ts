// The Repositories view, in the manner of the Source Control view's own: the workspace's
// repositories, each with its worktrees under it, and the one the views show selected.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { short } from '../git/model';
import { type RepoRoot, type Repositories, samePath } from '../repo';

/** What is checked out; in a flat list, also what a linked worktree is linked to ("feature-1 · worktree of app"). */
export function describeRoot(entry: RepoRoot, flat = false): string {
	const at = entry.branch ?? (entry.head ? `detached at ${short(entry.head)}` : undefined);
	return [at, flat && entry.linked ? `worktree of ${path.basename(entry.home)}` : undefined].filter(Boolean).join(' · ');
}

/** The icons the Source Control view gives a repository and a worktree. */
export const rootIcon = (entry: RepoRoot) => (entry.linked ? 'worktree' : 'repo');

export class RepositoriesProvider implements vscode.TreeDataProvider<RepoRoot> {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;

	constructor(private readonly repos: Repositories) { }

	refresh(): void {
		this.changed.fire();
	}

	/** A worktree is under its repository, when that is listed (a bare one isn't). */
	getParent(entry: RepoRoot): RepoRoot | undefined {
		return entry.linked ? this.repos.entry(entry.home) : undefined;
	}

	getChildren(entry?: RepoRoot): RepoRoot[] {
		return this.repos.entries.filter((e) => {
			const parent = this.getParent(e);
			return entry ? parent !== undefined && samePath(parent.root, entry.root) : parent === undefined;
		});
	}

	getTreeItem(entry: RepoRoot): vscode.TreeItem {
		const item = new vscode.TreeItem(path.basename(entry.root), this.getChildren(entry).length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
		item.id = entry.root;
		item.description = describeRoot(entry);
		// both in full: a narrow panel cuts the row's short
		item.tooltip = [entry.root, describeRoot(entry)].filter(Boolean).join('\n');
		item.iconPath = new vscode.ThemeIcon(rootIcon(entry));
		item.contextValue = entry.linked ? 'betterdiff.root.worktree' : 'betterdiff.root.repository';
		item.command = { command: 'betterdiff.selectRepository', title: 'Show in Better Diff', arguments: [entry.root] };
		return item;
	}
}
