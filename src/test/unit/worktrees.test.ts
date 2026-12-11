import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitRunner } from '../../git/exec';
import { currentBranch } from '../../git/model';
import { listWorktrees, parseWorktrees } from '../../git/worktrees';
import { ReviewStore } from '../../review/store';
import { type ScmRepository, SelectionFollower } from '../../scm';
import { TestRepo, git } from '../repo';

const same = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

suite('worktrees', function () {
	this.timeout(60000);

	test('porcelain: branches, detached, bare and prunable', () => {
		assert.deepEqual(parseWorktrees([
			'worktree /repo', 'HEAD 1111', 'branch refs/heads/main', '',
			'worktree /repo with space/wt', 'HEAD 2222', 'branch refs/heads/feature/x', 'locked for a reason', '',
			'worktree /det', 'HEAD 3333', 'detached', '',
			'worktree /gone', 'HEAD 4444', 'branch refs/heads/gone', 'prunable gitdir file points to non-existent location', '', '',
		].join('\n')), [
			{ path: '/repo', head: '1111', branch: 'main', main: true },
			{ path: '/repo with space/wt', head: '2222', branch: 'feature/x', main: false },
			{ path: '/det', head: '3333', main: false },
		]);
		assert.deepEqual(parseWorktrees('worktree /bare.git\r\nbare\r\n\r\nworktree /wt\r\nHEAD 1\r\nbranch refs/heads/a\r\n'), [
			{ path: '/bare.git', main: true, bare: true },
			{ path: '/wt', head: '1', branch: 'a', main: false },
		]);
		assert.deepEqual(parseWorktrees(''), []);
	});

	test('a repository lists its worktrees, linked by an absolute or a relative path, from any of them', async () => {
		const repo = new TestRepo();
		const side = new TestRepo('betterdiff-worktrees-');
		try {
			repo.commit('base', { 'a.txt': 'a\n' });
			const [abs, rel, det, gone] = ['abs', 'rel', 'det', 'gone'].map((n) => path.join(side.dir, n));
			repo.git('worktree', 'add', '-q', '-b', 'absolute', abs);
			repo.git('-c', 'worktree.useRelativePaths=true', 'worktree', 'add', '-q', '-b', 'relative', rel);
			repo.git('worktree', 'add', '-q', '--detach', det);
			repo.git('worktree', 'add', '-q', '-b', 'gone', gone);
			fs.rmSync(gone, { recursive: true, force: true });

			for (const from of [repo.dir, abs, rel]) {
				const trees = await listWorktrees(gitRunner(from));
				assert.deepEqual(trees.map((t) => [path.basename(t.path), t.branch, t.main]), [
					[path.basename(repo.dir), 'master', true], ['abs', 'absolute', false], ['det', undefined, false], ['rel', 'relative', false],
				], `from ${from}`);
				assert.ok(trees.every((t) => path.isAbsolute(t.path)));
				assert.ok(same(trees[0].path, repo.dir));
			}
			// git runs in a relative worktree as in any other
			git(rel, 'commit', '-q', '--allow-empty', '-m', 'in rel');
			assert.equal(await currentBranch(gitRunner(rel)), 'relative');
		} finally {
			repo.dispose();
			side.dispose();
		}
	});

	test('no worktrees outside a repository', async () => {
		const dir = new TestRepo();
		fs.rmSync(path.join(dir.dir, '.git'), { recursive: true, force: true });
		try {
			assert.deepEqual(await listWorktrees(gitRunner(dir.dir, 'git-that-is-not-there')), []);
		} finally {
			dir.dispose();
		}
	});

	test("a branch's review is shared by a repository's worktrees; a detached HEAD's is not", async () => {
		const kept = new Map<string, unknown>();
		const memento = { get: <T>(k: string) => kept.get(k) as T | undefined, update: async (k: string, v: unknown) => void kept.set(k, v) };
		const store = new ReviewStore(memento, undefined, (root) => (root === '/wt' ? '/main' : root));
		await store.update('/wt', 'feature', (d) => { d.reviewed.p = { subject: 's' }; });
		await store.update('/wt', 'HEAD', (d) => { d.reviewed.q = { subject: 't' }; });
		assert.deepEqual(Object.keys(store.data('/main', 'feature').reviewed), ['p']);
		assert.deepEqual(Object.keys(store.data('/main', 'HEAD').reviewed), []);
		assert.deepEqual(Object.keys(store.data('/wt', 'HEAD').reviewed), ['q']);
	});
});

suite('following the Source Control view', () => {
	const settle = () => new Promise((r) => setTimeout(r, 20));
	class Fake implements ScmRepository {
		private listeners: (() => void)[] = [];
		selected = true;
		readonly ui: ScmRepository['ui'];
		readonly rootUri: { fsPath: string };
		constructor(root: string) {
			const selected = () => this.selected;
			this.rootUri = { fsPath: root };
			this.ui = {
				get selected() { return selected(); },
				onDidChange: (l: () => void) => {
					this.listeners.push(l);
					return { dispose: () => { this.listeners = this.listeners.filter((x) => x !== l); } };
				},
			};
		}
		select(on: boolean) {
			this.selected = on;
			this.listeners.forEach((l) => l());
		}
	}
	const scm = (...repositories: Fake[]) => {
		const opened: ((r: ScmRepository) => void)[] = [];
		const api = {
			repositories,
			onDidOpenRepository: (l: (r: ScmRepository) => void) => { opened.push(l); return { dispose: () => { } }; },
			onDidCloseRepository: () => ({ dispose: () => { } }),
		};
		const followed: string[] = [];
		const follower = new SelectionFollower(api, (root) => followed.push(root), 5);
		return { followed, follower, open: (r: Fake) => { repositories.push(r); opened.forEach((l) => l(r)); } };
	};

	test('the one repository selected alone is followed, once the selection settles', async () => {
		const [main, wt, other] = [new Fake('/main'), new Fake('/wt'), new Fake('/other')];
		const { followed, follower } = scm(main, wt, other);
		await settle();
		assert.deepEqual(followed, [], 'all selected: nothing to follow');
		// a click on one deselects the others, one event each
		main.select(false);
		other.select(false);
		await settle();
		assert.deepEqual(followed, ['/wt']);
		// single selection: one off, the next on
		wt.select(false);
		main.select(true);
		await settle();
		assert.deepEqual(followed, ['/wt', '/main']);
		// two selected, then the same one alone again: a click on it all the same
		wt.select(true);
		await settle();
		wt.select(false);
		await settle();
		assert.deepEqual(followed, ['/wt', '/main', '/main']);
		follower.dispose();
		main.select(false);
		wt.select(true);
		await settle();
		assert.deepEqual(followed, ['/wt', '/main', '/main'], 'disposed');
	});

	test('what is selected at the start, or left alone by another opening, is not followed', async () => {
		const [main, wt] = [new Fake('/main'), new Fake('/wt')];
		wt.selected = false;
		const { followed, open } = scm(main, wt);
		await settle();
		const late = new Fake('/late');
		late.selected = false;
		open(late);
		await settle();
		assert.deepEqual(followed, []);
		main.select(false);
		late.select(true);
		await settle();
		assert.deepEqual(followed, ['/late']);
	});
});
