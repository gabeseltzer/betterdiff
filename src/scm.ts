// Following the Source Control view: the repository (or worktree) selected there is the one the
// views show. Only that way round: VS Code tells an extension which repositories are selected,
// and offers nothing to select one. No vscode import but for types.
import type * as vscode from 'vscode';

/** The part of the built-in git extension's API (vscode.git, version 1) this needs. */
export interface ScmRepository {
	readonly rootUri: { readonly fsPath: string };
	readonly ui: { readonly selected: boolean; readonly onDidChange: vscode.Event<void> };
}

export interface ScmApi {
	readonly repositories: readonly ScmRepository[];
	readonly onDidOpenRepository: vscode.Event<ScmRepository>;
	readonly onDidCloseRepository: vscode.Event<ScmRepository>;
}

export interface GitExtension {
	readonly enabled: boolean;
	readonly onDidChangeEnablement: vscode.Event<boolean>;
	getAPI(version: 1): ScmApi;
}

/**
 * Calls `follow` with a repository's root when selecting makes it the only one selected in the
 * Source Control view. What is selected when this starts is not followed (the views keep what
 * they showed last), and neither is a repository left alone by the others opening or closing.
 */
export class SelectionFollower {
	private readonly subscriptions: vscode.Disposable[] = [];
	private readonly perRepository = new Map<ScmRepository, vscode.Disposable>();
	private timer: NodeJS.Timeout | undefined;
	/** a selection changed since the last look */
	private selecting = false;
	/** the root last seen selected alone */
	private only: string | undefined;

	constructor(private readonly api: ScmApi, private readonly follow: (root: string) => void, private readonly settleMs = 150) {
		this.subscriptions.push(
			api.onDidOpenRepository((r) => {
				this.watch(r);
				this.changed();
			}),
			api.onDidCloseRepository((r) => {
				this.perRepository.get(r)?.dispose();
				this.perRepository.delete(r);
				this.changed();
			}),
		);
		api.repositories.forEach((r) => this.watch(r));
		this.changed();
	}

	private watch(repository: ScmRepository): void {
		if (!this.perRepository.has(repository)) {
			this.perRepository.set(repository, repository.ui.onDidChange(() => {
				this.selecting = true;
				this.changed();
			}));
		}
	}

	// Selecting one repository deselects the others one event at a time, and repositories open
	// one by one: look once things settle.
	private changed(): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.look(), this.settleMs);
	}

	private look(): void {
		const selected = this.api.repositories.filter((r) => r.ui.selected);
		const only = this.api.repositories.length > 1 && selected.length === 1 ? selected[0].rootUri.fsPath : undefined;
		const before = this.only;
		const selecting = this.selecting;
		this.selecting = false;
		this.only = only;
		if (selecting && only !== undefined && only !== before) {
			this.follow(only);
		}
	}

	dispose(): void {
		clearTimeout(this.timer);
		for (const s of [...this.subscriptions, ...this.perRepository.values()]) {
			s.dispose();
		}
		this.perRepository.clear();
	}
}
