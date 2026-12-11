// The workspace's git repositories and their worktrees: which one the views show, and when it
// changed.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { type Git, gitRunner, memoized, tryRun } from './git/exec';
import { listWorktrees } from './git/worktrees';

/** A working tree the views can show: a repository's own, or a worktree linked to it. */
export interface RepoRoot {
	root: string;
	/** the main worktree of its repository (`root` itself unless `linked`) */
	home: string;
	/** a linked worktree */
	linked: boolean;
	/** the checked-out branch; undefined when detached */
	branch?: string;
	head?: string;
}

export class Repositories implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	/** The active repository changed: a checkout, a commit, a fetch, a saved file. Debounced. */
	readonly onDidChange = this.changed.event;

	private entryList: RepoRoot[] = [];
	private activeRoot: string | undefined;
	private discovery = 0;
	/** the worktrees may have changed too: the next settled change looks for them again */
	private stale = false;
	private memo: Git | undefined;
	private watchers: vscode.Disposable[] = [];
	private timer: NodeJS.Timeout | undefined;
	private readonly subscriptions: vscode.Disposable[] = [];

	constructor(private readonly memento: vscode.Memento) {
		this.subscriptions.push(
			vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
			vscode.workspace.onDidSaveTextDocument((doc) => {
				if (this.activeRoot && doc.uri.scheme === 'file' && isInside(this.activeRoot, doc.uri.fsPath)) {
					this.touch();
				}
			}),
			vscode.workspace.onDidCreateFiles(() => this.touch()),
			vscode.workspace.onDidDeleteFiles(() => this.touch()),
			vscode.workspace.onDidRenameFiles(() => this.touch()),
		);
	}

	/** The repositories of the workspace folders, each followed by its linked worktrees. */
	get entries(): readonly RepoRoot[] {
		return this.entryList;
	}

	get roots(): readonly string[] {
		return this.entryList.map((e) => e.root);
	}

	entry(root: string | undefined): RepoRoot | undefined {
		return root === undefined ? undefined : this.entryList.find((e) => samePath(e.root, root));
	}

	/** The main worktree of the repository `root` is a worktree of. */
	home(root: string): string {
		return this.entry(root)?.home ?? root;
	}

	get active(): string | undefined {
		return this.activeRoot;
	}

	private get gitPath(): string {
		const configured = vscode.workspace.getConfiguration('git').get<string | string[]>('path');
		return (Array.isArray(configured) ? configured[0] : configured) || 'git';
	}

	/** git in `root`, uncached. */
	git(root: string): Git {
		return gitRunner(root, this.gitPath);
	}

	/**
	 * git in the active repository. A repeated command is answered from memory until the next
	 * change, so the three views share what they ask.
	 */
	session(): Git | undefined {
		if (!this.activeRoot) {
			return undefined;
		}
		this.memo ??= memoized(this.git(this.activeRoot));
		return this.memo;
	}

	/**
	 * Finds the repositories of the workspace folders, and the worktrees of each: a workspace
	 * folder may itself be the main worktree or a linked one, and the others are listed either way.
	 */
	async discover(): Promise<void> {
		const run = ++this.discovery;
		const found: RepoRoot[] = [];
		const add = (entry: RepoRoot) => {
			if (!found.some((e) => samePath(e.root, entry.root))) {
				found.push(entry);
			}
		};
		let first: string | undefined;
		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			if (folder.uri.scheme !== 'file') {
				continue;
			}
			const top = (await tryRun(this.git(folder.uri.fsPath), ['rev-parse', '--show-toplevel']))?.trim();
			if (!top) {
				continue;
			}
			const root = path.normalize(top);
			first ??= root;
			if (found.some((e) => samePath(e.root, root))) {
				continue;
			}
			// git writes a worktree's path in full, also when it is linked by a relative one
			const trees = await listWorktrees(this.git(root));
			const home = trees[0] ? path.normalize(trees[0].path) : root;
			for (const tree of trees) {
				if (!tree.bare) {
					add({ root: path.normalize(tree.path), home, linked: !tree.main, branch: tree.branch, head: tree.head });
				}
			}
			// a git too old to list worktrees, or a path it writes another way
			add({ root, home: root, linked: false });
		}
		if (run !== this.discovery) {
			return;
		}
		this.entryList = found;
		const remembered = this.memento.get<string>('betterdiff.repository');
		const next = this.entry(remembered)?.root ?? first;
		void vscode.commands.executeCommand('setContext', 'betterdiff.noRepository', found.length === 0);
		void vscode.commands.executeCommand('setContext', 'betterdiff.multipleRepositories', found.length > 1);
		await this.activate(next);
	}

	async select(root: string): Promise<void> {
		await this.memento.update('betterdiff.repository', root);
		await this.activate(root);
	}

	private async activate(root: string | undefined): Promise<void> {
		this.activeRoot = root;
		this.disposeWatchers();
		if (root) {
			await this.watch(root);
		}
		this.invalidate();
	}

	// HEAD moves on a checkout or a commit; refs change on a commit, a fetch or a push.
	private async watch(root: string): Promise<void> {
		const git = this.git(root);
		const gitDir = (await tryRun(git, ['rev-parse', '--absolute-git-dir']))?.trim();
		const commonDir = (await tryRun(git, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim() || gitDir;
		if (!gitDir || !commonDir || this.activeRoot !== root) {
			return;
		}
		// A worktree added or removed, or another one's checkout: the list of worktrees changed.
		const patterns: [string, string, boolean][] = [
			[gitDir, 'HEAD', false], [commonDir, 'packed-refs', false], [commonDir, 'refs/**', false],
			[commonDir, 'HEAD', true], [commonDir, 'worktrees/*', true], [commonDir, 'worktrees/*/HEAD', true],
		];
		for (const [dir, glob, worktrees] of patterns) {
			const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), glob));
			const changed = () => this.touch(worktrees);
			this.watchers.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
		}
	}

	/**
	 * Something changed: forget what git said, and tell the views, once things settle. With
	 * `worktrees`, look for the worktrees again first.
	 */
	touch(worktrees = false): void {
		this.stale ||= worktrees;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			if (this.stale) {
				this.stale = false;
				void this.discover();
			} else {
				this.invalidate();
			}
		}, 400);
	}

	/** Forget what git said and tell the views now. */
	invalidate(): void {
		clearTimeout(this.timer);
		this.memo = undefined;
		this.changed.fire();
	}

	private disposeWatchers(): void {
		for (const w of this.watchers) {
			w.dispose();
		}
		this.watchers = [];
	}

	dispose(): void {
		clearTimeout(this.timer);
		this.disposeWatchers();
		for (const s of this.subscriptions) {
			s.dispose();
		}
		this.changed.dispose();
	}
}

const fold = (p: string) => {
	const n = path.normalize(p).replace(/[\\/]+$/, '');
	return process.platform === 'win32' ? n.toLowerCase() : n;
};

/** The same folder, however it's written (`c:\x` and `C:/x` on Windows). */
export function samePath(a: string, b: string): boolean {
	return fold(a) === fold(b);
}

export function isInside(root: string, file: string): boolean {
	const r = fold(root);
	const f = fold(file);
	return f === r || f.startsWith(r + path.sep);
}
