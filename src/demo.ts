// For trying the extension out, in an Extension Development Host only: a repository made by
// scripts/demo-repo.mjs says which commits were viewed before its branch was rebased and amended,
// and they are marked viewed here, as if they had been ticked off then. No vscode import.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Git } from './git/exec';
import { patchId, pathsOf } from './review/state';
import type { Memento, ReviewStore } from './review/store';

interface Demo {
	/** new each time the repository is made */
	id: string;
	branch: string;
	/** the commits as they were viewed: no longer on the branch */
	viewed: string[];
}

const SEEDED = 'betterdiff.demo';

/**
 * Marks the demo repository's commits viewed as they were before the rebase, once for each time
 * the repository is made: whatever was reviewed of the one before it is dropped. False when `root`
 * is not such a repository, or it was done already.
 */
export async function seedDemo(root: string, git: Git, store: ReviewStore, memento: Memento): Promise<boolean> {
	let demo: Demo;
	try {
		const gitDir = (await git.run(['rev-parse', '--absolute-git-dir'])).trim();
		demo = JSON.parse(fs.readFileSync(path.join(gitDir, 'betterdiff-demo.json'), 'utf8')) as Demo;
	} catch {
		return false;
	}
	if (memento.get<string>(SEEDED) === demo.id) {
		return false;
	}
	const commits = await Promise.all(demo.viewed.map(async (sha) => {
		const [subject, parents] = (await git.run(['log', '-1', '--format=%s%n%P', sha, '--'])).trim().split('\n');
		const commit = { sha, parents: (parents ?? '').split(' ').filter(Boolean) };
		return { sha, subject, id: await patchId(git, commit), paths: (await pathsOf(git, [commit])).get(sha) ?? [] };
	}));
	await store.update(root, demo.branch, (data) => {
		data.reviewed = Object.fromEntries(commits.map((c) => [c.id, { subject: c.subject, sha: c.sha }]));
		data.viewed = Object.fromEntries(commits.map((c) => [`commit:${c.id}`, Object.fromEntries(c.paths.map((p) => [p, 'commit']))]));
		delete data.base;
	});
	await memento.update(SEEDED, demo.id);
	return true;
}
