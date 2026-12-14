// Language features on a file at a commit. A language's extension mostly answers only for files
// on disk, so one of our documents gets the colors of its grammar and little more. Here its
// semantic highlighting, hovers and Go to Definition are asked of a file on disk with the same
// text, and passed on: the file in the working tree when it is the same as at the commit, or
// else a copy of the commit's file, written under the extension's storage (see mirror.ts).
//
// The copy is alone there: what it imports or includes from beside it in the repository is not,
// so a language server knows less about it than about the file in the working tree.
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { SCHEME, revisionOf } from '../content';
import { mirrorPath } from './mirror';
import { GrowingLegend } from './tokens';

const SELECTOR: vscode.DocumentSelector = { scheme: SCHEME };
/** how long a copy written to disk may take to be the text of its document */
const READ_AGAIN_MS = 2000;
/** tokens asked for again when there were none: a language server that is still starting has none yet */
const RETRIES_MS = [1000, 2000, 4000, 8000, 16000];

// lines, not characters: one side may have other line endings, and positions count in lines
const sameLines = (a: vscode.TextDocument, b: vscode.TextDocument) => a.lineCount === b.lineCount && a.getText().replace(/\r\n/g, '\n') === b.getText().replace(/\r\n/g, '\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const GO_TO = {
	definition: 'vscode.executeDefinitionProvider',
	typeDefinition: 'vscode.executeTypeDefinitionProvider',
	declaration: 'vscode.executeDeclarationProvider',
	implementation: 'vscode.executeImplementationProvider',
} as const;

export class LanguageForwarder implements vscode.DocumentSemanticTokensProvider, vscode.HoverProvider, vscode.Disposable {
	enabled = true;
	/**
	 * Languages whose own extension answers hovers and Go to Definition in our documents: passing
	 * on the file's as well would show each twice. Only highlighting is passed on for them.
	 */
	highlightOnly: readonly string[] = [];

	private readonly legend = new GrowingLegend();
	private tokens: vscode.Disposable | undefined;
	private readonly changedTokens = new vscode.EventEmitter<void>();
	readonly onDidChangeSemanticTokens = this.changedTokens.event;
	private readonly subscriptions: vscode.Disposable[];
	/** the file each of our documents was last answered from */
	private readonly answeredFrom = new Map<string, vscode.Uri>();
	private readonly resolving = new Map<string, Promise<vscode.TextDocument | undefined>>();
	/** what each copy on disk has in it */
	private readonly written = new Map<string, string>();
	private readonly retries = new Map<string, number>();
	private readonly timers = new Set<ReturnType<typeof setTimeout>>();
	private readonly mirror: string;
	private readonly cleared: Promise<void>;

	/**
	 * `storage` is a folder of ours; the copies go in a folder of it that is emptied when this
	 * starts and when it ends. `sameOnDisk` says whether a repository's file on disk is the one a
	 * commit has.
	 */
	constructor(storage: vscode.Uri, private readonly sameOnDisk: (root: string, rev: string, path: string) => Promise<boolean>) {
		this.mirror = path.join(storage.fsPath, 'mirror');
		// what an earlier session left
		this.cleared = this.clear();
		const goTo = (command: string) => (document: vscode.TextDocument, position: vscode.Position) => this.locations(command, document, position);
		this.subscriptions = [
			this.changedTokens,
			vscode.languages.registerHoverProvider(SELECTOR, this),
			vscode.languages.registerDefinitionProvider(SELECTOR, { provideDefinition: goTo(GO_TO.definition) }),
			vscode.languages.registerTypeDefinitionProvider(SELECTOR, { provideTypeDefinition: goTo(GO_TO.typeDefinition) }),
			vscode.languages.registerDeclarationProvider(SELECTOR, { provideDeclaration: goTo(GO_TO.declaration) }),
			vscode.languages.registerImplementationProvider(SELECTOR, { provideImplementation: goTo(GO_TO.implementation) }),
			vscode.workspace.onDidCloseTextDocument((document) => {
				const key = document.uri.toString();
				this.answeredFrom.delete(key);
				this.retries.delete(key);
			}),
		];
		this.registerTokens();
	}

	/** A setting changed: what is highlighted is asked for again. */
	refresh(): void {
		this.retries.clear();
		this.changedTokens.fire();
	}

	// A provider's legend is fixed when it registers: with a new name in ours, register again.
	private registerTokens(): void {
		this.tokens?.dispose();
		this.tokens = vscode.languages.registerDocumentSemanticTokensProvider(SELECTOR, this, new vscode.SemanticTokensLegend([...this.legend.tokenTypes], [...this.legend.tokenModifiers]));
	}

	/**
	 * The document on disk that has the text of `document`, one of ours: what a language's
	 * extension is asked about in its place. Undefined when it is not a file at a commit, or
	 * there is no such document to be had.
	 */
	target(document: vscode.TextDocument): Promise<vscode.TextDocument | undefined> {
		// asked for highlighting and a hover at once: one copy is written
		const key = `${document.uri.toString()}\n${document.version}`;
		let pending = this.resolving.get(key);
		if (!pending) {
			pending = this.resolve(document).catch(() => undefined).finally(() => this.resolving.delete(key));
			this.resolving.set(key, pending);
		}
		return pending;
	}

