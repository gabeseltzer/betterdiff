// Read-only documents for the sides of a diff: a file at a commit, an empty file, or a block of
// moved code. A file system rather than a TextDocumentContentProvider: the editor shows its
// breadcrumbs only for a scheme with a file system, and a breadcrumb's folder lists what is in it
// at the same commit.
import * as vscode from 'vscode';
import type { Git } from './git/exec';
import { entriesIn, entryAt, fileAt } from './git/model';

export const SCHEME = 'betterdiff';

interface Query {
	/** repository root */
	root?: string;
	/** the commit the file is read at; empty for a file that doesn't exist on this side */
	rev?: string;
	/** the other side's revision: keeps the URIs of two comparisons apart */
	vs?: string;
	/** a block of moved code, by its key in `blocks` */
	block?: string;
}

const query = (uri: vscode.Uri): Query => {
	try {
		return JSON.parse(uri.query) as Query;
	} catch {
		return {};
	}
};

// TypeScript names a document by its scheme, authority and path, leaving out the query
// (toTsFilePath in typescriptServiceClient.ts): without an authority of its own, each side of a
// diff is the same file to it, and both get the symbols of whichever side it read last.
function makeUri(path: string, q: Query): vscode.Uri {
	const json = JSON.stringify(q);
	let hash = 0x811c9dc5;
	for (let i = 0; i < json.length; i++) {
		hash = Math.imul(hash ^ json.charCodeAt(i), 0x01000193);
	}
	return vscode.Uri.from({ scheme: SCHEME, authority: (hash >>> 0).toString(16).padStart(8, '0'), path: '/' + path, query: json });
}

/** `path` (relative to `root`) as it is at `rev`. */
export function revUri(root: string, rev: string, path: string, vs: string): vscode.Uri {
	return makeUri(path, { root, rev, vs });
}

/** An empty document named like `path`: the missing side of an added or deleted file. */
export function emptyUri(root: string, path: string, vs: string): vscode.Uri {
	return revUri(root, '', path, vs);
}

const file = (size: number): vscode.FileStat => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size, permissions: vscode.FilePermission.Readonly });
const folder: vscode.FileStat = { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0, permissions: vscode.FilePermission.Readonly };
const encoder = new TextEncoder();

// Whatever a URI names never changes (revisions are commit and tree ids, a block's key is new
// each time), so a fixed mtime is right and onDidChangeFile never fires.
export class ContentProvider implements vscode.FileSystemProvider {
	private readonly blocks = new Map<string, { path: string; text: string }>();
	private nextBlock = 0;
	private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile = this.changed.event;

	constructor(private readonly gitFor: (root: string) => Git) { }

	/** A document with `text` in it, named like `path` (for its language). */
	blockUri(path: string, text: string): vscode.Uri {
		const key = String(this.nextBlock++);
		this.blocks.set(key, { path: '/' + path, text });
		// the oldest go once there are many: a closed compare view doesn't need its text
		for (const old of this.blocks.keys()) {
			if (this.blocks.size <= 40) {
				break;
			}
			this.blocks.delete(old);
		}
		return makeUri(path, { block: key });
	}

	async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const q = query(uri);
		if (q.block !== undefined) {
			const block = this.blocks.get(q.block);
			return !block || block.path === uri.path ? file(encoder.encode(block?.text ?? '').length) : folder;
		}
		if (!q.root || !q.rev) {
			return file(0);
		}
		// a path that isn't there reads as empty, as fileAt does
		const entry = await entryAt(this.gitFor(q.root), q.rev, uri.path.slice(1));
		return entry?.type === 'tree' ? folder : file(entry?.size ?? 0);
	}

	async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const q = query(uri);
		if (q.block !== undefined) {
			return encoder.encode(this.blocks.get(q.block)?.text ?? '');
		}
		if (!q.root || !q.rev) {
			return new Uint8Array();
		}
		return encoder.encode(await fileAt(this.gitFor(q.root), q.rev, uri.path.slice(1)));
	}

	async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
		const q = query(uri);
		if (!q.root || !q.rev) {
			return [];
		}
		const entries = await entriesIn(this.gitFor(q.root), q.rev, uri.path.slice(1).replace(/\/$/, ''));
		return entries.map((e) => [e.path.slice(e.path.lastIndexOf('/') + 1), e.type === 'tree' ? vscode.FileType.Directory : vscode.FileType.File]);
	}

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => { });
	}

	createDirectory(): never {
		throw vscode.FileSystemError.NoPermissions();
	}

	writeFile(): never {
		throw vscode.FileSystemError.NoPermissions();
	}

	delete(): never {
		throw vscode.FileSystemError.NoPermissions();
	}

	rename(): never {
		throw vscode.FileSystemError.NoPermissions();
	}

	dispose(): void {
		this.changed.dispose();
	}
}
