import * as assert from 'node:assert/strict';
import { gitRunner, memoized } from '../../git/exec';
import { parsePullRequests } from '../../git/github';
import {
	EMPTY_TREE, WORKING_TREE, aheadBehind, baseBranch, branchRef, changedFiles, commitComparison, commitsBetween, comparePaths, currentBranch,
	entriesIn, entryAt, fileAt, isDirty, localStackParents, mergeBase, parseLsTree, parseNameStatus, parseNumstat, resolve, upstreamOf,
} from '../../git/model';
import { TestRepo, lines, stackedRepo } from '../repo';

suite('git: parsing', () => {
	test('name-status with renames', () => {
		assert.deepEqual(parseNameStatus('M\0src/a.ts\0R087\0old name.ts\0new name.ts\0A\0b.ts\0D\0c.ts\0'), [
			{ status: 'M', path: 'src/a.ts' },
			{ status: 'R', oldPath: 'old name.ts', path: 'new name.ts' },
			{ status: 'A', path: 'b.ts' },
			{ status: 'D', path: 'c.ts' },
		]);
		assert.deepEqual(parseNameStatus(''), []);
	});

	test('numstat with renames and binaries', () => {
		const stats = parseNumstat('3\t1\tsrc/a.ts\x000\t0\t\0old name.ts\0new name.ts\0-\t-\timg.png\0');
		assert.deepEqual(stats.get('src/a.ts'), { added: 3, deleted: 1, binary: false });
		assert.deepEqual(stats.get('new name.ts'), { added: 0, deleted: 0, binary: false });
		assert.deepEqual(stats.get('img.png'), { binary: true });
	});

	test('ls-tree entries: files, folders, submodules, names with spaces', () => {
		const out = '100644 blob 8bbc6a1e    2220\tsrc/a b.ts\x00040000 tree 071b79ad       -\tsrc/deep\x00160000 commit 3cdf0426       -\tvendor\x00';
		assert.deepEqual(parseLsTree(out), [
			{ path: 'src/a b.ts', type: 'blob', size: 2220 },
			{ path: 'src/deep', type: 'tree', size: 0 },
			{ path: 'vendor', type: 'commit', size: 0 },
		]);
		assert.deepEqual(parseLsTree(''), []);
	});

	test('paths sort folders before files at every level', () => {
		const paths = ['z.ts', 'src/b.ts', 'src/deep/x.ts', 'README.md', 'src/a.ts'];
		assert.deepEqual(paths.sort(comparePaths), ['src/deep/x.ts', 'src/a.ts', 'src/b.ts', 'README.md', 'z.ts']);
	});

	test('pull requests from gh, malformed output ignored', () => {
		const json = JSON.stringify([
			{ number: 7, title: 'Two', headRefName: 'feature-2', baseRefName: 'feature-1', url: 'https://example.test/7', isDraft: true },
			{ number: 'x', headRefName: 'bad' },
		]);
		assert.deepEqual(parsePullRequests(json), [{ number: 7, title: 'Two', head: 'feature-2', base: 'feature-1', url: 'https://example.test/7', draft: true }]);
		assert.deepEqual(parsePullRequests('not json'), []);
		assert.deepEqual(parsePullRequests('{}'), []);
	});
});