	private async resolve(document: vscode.TextDocument): Promise<vscode.TextDocument | undefined> {
		const at = this.enabled ? revisionOf(document.uri) : undefined;
		if (!at) {
			return undefined;
		}
		const key = document.uri.toString();
		// As last time, while it still has the text: the file on disk changes on a checkout, and
		// one of ours changes when it is typed in.
		const last = this.answeredFrom.get(key);
		if (last) {
			const again = await this.open(last);
			if (again && sameLines(again, document)) {
				return again;
			}
			this.answeredFrom.delete(key);
		}
		// The file in the working tree, which a language server knows best. Not while ours has
		// unsaved edits (it is no longer the commit's), and not when the file's document does.
		if (!document.isDirty && await this.sameOnDisk(at.root, at.rev, at.path)) {
			const file = await this.open(vscode.Uri.file(path.join(at.root, at.path)));
			if (file && sameLines(file, document)) {
				this.answeredFrom.set(key, file.uri);
				return file;
			}
		}
		const copy = mirrorPath(this.mirror, at.root, at.rev, at.path);
		if (!copy) {
			return undefined;
		}
		const text = document.getText();
		await this.cleared;
		if (this.written.get(copy) !== text) {
			await fs.mkdir(path.dirname(copy), { recursive: true });
			await fs.writeFile(copy, text);
			this.written.set(copy, text);
		}
		const copied = await this.open(vscode.Uri.file(copy));
		if (!copied) {
			return undefined;
		}
		// a copy that was open already is read again from disk a moment after it is written
		for (const end = Date.now() + READ_AGAIN_MS; !sameLines(copied, document);) {
			if (Date.now() > end) {
				return undefined;
			}
			await sleep(50);
		}
		this.answeredFrom.set(key, copied.uri);
		return copied;
	}

	// undefined for a file that is gone, or that is no text
	private async open(file: vscode.Uri): Promise<vscode.TextDocument | undefined> {
		return Promise.resolve(vscode.workspace.openTextDocument(file)).catch(() => undefined);
	}

	async provideDocumentSemanticTokens(document: vscode.TextDocument, cancel: vscode.CancellationToken): Promise<vscode.SemanticTokens | null> {
		const target = await this.target(document);
		if (!target || cancel.isCancellationRequested) {
			return null;
		}
		const legend = await vscode.commands.executeCommand<vscode.SemanticTokensLegend | undefined>('vscode.provideDocumentSemanticTokensLegend', target.uri);
		const tokens = legend && await vscode.commands.executeCommand<vscode.SemanticTokens | undefined>('vscode.provideDocumentSemanticTokens', target.uri);
		const key = document.uri.toString();
		if (!legend || !tokens?.data.length) {
			this.askAgain(key);
			return null;
		}
		// tokens of a text that changed while they were made are of other positions
		if (cancel.isCancellationRequested || !sameLines(target, document)) {
			return null;
		}
		this.retries.delete(key);
		if (this.legend.include(legend)) {
			// registering asks for the tokens again, to be read with the legend they need
			this.registerTokens();
			return null;
		}
		return new vscode.SemanticTokens(this.legend.translate(tokens.data, legend));
	}

	// There is no hearing another provider say its tokens changed, as a language server does once
	// it has read a project: ask a few times, further and further apart.
	private askAgain(key: string): void {
		const tries = this.retries.get(key) ?? 0;
		if (tries >= RETRIES_MS.length) {
			return;
		}
		this.retries.set(key, tries + 1);
		const timer = setTimeout(() => {
			this.timers.delete(timer);
			this.changedTokens.fire();
		}, RETRIES_MS[tries]);
		this.timers.add(timer);
	}

	// hovers and Go to Definition, unless the language's extension answers them in our documents itself
	private async navigable(document: vscode.TextDocument): Promise<vscode.TextDocument | undefined> {
		return this.highlightOnly.includes(document.languageId) ? undefined : this.target(document);
	}

	async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
		const target = await this.navigable(document);
		const hovers = target && await vscode.commands.executeCommand<vscode.Hover[] | undefined>('vscode.executeHoverProvider', target.uri, position);
		return hovers?.length ? new vscode.Hover(hovers.flatMap((hover) => hover.contents), hovers.find((hover) => hover.range)?.range) : undefined;
	}

	// A place in the file that was asked is that place in our document: Go to Definition stays in
	// the diff. Any other is where the language server found it, as the file is on disk now.
	private async locations(command: string, document: vscode.TextDocument, position: vscode.Position): Promise<vscode.LocationLink[] | undefined> {
		const target = await this.navigable(document);
		const found = target && await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(command, target.uri, position);
		if (!target || !found?.length) {
			return undefined;
		}
		const ours = (uri: vscode.Uri) => (uri.toString() === target.uri.toString() ? document.uri : uri);
		return found.map((location) => ('targetUri' in location
			? { ...location, targetUri: ours(location.targetUri) }
			: { targetUri: ours(location.uri), targetRange: location.range }));
	}

	private async clear(): Promise<void> {
		this.written.clear();
		await fs.rm(this.mirror, { recursive: true, force: true }).catch(() => { /* a copy is open somewhere: it goes next time */ });
	}

	dispose(): void {
		for (const timer of this.timers) {
			clearTimeout(timer);
		}
		this.tokens?.dispose();
		for (const s of this.subscriptions) {
			s.dispose();
		}
		void this.clear();
	}
}
