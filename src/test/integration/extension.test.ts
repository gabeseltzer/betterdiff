// Runs inside VS Code, in the stacked repository .vscode-test.mjs makes (feature-3 checked out).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../../extension';
import { git, lines } from '../repo';
import type { ComparisonNode, FileNode, Node } from '../../views/nodes';

async function until<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 15000): Promise<T> {
	const end = Date.now() + timeoutMs;
	for (; ;) {
		const value = await probe();
		if (value !== undefined && value !== false) {
			return value;
		}
		if (Date.now() > end) {
			throw new Error(`timed out waiting for ${what}`);
		}
		await new Promise((r) => setTimeout(r, 100));
	}
}

const activeDiff = () => {
	const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
	return tab?.input instanceof vscode.TabInputTextDiff ? { label: tab.label, original: tab.input.original, modified: tab.input.modified } : undefined;
};
const diffNamed = (start: string) => until(`a diff of ${start}`, () => {
	const diff = activeDiff();
	return diff?.label.startsWith(start) ? diff : undefined;
});
const editorOf = (uri: vscode.Uri) => until(`an editor on ${uri.path}`, () => vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString()));

suite('Better Diff in VS Code', () => {
	let api: Api;
	const label = (n: Node) => (n.kind === 'commit' ? n.commit.subject : n.kind === 'folder' ? n.folder.name : n.kind === 'file' ? n.change.path : n.label);
	const fileIn = async (owner: Node, path: string, view: keyof Api['views']): Promise<FileNode> => {
		await api.views[view].getChildren(owner);
		const file = (owner as ComparisonNode).files!.find((f) => f.change.path === path);
		assert.ok(file, `${path} in ${label(owner)}`);
		return file;
	};

	suiteSetup(async () => {
		const extension = vscode.extensions.getExtension<Api>('gabeseltzer.betterdiff');
		assert.ok(extension, 'the extension is installed');
		api = await extension.activate();
	});

	teardown(() => vscode.commands.executeCommand('workbench.action.closeAllEditors'));

	test('the three views list the branch, its stack and its commits', async () => {
		assert.deepEqual((await api.views.branch.getChildren()).map(label), ['feature-3 ↔ origin/master', 'feature-3 is not on the remote']);
		assert.deepEqual((await api.views.stack.getChildren()).map(label).slice(0, 3), ['feature-3', 'feature-2', 'feature-1']);
		assert.deepEqual((await api.views.commits.getChildren()).map(label), ['one a', 'one b', 'one c', 'two a', 'three a']);
	});

	test('the Commits view draws the graph of the stack, and opens a commit to its files', async () => {
		await vscode.commands.executeCommand('betterdiff.commits.focus');
		// five commits and the commit of origin/master they are stacked on
		await until('the graph in the webview', () => api.graph.rendered?.rows === 6 && api.graph.rendered.files === 0);
		// Next Commit starts the walk at the first commit: the graph opens it and shows its file
		await vscode.commands.executeCommand('betterdiff.nextCommit');
		await diffNamed('one.ts');
		await until('the commit open in the graph', () => api.graph.rendered?.files === 1);
		await vscode.commands.executeCommand('betterdiff.nextCommit');
		await diffNamed('README.md');
		await until('the next commit open as well', () => api.graph.rendered?.files === 2);
	});

	test('a file opens as a side-by-side diff of two revisions, and Next / Previous File walk the list', async () => {
		const [, layer] = await api.views.stack.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
		const diff = await diffNamed('b.ts (feature-1 ↔ feature-2)');
		assert.equal((await editorOf(diff.original)).document.getText(), '// b\nexport const b = 2;\n');
		assert.match((await editorOf(diff.modified)).document.getText(), /export function alpha/);

		await vscode.commands.executeCommand('betterdiff.previousFile');
		await diffNamed('a.ts (feature-1 ↔ feature-2)');
		await vscode.commands.executeCommand('betterdiff.nextFile');
		await diffNamed('b.ts (feature-1 ↔ feature-2)');
	});

	test('moved code is marked on both sides, and the move can be followed and compared', async () => {
		const [, layer] = await api.views.stack.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
		const diff = await diffNamed('b.ts');
		const right = await editorOf(diff.modified);
		const side = await until('the moved block on the right', () => {
			const s = api.decorator.sideOf(right);
			return s?.annotations.length ? s : undefined;
		});
		assert.equal(side.side, 'right');
		assert.deepEqual([side.annotations[0].start, side.annotations[0].count, side.annotations[0].other.path], [4, 5, 'src/a.ts']);

		// from the block in b.ts to where it was in a.ts, on the left side
		await vscode.commands.executeCommand('betterdiff.goToMove', side.uri, side.otherUri, side.annotations[0].id);
		const source = await diffNamed('a.ts');
		const left = await editorOf(source.original);
		assert.equal(left.selection.active.line, 2, 'the cursor is on the first moved line');
		const leftSide = await until('the moved block on the left', () => {
			const s = api.decorator.sideOf(left);
			return s?.annotations.length ? s : undefined;
		});
		assert.equal(leftSide.side, 'left');

		await vscode.commands.executeCommand('betterdiff.compareMove', leftSide.uri, leftSide.otherUri, leftSide.annotations[0].id);
		const blocks = await diffNamed('Moved: a.ts:3-7 ↔ b.ts:4-8');
		assert.equal((await editorOf(blocks.original)).document.getText(), (await editorOf(blocks.modified)).document.getText());
	});

	test('Next Commit starts a walk through the commits, and goes on from one to the next', async () => {
		await vscode.commands.executeCommand('betterdiff.nextCommit');
		const first = await diffNamed('one.ts');
		assert.equal((await editorOf(first.original)).document.getText(), '', 'the file is new in this commit');
		await vscode.commands.executeCommand('betterdiff.nextCommit');
		await diffNamed('README.md');
		// Next File at a commit's last file goes on into the next commit
		await vscode.commands.executeCommand('betterdiff.nextFile');
		await diffNamed('one.ts');
		await vscode.commands.executeCommand('betterdiff.previousCommit');
		await diffNamed('README.md');
	});

	test('the sides of a commit are a read-only file system, so breadcrumbs show and list each folder at the commit', async () => {
		const commit = (await api.views.commits.getChildren()).find((n) => label(n) === 'three a')!;
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(commit, 'src/deep/nested/three.ts', 'commits'));
		const { modified } = await diffNamed('three.ts');
		assert.equal(modified.scheme, 'betterdiff');
		assert.deepEqual(await vscode.workspace.fs.stat(modified), { type: vscode.FileType.File, ctime: 0, mtime: 0, size: 24, permissions: vscode.FilePermission.Readonly });
		assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(modified)), 'export const three = 3;\n');
		const src = modified.with({ path: '/src' });
		assert.equal((await vscode.workspace.fs.stat(src)).type, vscode.FileType.Directory);
		assert.deepEqual((await vscode.workspace.fs.readDirectory(src)).sort(), [
			['a.ts', vscode.FileType.File], ['b.ts', vscode.FileType.File], ['deep', vscode.FileType.Directory], ['one.ts', vscode.FileType.File],
		]);
		await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(modified, new Uint8Array())));
	});

	test('a language server tells the two sides of a diff apart, so each has its own symbols', async () => {
		const [, layer] = await api.views.stack.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
		const diff = await diffNamed('b.ts (feature-1 ↔ feature-2)');
		const symbols = (uri: vscode.Uri) => until(`symbols of ${uri.path}`, async () => {
			const found = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri);
			return found?.length ? found.map((s) => s.name).sort() : undefined;
		}, 30000);
		assert.deepEqual(await symbols(diff.original), ['b']);
		assert.deepEqual(await symbols(diff.modified), ['alpha', 'b']);
	});

	test('the working tree is the right side of the branch comparison, as the real file', async () => {
		const [base] = await api.views.branch.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(base, 'src/b.ts', 'branch'));
		const diff = await diffNamed('b.ts');
		assert.match(diff.label, /↔ working tree\)$/);
		assert.equal(diff.modified.scheme, 'file');
	});

	test('Open File, from a diff of two commits, opens the file on disk at the cursor', async () => {
		const [, layer] = await api.views.stack.getChildren();
		// with the cursor in the right side, on its fourth line
		await api.opener.show(await fileIn(layer, 'src/b.ts', 'stack'), { reveal: { side: 'right', line: 4 } });
		const diff = await diffNamed('b.ts (feature-1 ↔ feature-2)');
		await until('the cursor in the right side', () => {
			const e = vscode.window.activeTextEditor;
			return e?.document.uri.toString() === diff.modified.toString() && e.selection.active.line === 3;
		});
		// as the button on the diff's title bar runs it: with the document, not a row
		await vscode.commands.executeCommand('betterdiff.openWorkingFile', diff.modified);
		const editor = await until('the file itself', () => {
			const e = vscode.window.activeTextEditor;
			return e?.document.uri.scheme === 'file' && e.document.uri.path.endsWith('/src/b.ts') && !activeDiff() ? e : undefined;
		});
		assert.equal(editor.selection.active.line, 3);
	});

	// last: it moves master, and puts everything back
	test('a file of a rebased branch opens in the merge editor, the file on disk as the result', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const run = (...args: string[]) => git(root, ...args);
		const write = (text: string) => fs.writeFileSync(path.join(root, 'README.md'), text);
		const master = run('rev-parse', 'master');
		const commit = (message: string, text: string) => {
			write(text);
			run('commit', '-q', '-a', '-m', message);
		};
		try {
			run('checkout', '-q', '-b', 'rebased', 'master');
			commit('mine', lines('# test, mine'));
			run('push', '-q', '-u', 'origin', 'rebased');
			run('checkout', '-q', 'master');
			commit('theirs', lines('# test, theirs'));
			run('push', '-q', 'origin', 'master');
			// as a rebase with the conflict resolved leaves the branch
			run('checkout', '-q', '-B', 'rebased', 'master');
			commit('mine', lines('# test, both'));
			await api.refresh();

			const rebased = await until('the rebased comparison', async () => (await api.views.branch.getChildren()).find((n) => label(n) === 'rebased ↔ origin/rebased rebased'));
			const file = await fileIn(rebased, 'README.md', 'branch');
			assert.equal(file.change.conflict, true);
			assert.equal(api.views.branch.getTreeItem(file).contextValue, 'betterdiff.file.merge');

			// a click opens the merge editor, unless the setting says the diff
			assert.equal(api.views.branch.getTreeItem(file).command?.command, 'betterdiff.openMergeEditor');
			await vscode.commands.executeCommand('betterdiff.toggleConflictView');
			try {
				assert.equal(api.views.branch.getTreeItem(file).command?.command, 'betterdiff.openFile');
			} finally {
				await vscode.commands.executeCommand('betterdiff.toggleConflictView');
			}

			await vscode.commands.executeCommand('betterdiff.openMergeEditor', file);
			// (the stable API has no type for a merge editor's tab: it is a tab that is no diff)
			const tab = await until('the merge editor', () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active && /README\.md/.test(active.label) && !(active.input instanceof vscode.TabInputTextDiff) && !(active.input instanceof vscode.TabInputText) ? active : undefined;
			});
			assert.match(tab.label, /^Merging: /);
			// its three sides are our documents
			const sides = await until('the three sides', () => {
				const docs = vscode.workspace.textDocuments.filter((d) => d.uri.scheme === 'betterdiff' && d.uri.query.includes('"vs":"merge"'));
				return docs.length === 3 ? docs : undefined;
			});
			assert.deepEqual(sides.map((d) => d.getText()).sort(), ['# test, mine\n', '# test, theirs\n', '# test\n'].sort());
			// the resolution is what the result shows: opening it changed nothing
			const result = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'README.md')));
			await new Promise((r) => setTimeout(r, 1500));
			assert.equal(result.getText(), '# test, both\n');
			assert.equal(result.isDirty, false);
		} finally {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			run('checkout', '-q', '-f', 'feature-3');
			run('branch', '-q', '-f', 'master', master);
			run('push', '-q', '-f', 'origin', 'master');
			run('branch', '-q', '-D', 'rebased');
			run('push', '-q', 'origin', '--delete', 'rebased');
			await api.refresh();
		}
	});
});
