// Where the copy of a commit's file goes that a language server reads. No vscode import, so the
// unit tests use it.
import * as path from 'node:path';

/** FNV-1a of `text`, as eight hex digits: a short name for it, not a secret. */
export function fnv1a(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * The path under `storage` for `file` (relative to the repository at `root`) as it is at `rev`.
 * One folder per repository and revision, and the file's own path under it: tools that go by a
 * file's name, or by the folders it is in, see the ones it has in the repository. Undefined for a
 * path that would not stay in that folder.
 */
export function mirrorPath(storage: string, root: string, rev: string, file: string): string | undefined {
	const parts = file.split(/[\\/]/);
	if (!rev || parts.some((part) => part === '' || part === '.' || part === '..' || part.includes(':'))) {
		return undefined;
	}
	// Windows and macOS name one folder however its letters are cased
	const repository = fnv1a(path.resolve(root).toLowerCase());
	return path.join(storage, `${repository}-${rev.replace(/[^0-9A-Za-z]/g, '_').slice(0, 16)}`, ...parts);
}