suite('git: a stacked repository', function () {
	this.timeout(60000);
	const { repo, origin } = stackedRepo();
	const g = memoized(gitRunner(repo.dir));
	suiteTeardown(() => {
		repo.dispose();
		origin.dispose();
	});

	test('the current branch, the base branch and the merge base', async () => {
		assert.equal(await currentBranch(g), 'feature-3');
		assert.equal(await baseBranch(g), 'origin/master');
		assert.equal(await baseBranch(g, 'feature-1'), 'feature-1');
		assert.equal(await baseBranch(g, 'no-such-branch'), 'origin/master', 'a configured branch that does not exist is skipped');
		assert.equal(await mergeBase(g, 'origin/master', 'HEAD'), await resolve(g, 'master'));
		assert.equal(await resolve(g, 'nope'), undefined);
	});

	test('changed files between the merge base and the branch, with counts', async () => {
		const base = (await mergeBase(g, 'origin/master', 'HEAD'))!;
		const files = await changedFiles(g, base, (await resolve(g, 'HEAD'))!);
		assert.deepEqual(files.map((f) => [f.status, f.path, f.added, f.deleted]), [
			['A', 'src/deep/nested/three.ts', 1, 0],
			['M', 'src/a.ts', 0, 5],
			['M', 'src/b.ts', 6, 0],
			['A', 'src/one.ts', 2, 0],
			['M', 'README.md', 2, 0],
		]);
	});

	test('commits of the branch, oldest first, each against its parent', async () => {
		const commits = await commitsBetween(g, 'origin/master', 'HEAD');
		assert.deepEqual(commits.map((c) => c.subject), ['one a', 'one b', 'one c', 'two a', 'three a']);
		const cmp = commitComparison(commits[3]);
		assert.equal(cmp.base, commits[2].sha);
		assert.deepEqual((await changedFiles(g, cmp.base, cmp.head)).map((f) => f.path), ['src/a.ts', 'src/b.ts']);
		const [root] = await commitsBetween(g, EMPTY_TREE, 'master');
		assert.deepEqual([root.subject, root.parents], ['base', []]);
	});

	test('the upstream, and how far ahead of it the branch is', async () => {
		assert.equal(await upstreamOf(g, 'feature-1'), 'origin/feature-1');
		assert.deepEqual(await aheadBehind(g, 'origin/feature-1', 'feature-1'), { ahead: 1, behind: 0 });
		assert.equal(await upstreamOf(g, 'feature-3'), undefined, 'never pushed');
	});

	test('a file at a commit, and one that is not there', async () => {
		assert.equal(await fileAt(g, 'master', 'src/b.ts'), lines('// b', 'export const b = 2;'));
		assert.equal(await fileAt(g, 'master', 'src\\b.ts'), lines('// b', 'export const b = 2;'));
		assert.equal(await fileAt(g, 'master', 'src/one.ts'), '');
		assert.equal(await fileAt(g, EMPTY_TREE, 'src/b.ts'), '');
	});

	test('what a path is at a commit, and what a folder holds', async () => {
		const b = lines('// b', 'export const b = 2;');
		assert.deepEqual(await entryAt(g, 'master', 'src/b.ts'), { path: 'src/b.ts', type: 'blob', size: Buffer.byteLength(b) });
		assert.deepEqual(await entryAt(g, 'master', 'src'), { path: 'src', type: 'tree', size: 0 });
		assert.deepEqual(await entryAt(g, 'master', ''), { path: '', type: 'tree', size: 0 });
		assert.equal(await entryAt(g, 'master', 'src/one.ts'), undefined);
		assert.equal(await entryAt(g, 'master', 'src/*.ts'), undefined, 'a path is not a pattern');
		assert.deepEqual((await entriesIn(g, 'master', '')).map((e) => [e.path, e.type]), [['README.md', 'blob'], ['src', 'tree']]);
		assert.deepEqual((await entriesIn(g, 'feature-3', 'src')).map((e) => e.path), ['src/a.ts', 'src/b.ts', 'src/deep', 'src/one.ts']);
		assert.deepEqual(await entriesIn(g, EMPTY_TREE, 'src'), []);
	});

	test('branch names resolve locally first, then on origin', async () => {
		assert.equal(await branchRef(g, 'feature-2'), 'feature-2');
		assert.equal(await branchRef(g, 'missing'), undefined);
	});

	test('the stack from history: below and above the current branch', async () => {
		const at = async (branch: string) => Object.fromEntries(await localStackParents(gitRunner(repo.dir), branch, 'origin/master', 'master'));
		assert.deepEqual(await at('feature-3'), { 'feature-3': 'feature-2', 'feature-2': 'feature-1', 'feature-1': 'master' });
		assert.deepEqual(await at('feature-1'), { 'feature-1': 'master', 'feature-2': 'feature-1', 'feature-3': 'feature-2' });
		assert.deepEqual(await at('feature-2'), { 'feature-2': 'feature-1', 'feature-1': 'master', 'feature-3': 'feature-2' });
		// asking git branch by branch, as it does when there are too many commits to list, says the same
		for (const branch of ['feature-1', 'feature-2', 'feature-3']) {
			assert.deepEqual(Object.fromEntries(await localStackParents(gitRunner(repo.dir), branch, 'origin/master', 'master', 1)), await at(branch), branch);
		}
	});

	test('a git that remembers lists the refs once, and says of each what git says', async () => {
		const plain = gitRunner(repo.dir);
		const runs: string[] = [];
		const listing = () => memoized({ cwd: plain.cwd, run: (args, ok, options) => (runs.push(args[0]), plain.run(args, ok, options)) });
		let git = listing();
		for (const rev of ['HEAD', 'feature-2', 'origin/master', 'refs/heads/feature-1', 'refs/remotes/origin/feature-1', 'origin/main', 'missing', 'refs/heads/missing', 'origin']) {
			assert.equal(await resolve(git, rev), await resolve(plain, rev), rev);
		}
		assert.equal(await currentBranch(git), 'feature-3');
		assert.equal(await baseBranch(git), await baseBranch(plain));
		assert.equal(await upstreamOf(git, 'feature-1'), 'origin/feature-1');
		assert.equal(await upstreamOf(git, 'feature-3'), undefined);
		assert.equal(await branchRef(git, 'feature-2'), 'feature-2');
		assert.deepEqual(Object.fromEntries(await localStackParents(git, 'feature-3', 'origin/master', 'master')), { 'feature-3': 'feature-2', 'feature-2': 'feature-1', 'feature-1': 'master' });
		assert.deepEqual(runs, ['for-each-ref', 'rev-list'], 'the refs, and the commits above the trunk');

		// what only git can say, it is asked: a commit id, an expression, a tag named like a branch
		const master = repo.git('rev-parse', 'master');
		repo.git('tag', 'feature-2', 'master');
		try {
			git = listing();
			assert.equal(await resolve(git, 'feature-2'), master);
			assert.equal(await resolve(git, 'feature-3~1'), repo.git('rev-parse', 'refs/heads/feature-2'));
			assert.equal(await resolve(git, master), master);
		} finally {
			repo.git('tag', '-d', 'feature-2');
		}
		// a detached HEAD is no branch
		repo.git('checkout', '-q', '--detach');
		try {
			git = listing();
			assert.equal(await currentBranch(git), undefined);
			assert.equal(await resolve(git, 'HEAD'), repo.git('rev-parse', 'HEAD'));
		} finally {
			repo.git('checkout', '-q', 'feature-3');
		}
	});
});

