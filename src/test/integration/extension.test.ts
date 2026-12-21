// Runs inside VS Code, in the stacked repository .vscode-test.mjs makes (feature-3 checked out).
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../../extension';
import { git, lines } from '../repo';
import type { CommitNode, ComparisonNode, FileNode, Node } from '../../views/nodes';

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

	test('the views list the review, the branch, its stack and its commits', async () => {
		assert.deepEqual((await api.views.review.getChildren()).map(label), ['Branch changes']);
		assert.deepEqual((await api.views.branch.getChildren()).map(label), ['All changes', 'feature-3 is not on the remote']);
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
		// a diff that comes to the front has its row selected, however it got there
		const [first, second] = await api.views.commits.getChildren();
		await api.views.commits.getChildren(first);
		await api.views.commits.getChildren(second);
		const [one, readme] = [first, second].map((c) => (c as CommitNode).files![0]);
		assert.deepEqual([one, readme].map((f) => f.change.path.split('/').pop()), ['one.ts', 'README.md']);
		await until('the row of the diff in front selected', () => api.graph.rendered?.selected === readme.id);
		await api.opener.show(one);
		await until('the row of the diff come back to selected', () => api.graph.rendered?.selected === one.id);
	});

	test('a file opens as a side-by-side diff of two revisions, and Next / Previous File walk the list', async () => {
		const [, layer] = await api.views.stack.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
		const diff = await diffNamed('b.ts · 2 of 2 · feature-2');
		assert.equal((await editorOf(diff.original)).document.getText(), '// b\nexport const b = 2;\n');
		assert.match((await editorOf(diff.modified)).document.getText(), /export function alpha/);

		await vscode.commands.executeCommand('betterdiff.previousFile');
		await diffNamed('a.ts · 1 of 2 · feature-2');
		await vscode.commands.executeCommand('betterdiff.nextFile');
		await diffNamed('b.ts · 2 of 2 · feature-2');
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

	test('the sides of a commit are a file system, so breadcrumbs show and list each folder at the commit; only the right side can be written', async () => {
		const commit = (await api.views.commits.getChildren()).find((n) => label(n) === 'three a')!;
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(commit, 'src/deep/nested/three.ts', 'commits'));
		const { original, modified } = await diffNamed('three.ts');
		assert.equal(modified.scheme, 'betterdiff');
		const stat = await vscode.workspace.fs.stat(modified);
		assert.deepEqual([stat.type, stat.size, stat.permissions], [vscode.FileType.File, 24, undefined]);
		assert.equal((await vscode.workspace.fs.stat(original)).permissions, vscode.FilePermission.Readonly);
		assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(modified)), 'export const three = 3;\n');
		const src = modified.with({ path: '/src' });
		assert.equal((await vscode.workspace.fs.stat(src)).type, vscode.FileType.Directory);
		assert.deepEqual((await vscode.workspace.fs.readDirectory(src)).sort(), [
			['a.ts', vscode.FileType.File], ['b.ts', vscode.FileType.File], ['deep', vscode.FileType.Directory], ['one.ts', vscode.FileType.File],
		]);
		await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(original, new Uint8Array())));
	});

	test('a language server tells the two sides of a diff apart, so each has its own symbols', async () => {
		const [, layer] = await api.views.stack.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
		const diff = await diffNamed('b.ts · 2 of 2 · feature-2');
		const symbols = (uri: vscode.Uri) => until(`symbols of ${uri.path}`, async () => {
			const found = await vscode.commands.executeCommand<vscode.DocumentSymbol[] | undefined>('vscode.executeDocumentSymbolProvider', uri);
			return found?.length ? found.map((s) => s.name).sort() : undefined;
		}, 30000);
		assert.deepEqual(await symbols(diff.original), ['b']);
		assert.deepEqual(await symbols(diff.modified), ['alpha', 'b']);
	});

	// What a language's extension answers for a file on disk, and so far only there. Stand-ins for
	// one: providers for Markdown files on disk, with token types and a modifier of their own.
	const fileProviders = (language: string) => {
		const selector = { scheme: 'file', language };
		const legend = new vscode.SemanticTokensLegend(['heading', 'string'], ['shouted']);
		return vscode.Disposable.from(
			vscode.languages.registerDocumentSemanticTokensProvider(selector, {
				provideDocumentSemanticTokens: (document) => {
					const builder = new vscode.SemanticTokensBuilder(legend);
					for (let line = 0; line < document.lineCount; line++) {
						const { text, range } = document.lineAt(line);
						if (text) {
							builder.push(range, text.startsWith('#') ? 'heading' : 'string', text.startsWith('#') ? ['shouted'] : []);
						}
					}
					return builder.build();
				},
			}, legend),
			// the hover says which file was asked
			vscode.languages.registerHoverProvider(selector, { provideHover: (document) => new vscode.Hover(`asked of ${document.uri.fsPath}`) }),
			// the start of the file that was asked, and a place in another one
			vscode.languages.registerDefinitionProvider(selector, {
				provideDefinition: (document) => [
					new vscode.Location(document.uri, new vscode.Position(0, 0)),
					new vscode.Location(vscode.Uri.file(path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'src', 'a.ts')), new vscode.Position(1, 0)),
				],
			}),
		);
	};
	// semantic tokens as [line, character, length, type, modifiers]
	const tokensOf = (uri: vscode.Uri) => until(`semantic tokens of ${uri.path}`, async () => {
		const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>('vscode.provideDocumentSemanticTokensLegend', uri);
		const tokens = legend && await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>('vscode.provideDocumentSemanticTokens', uri);
		if (!legend || !tokens?.data.length) {
			return undefined;
		}
		const found: [number, number, number, string, string[]][] = [];
		let [line, character] = [0, 0];
		for (let i = 0; i < tokens.data.length; i += 5) {
			character = tokens.data[i] === 0 ? character + tokens.data[i + 1] : tokens.data[i + 1];
			line += tokens.data[i];
			found.push([line, character, tokens.data[i + 2], legend.tokenTypes[tokens.data[i + 3]], legend.tokenModifiers.filter((_, bit) => tokens.data[i + 4] & (1 << bit))]);
		}
		return found;
	}, 30000);
	const hoversAt = async (uri: vscode.Uri, line: number, character: number) => {
		const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', uri, new vscode.Position(line, character));
		return hovers.flatMap((h) => h.contents).map((c) => (typeof c === 'string' ? c : c.value));
	};
	const samePath = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

	test('a file at a commit has the semantic tokens, hovers and definitions of a file on disk with its text: the working tree\'s when it is the same, or a copy', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const providers = fileProviders('markdown');
		try {
			// README.md is "# test" before this commit, and since it what is on disk
			const commit = (await api.views.commits.getChildren()).find((n) => label(n) === 'one b')!;
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(commit, 'README.md', 'commits'));
			const { original, modified } = await diffNamed('README.md');
			assert.deepEqual([original.scheme, modified.scheme], ['betterdiff', 'betterdiff']);
			const [before, after] = [(await editorOf(original)).document, (await editorOf(modified)).document];

			// the right side is the file in the working tree
			const file = await api.languages.target(after);
			assert.ok(file && samePath(file.uri.fsPath, path.join(root, 'README.md')), file?.uri.fsPath);
			// the left side is no file of the working tree: a copy, under the same name
			const copy = await api.languages.target(before);
			assert.ok(copy && !samePath(copy.uri.fsPath, path.join(root, 'README.md')) && path.basename(copy.uri.fsPath) === 'README.md', copy?.uri.fsPath);
			assert.ok(path.relative(root, copy.uri.fsPath).startsWith('..'), 'not in the repository');
			assert.equal(fs.readFileSync(copy.uri.fsPath, 'utf8'), '# test\n');

			// the provider's own token type and modifier come through by name
			assert.deepEqual(await tokensOf(original), [[0, 0, 6, 'heading', ['shouted']]]);
			assert.deepEqual(await tokensOf(modified), [[0, 0, 6, 'heading', ['shouted']], [2, 0, 3, 'string', []]]);

			assert.ok((await hoversAt(modified, 0, 2)).some((text) => text === `asked of ${file.uri.fsPath}`));
			assert.ok((await hoversAt(original, 0, 2)).some((text) => text === `asked of ${copy.uri.fsPath}`));

			// a definition in the file that was asked is in the commit's document; any other is where it is
			for (const [uri, asked] of [[modified, file], [original, copy]] as const) {
				const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>('vscode.executeDefinitionProvider', uri, new vscode.Position(0, 2));
				const targets = found.map((l) => ('targetUri' in l ? l.targetUri : l.uri).toString());
				assert.ok(targets.includes(uri.toString()), 'in the diff');
				assert.ok(!targets.includes(asked.uri.toString()), 'not in the file that was asked');
				assert.ok(found.some((l) => samePath(('targetUri' in l ? l.targetUri : l.uri).fsPath, path.join(root, 'src', 'a.ts'))));
			}

			// neither a block of moved code nor the missing side of an added file is a file at a commit
			const added = (await api.views.commits.getChildren()).find((n) => label(n) === 'one a')!;
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(added, 'src/one.ts', 'commits'));
			const missing = (await diffNamed('one.ts')).original;
			assert.equal(await api.languages.target((await editorOf(missing)).document), undefined);

			// off: nothing is asked for a commit's document
			await vscode.workspace.getConfiguration('betterdiff').update('languageFeatures.enabled', false, vscode.ConfigurationTarget.Global);
			await until('language features off', () => !api.languages.enabled);
			assert.equal(await api.languages.target(after), undefined);
			assert.ok(!(await hoversAt(modified, 0, 2)).some((text) => text.startsWith('asked of ')));
		} finally {
			await vscode.workspace.getConfiguration('betterdiff').update('languageFeatures.enabled', undefined, vscode.ConfigurationTarget.Global);
			providers.dispose();
		}
	});

	test('a file at a commit that is edited is answered from a copy with the edit, and from the file on disk again once it is the same', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const providers = fileProviders('markdown');
		try {
			const commit = (await api.views.commits.getChildren()).find((n) => label(n) === 'one b')!;
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(commit, 'README.md', 'commits'));
			const { modified } = await diffNamed('README.md');
			const editor = await editorOf(modified);
			assert.deepEqual(await tokensOf(modified), [[0, 0, 6, 'heading', ['shouted']], [2, 0, 3, 'string', []]]);

			// typed, not saved: positions are those of the text in the editor
			assert.ok(await editor.edit((b) => b.insert(new vscode.Position(0, 0), '# typed\n')));
			const edited = await until('a copy with the edit', async () => {
				const target = await api.languages.target(editor.document);
				return target && !samePath(target.uri.fsPath, path.join(root, 'README.md')) ? target : undefined;
			});
			assert.equal(edited.getText(), '# typed\n# test\n\none\n');
			await until('tokens of the edited text', async () => (await tokensOf(modified)).length === 3);
			assert.deepEqual(await tokensOf(modified), [[0, 0, 7, 'heading', ['shouted']], [1, 0, 6, 'heading', ['shouted']], [3, 0, 3, 'string', []]]);
			assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), '# test\n\none\n', 'the file on disk is as it was');

			// the edit undone: the commit's text, which the file on disk has
			await vscode.commands.executeCommand('workbench.action.files.revert');
			await until('the file on disk again', async () => {
				const target = !editor.document.isDirty && await api.languages.target(editor.document);
				return target && samePath(target.uri.fsPath, path.join(root, 'README.md'));
			});
			assert.deepEqual(await tokensOf(modified), [[0, 0, 6, 'heading', ['shouted']], [2, 0, 3, 'string', []]]);
		} finally {
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
			providers.dispose();
		}
	});

	test('TypeScript at a commit: semantic tokens of the language server, and its own hovers once, not twice', async () => {
		// a provider that would show in a hover if the file on disk's hovers were passed on
		const providers = vscode.languages.registerHoverProvider({ scheme: 'file', language: 'typescript' }, { provideHover: (document) => new vscode.Hover(`asked of ${document.uri.fsPath}`) });
		try {
			const [, layer] = await api.views.stack.getChildren();
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(layer, 'src/b.ts', 'stack'));
			const diff = await diffNamed('b.ts · 2 of 2 · feature-2');
			// "export const b = 2;" on the second line of both sides: the left side from a copy
			for (const uri of [diff.original, diff.modified]) {
				const tokens = await until(`the language server's tokens of ${uri.path}`, async () => {
					const all = await tokensOf(uri);
					return all.some(([, , , type]) => type === 'variable') ? all : undefined;
				}, 60000);
				const b = tokens.find(([line, character]) => line === 1 && character === 13);
				assert.deepEqual(b?.slice(2, 4), [1, 'variable']);
				assert.ok(b[4].includes('declaration') && b[4].includes('readonly'), b[4].join());
			}
			assert.ok((await tokensOf(diff.modified)).some(([line, , , type]) => line === 3 && type === 'function'), 'alpha, which only the right side has');

			const hovers = await until('the language\'s own hover', async () => {
				const texts = await hoversAt(diff.modified, 1, 13);
				return texts.length ? texts : undefined;
			}, 30000);
			assert.ok(hovers.some((text) => text.includes('const b')), hovers.join());
			assert.ok(!hovers.some((text) => text.startsWith('asked of ')), 'only highlighting is passed on for TypeScript');
		} finally {
			providers.dispose();
		}
	});

	test('with editing off, a side that is the same as the file on disk is the file on disk, until the file changes', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const readme = path.join(root, 'README.md');
		const setting = (key: string, value: boolean | undefined) => vscode.workspace.getConfiguration('betterdiff').update(key, value, vscode.ConfigurationTarget.Global);
		const open = async () => {
			const commit = (await api.views.commits.getChildren()).find((n) => label(n) === 'one b')!;
			const file = await fileIn(commit, 'README.md', 'commits');
			await vscode.commands.executeCommand('betterdiff.openFile', file);
			return { file, diff: await diffNamed('README.md') };
		};
		try {
			// editable (the default): the right side is the commit's document, where a save asks where it goes
			assert.equal((await open()).diff.modified.scheme, 'betterdiff');

			await setting('edit.enabled', false);
			await until('editing off', () => !api.opener.editable);
			const { file, diff } = await open();
			assert.equal(diff.original.scheme, 'betterdiff', 'the commit before had another text');
			assert.equal(diff.modified.scheme, 'file');
			assert.ok(samePath(diff.modified.fsPath, readme));
			assert.match(diff.label, /^README\.md · /, 'named for the commit all the same');
			assert.equal(api.opener.active(), file);
			assert.equal(api.opener.sides(file).onDisk, 'right');

			// the file changes on disk: the diff is of the commit, so its side is the commit's file again
			fs.writeFileSync(readme, lines('# test', '', 'one', 'changed on disk'));
			const again = await until('the commit\'s file in the diff', () => {
				const now = activeDiff();
				return now?.modified.scheme === 'betterdiff' && now.label.startsWith('README.md') ? now : undefined;
			});
			assert.equal((await editorOf(again.modified)).document.getText(), lines('# test', '', 'one'));
			await until('the diff known as the file\'s', () => api.opener.active() === file);
			assert.equal(api.opener.sides(file).onDisk, undefined);
			const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.label.startsWith('README.md'));
			assert.equal(tabs.length, 1, 'in place of the tab it was in');
			// and opened now, it is the commit's file from the start
			assert.equal((await open()).diff.modified.scheme, 'betterdiff');

			// the setting off: the commit's document, the same as the file on disk or not
			git(root, 'checkout', '-q', '--', 'README.md');
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			await setting('languageFeatures.fileOnDisk', false);
			await until('the setting read', () => api.opener.onDisk === undefined);
			assert.equal((await open()).diff.modified.scheme, 'betterdiff');
		} finally {
			git(root, 'checkout', '-q', '--', 'README.md');
			await setting('edit.enabled', undefined);
			await setting('languageFeatures.fileOnDisk', undefined);
			await api.refresh();
		}
	});

	test('the working tree is the right side of the branch comparison, as the real file', async () => {
		const [base] = await api.views.branch.getChildren();
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(base, 'src/deep/nested/three.ts', 'branch'));
		const diff = await diffNamed('three.ts');
		assert.match(diff.label, /· All changes$/);
		assert.equal(diff.modified.scheme, 'file');
	});

	test('the Review view lists the commits above the review start, and Continue opens the first file not viewed', async () => {
		await vscode.commands.executeCommand('betterdiff.review.focus');
		// stacked on feature-2, the review is of feature-3's own commit
		await until('the review in the webview', () => api.reviewView.rendered?.rows === 1);
		await vscode.commands.executeCommand('betterdiff.review.continue');
		const diff = await diffNamed('three.ts');
		assert.match(diff.label, /three a$/);
		await until('the file selected under its commit', () => api.reviewView.rendered?.files === 1 && api.reviewView.rendered.selected !== undefined);
	});

	test('Open File, from a diff of two commits, opens the file on disk at the cursor', async () => {
		const [, layer] = await api.views.stack.getChildren();
		// with the cursor in the right side, on its fourth line
		await api.opener.show(await fileIn(layer, 'src/b.ts', 'stack'), { reveal: { side: 'right', line: 4 } });
		const diff = await diffNamed('b.ts · 2 of 2 · feature-2');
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

	test('Viewed, next: the file of the diff in front is ticked, and the next one opens', async () => {
		const layer = async () => (await api.views.stack.getChildren())[1] as ComparisonNode;
		await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(await layer(), 'src/a.ts', 'stack'));
		await diffNamed('a.ts · 1 of 2 · feature-2');
		try {
			await vscode.commands.executeCommand('betterdiff.review.viewedNext');
			await diffNamed('b.ts · 2 of 2 · feature-2');
			const now = await layer();
			await fileIn(now, 'src/a.ts', 'stack');
			assert.deepEqual([...await api.review.viewedIn(now)], ['src/a.ts']);
		} finally {
			await api.review.setViewed(await fileIn(await layer(), 'src/a.ts', 'stack'), false);
		}
	});

	test('review: viewed lines are dimmed, a file walks its commits, and the review start shortens the branch comparison', async () => {
		const commits = await api.views.commits.getChildren() as CommitNode[];
		const [oneA, , oneC] = commits;
		assert.deepEqual([oneA.commit.subject, oneC.commit.subject], ['one a', 'one c']);
		const branch = async () => (await api.views.review.getChildren())[0] as ComparisonNode;
		try {
			// stacked on feature-2, the branch starts there: the whole stack is asked for
			await api.review.resetBase();
			await until('the comparison from the merge base', async () => ((await branch()).description?.startsWith('vs origin/master') ? true : undefined));
			await vscode.commands.executeCommand('betterdiff.review.toggleViewed', { sha: oneA.commit.sha });
			assert.deepEqual([...(await api.review.current())!.state.reviewed], [oneA.commit.sha]);

			// src/one.ts: its first line is one a's, its second one c's
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(await branch(), 'src/one.ts', 'review'));
			const inBranch = () => until('one.ts in Branch changes', () => {
				const diff = activeDiff();
				return diff?.label.startsWith('one.ts') && diff.label.endsWith('Branch changes') ? diff : undefined;
			});
			const whole = await inBranch();
			const dimmed = await until('the reviewed line dimmed', () => {
				const lines = api.reviewDecorator.lines(whole.original, whole.modified).right;
				return lines.length ? lines : undefined;
			});
			assert.deepEqual(dimmed.map((l) => [l.line, l.commit]), [[1, `${oneA.commit.short} one a`]]);

			// back through the commits that changed the file, and forward to the branch again
			const inCommit = (c: CommitNode) => until(`one.ts in ${c.commit.subject}`, () => (activeDiff()?.label.includes(`· ${c.commit.short} `) ? true : undefined));
			await vscode.commands.executeCommand('betterdiff.previousFileCommit');
			await inCommit(oneC);
			await vscode.commands.executeCommand('betterdiff.previousFileCommit');
			await inCommit(oneA);
			await vscode.commands.executeCommand('betterdiff.nextFileCommit');
			await inCommit(oneC);
			await vscode.commands.executeCommand('betterdiff.nextFileCommit');
			await inBranch();

			// one a is reviewed and right above the merge base: the base takes it in
			await vscode.commands.executeCommand('betterdiff.review.skipViewed');
			const moved = await until('the comparison from the review base', async () => {
				const node = await branch();
				return node.description?.startsWith('since ') ? node : undefined;
			});
			assert.equal(moved.cmp.base, oneA.commit.sha);

			// a file's checkbox is whether it is viewed
			const file = await fileIn(moved, 'src/b.ts', 'review');
			assert.equal((api.views.review.getTreeItem(file).checkboxState as { state: vscode.TreeItemCheckboxState }).state, vscode.TreeItemCheckboxState.Unchecked);
			await api.review.setViewed(file, true);
			const again = await fileIn(await branch(), 'src/b.ts', 'review');
			assert.equal((api.views.review.getTreeItem(again).checkboxState as { state: vscode.TreeItemCheckboxState }).state, vscode.TreeItemCheckboxState.Checked);
			await api.review.setViewed(again, false);
		} finally {
			await api.review.resetBase('default');
			await api.review.setReviewed(oneA.commit.sha, false);
		}
		assert.ok((await branch()).description?.startsWith('vs feature-2'));
	});

	test('worktrees, linked by an absolute or a relative path, are listed and shown in place of the repository', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const side = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'betterdiff-worktrees-')));
		const [abs, rel] = [path.join(side, 'abs'), path.join(side, 'rel')];
		const listed = () => api.repositories.entries.map((e) => [path.basename(e.root), e.branch, e.linked]);
		const shown = async (branch: string, base: string) => until(`${branch} vs ${base} shown`, async () => {
			const [first] = await api.views.branch.getChildren();
			return (first.kind === 'comparison' && first.tooltip?.startsWith(`Everything ${branch} changed since it forked from ${base}`)) || undefined;
		});
		try {
			assert.deepEqual(listed(), [[path.basename(root), 'feature-3', false]]);
			git(root, 'worktree', 'add', '-q', abs, 'feature-1');
			git(root, '-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', rel, 'feature-2');
			// no refresh: .git/worktrees is watched
			await until('the worktrees', () => api.repositories.entries.length === 3 || undefined);
			// with several to show, the Review view says which one it is of
			await until('the repository named beside Review', () => api.reviewView.label === path.basename(root) || undefined);
			assert.deepEqual(listed(), [[path.basename(root), 'feature-3', false], ['abs', 'feature-1', true], ['rel', 'feature-2', true]]);
			await shown('feature-3', 'feature-2');

			await vscode.commands.executeCommand('betterdiff.selectRepository', api.repositories.entries[2].root);
			await shown('feature-2', 'feature-1');
			// its own files on disk are the right side
			fs.writeFileSync(path.join(rel, 'README.md'), lines('# test', '', 'one', 'in the relative worktree'));
			await api.refresh();
			const [comparison] = await api.views.branch.getChildren();
			await api.opener.show(await fileIn(comparison, 'README.md', 'branch'));
			const diff = await diffNamed('README.md');
			assert.equal(diff.modified.scheme, 'file');
			assert.equal(path.normalize(diff.modified.fsPath).toLowerCase(), path.join(rel, 'README.md').toLowerCase());
			assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), lines('# test', '', 'one'), 'the repository is as it was');

			await vscode.commands.executeCommand('betterdiff.selectRepository', api.repositories.entries[1].root);
			await shown('feature-1', 'origin/master');
			// a checkout in the worktree shown
			git(abs, 'checkout', '-q', '-b', 'elsewhere');
			await shown('elsewhere', 'origin/master');
		} finally {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			await vscode.commands.executeCommand('betterdiff.selectRepository', api.repositories.entries[0].root);
			for (const tree of [abs, rel]) {
				try {
					git(root, 'worktree', 'remove', '--force', tree);
				} catch {
					// never added
				}
			}
			try {
				git(root, 'branch', '-q', '-D', 'elsewhere');
			} catch {
				// never made
			}
			fs.rmSync(side, { recursive: true, force: true });
			await api.refresh();
		}
		assert.deepEqual(listed(), [[path.basename(root), 'feature-3', false]]);
	});

	test('the right side of a commit\'s diff is edited and saved: to the working tree, to a fixup commit, into the commit', async () => {
		const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
		const run = (...args: string[]) => git(root, ...args);
		const onDisk = (file: string) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
		const tip = run('rev-parse', 'HEAD');
		const subjects = async () => (await api.views.commits.getChildren()).map(label);
		const saveTo = (to: string | undefined) => vscode.workspace.getConfiguration('betterdiff').update('edit.saveTo', to, vscode.ConfigurationTarget.Global);
		// a line typed at the top of a commit's file
		const edit = async (subject: string, file: string, line: string) => {
			const commit = (await api.views.commits.getChildren()).find((n) => label(n) === subject)!;
			await vscode.commands.executeCommand('betterdiff.openFile', await fileIn(commit, file, 'commits'));
			const { modified } = await diffNamed(path.basename(file));
			const editor = await editorOf(modified);
			assert.ok(await editor.edit((b) => b.insert(new vscode.Position(0, 0), line + '\n')), 'the right side can be typed in');
			return editor.document;
		};
		try {
			// to the working tree: merged with what later commits made of the file
			await saveTo('workingTree');
			let doc = await edit('one a', 'src/one.ts', '// edited');
			assert.ok(await doc.save());
			assert.equal(onDisk('src/one.ts'), lines('// edited', 'export const one = 1;', 'export const uno = 1;'));
			assert.equal(run('rev-parse', 'HEAD'), tip);
			// the document is the commit's file again, which has no edit
			await until('the commit\'s text', () => doc.getText() === lines('export const one = 1;') && !doc.isDirty);
			run('checkout', '-q', '--', 'src/one.ts');

			// to a fixup commit right above: the diff moves on to it
			await saveTo('fixup');
			doc = await edit('one a', 'src/one.ts', '// fixed');
			assert.ok(await doc.save());
			await until('the fixup in the list', async () => (await subjects()).join() === 'one a,fixup! one a,one b,one c,two a,three a');
			const fixup = run('rev-parse', 'HEAD~4');
			const shown = await until('the fixup\'s diff', () => {
				const diff = activeDiff();
				return diff?.modified.query.includes(fixup) ? diff : undefined;
			});
			assert.equal((await editorOf(shown.modified)).document.getText(), lines('// fixed', 'export const one = 1;'));
			assert.equal(onDisk('src/one.ts'), lines('// fixed', 'export const one = 1;', 'export const uno = 1;'));

			// into the commit itself
			await saveTo('amend');
			doc = await edit('three a', 'src/deep/nested/three.ts', '// amended');
			assert.ok(await doc.save());
			await until('the amended commit', () => run('rev-parse', 'HEAD') !== run('rev-parse', 'HEAD@{1}') && run('show', 'HEAD:src/deep/nested/three.ts').startsWith('// amended'));
			assert.equal(run('log', '-1', '--format=%s'), 'three a');
			assert.equal(run('rev-list', '--count', 'origin/master..HEAD'), '6');
			const head = run('rev-parse', 'HEAD');
			await until('the amended commit\'s diff', () => activeDiff()?.modified.query.includes(head));
		} finally {
			await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			await saveTo(undefined);
			run('reset', '-q', '--hard', tip);
			await api.refresh();
		}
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

			const rebased = await until('the rebased comparison', async () => (await api.views.branch.getChildren()).find((n) => label(n) === 'Rebase check'));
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