suite('git: the working tree', function () {
	this.timeout(60000);
	const repo = new TestRepo();
	suiteTeardown(() => repo.dispose());

	test('uncommitted edits, deletions and untracked files count; ignored files do not', async () => {
		const base = repo.commit('base', { 'a.ts': lines('one'), 'gone.ts': lines('x'), '.gitignore': 'ignored.ts\n' });
		const g = gitRunner(repo.dir);
		assert.equal(await isDirty(g), false);
		repo.write({ 'a.ts': lines('one', 'two'), 'gone.ts': null, 'new.ts': lines('n'), 'ignored.ts': lines('i') });
		assert.equal(await isDirty(g), true);
		const files = await changedFiles(g, base, WORKING_TREE);
		assert.deepEqual(files.map((f) => [f.status, f.path]), [['M', 'a.ts'], ['D', 'gone.ts'], ['?', 'new.ts']]);
	});

	test('a root commit is compared with the empty tree', async () => {
		const g = gitRunner(repo.dir);
		const [root] = await commitsBetween(g, EMPTY_TREE, 'HEAD');
		const cmp = commitComparison(root);
		assert.equal(cmp.base, EMPTY_TREE);
		assert.deepEqual((await changedFiles(g, cmp.base, cmp.head)).map((f) => [f.status, f.path]), [['A', '.gitignore'], ['A', 'a.ts'], ['A', 'gone.ts']]);
	});
});
