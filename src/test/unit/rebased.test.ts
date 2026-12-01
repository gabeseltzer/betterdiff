import * as assert from 'node:assert/strict';
import { gitRunner, memoized } from '../../git/exec';
import { fileAt } from '../../git/model';
import { type ComparisonNode, type Node, type Settings, childrenOf } from '../../views/nodes';
import { type RootContext, branchRoots } from '../../views/roots';
import { TestRepo, lines } from '../repo';

const LIST: Settings = { layout: 'list', commitsOrder: 'oldestFirst', includeWorkingTree: false };
const label = (n: Node) => (n.kind === 'file' ? n.change.path : n.kind === 'comparison' || n.kind === 'message' ? n.label : n.id);

suite('a rebased branch', function () {
	this.timeout(60000);
	const origin = new TestRepo('betterdiff-origin-');
	const repo = new TestRepo();
	suiteTeardown(() => {
		repo.dispose();
		origin.dispose();
	});
	const roots = () => branchRoots({
		git: memoized(gitRunner(repo.dir)), root: repo.dir, settings: LIST, baseBranch: '', pullRequests: async () => undefined,
	} satisfies RootContext);

	suiteSetup(() => {
		origin.git('config', 'receive.denyCurrentBranch', 'ignore');
		repo.commit('base', { 'f.ts': lines('one', 'two', 'three'), 'g.ts': lines('g'), 'm.ts': lines('m') });
		repo.git('remote', 'add', 'origin', origin.dir);
		repo.git('push', '-q', '-u', 'origin', 'master');
		// two pushed branches
		repo.git('checkout', '-q', '-b', 'feat');
		repo.commit('feat', { 'f.ts': lines('one', 'two, by feat', 'three'), 'feat.ts': lines('feat') });
		repo.git('push', '-q', '-u', 'origin', 'feat');
		repo.git('checkout', '-q', '-b', 'clean', 'master');
		repo.commit('clean', { 'g.ts': lines('g', 'by clean') });
		repo.git('push', '-q', '-u', 'origin', 'clean');
	});

	test('before the rebase there is nothing to tell apart', async () => {
		repo.git('checkout', '-q', 'feat');
		repo.commit('feat, more', { 'feat.ts': lines('feat', 'more') });
		try {
			assert.deepEqual((await roots()).map(label), ['feat ↔ origin/master', 'feat ↔ origin/feat']);
		} finally {
			repo.git('reset', '-q', '--hard', 'origin/feat');
		}
	});

	test('after it: only what the rebase changed, and where it conflicted', async () => {
		// master moves on, in the line feat changed and in a file feat never touched
		repo.git('checkout', '-q', 'master');
		repo.commit('master moves', { 'f.ts': lines('one', 'two, by master', 'three'), 'm.ts': lines('m', 'by master') });
		repo.git('push', '-q', 'origin', 'master');
		// feat as a rebase with the conflict resolved leaves it
		repo.git('checkout', '-q', '-B', 'feat', 'master');
		repo.commit('feat', { 'f.ts': lines('one', 'two, by both', 'three'), 'feat.ts': lines('feat') });

		const [, upstream, rebased] = await roots() as ComparisonNode[];
		assert.equal(label(upstream), 'feat ↔ origin/feat');
		assert.equal(upstream.description, '↑2 ↓1');
		assert.deepEqual((await childrenOf(upstream, LIST)).map(label), ['f.ts', 'm.ts'], "master's m.ts is in the way");

		assert.equal(label(rebased), 'feat ↔ origin/feat rebased');
		assert.equal(rebased.description, "without origin/master's changes · 1 conflicted");
		const files = await childrenOf(rebased, LIST);
		assert.deepEqual(files.map(label), ['f.ts']);
		const [f] = rebased.files!;
		assert.equal(f.change.conflict, true);
		// the left side of the diff: the conflict as it was met
		const left = await fileAt(gitRunner(repo.dir), rebased.cmp.base, 'f.ts');
		assert.match(left, /<<<<<<< [^\n]*\ntwo, by master\n=======\ntwo, by feat\n>>>>>>> origin\/feat\n/);
	});

	test('the base branch merged in, not rebased onto: the same, though the branch is only ahead', async () => {
		// pushed from before master moved, then master merged in with the conflict resolved
		repo.git('checkout', '-q', '-b', 'merged', 'master~1');
		repo.commit('merged', { 'f.ts': lines('one', 'two, by merged', 'three') });
		repo.git('push', '-q', '-u', 'origin', 'merged');
		assert.throws(() => repo.git('merge', '-q', 'master'), 'the merge conflicts');
		repo.commit('merge master', { 'f.ts': lines('one', 'two, by both', 'three') });

		const [, upstream, merged] = await roots() as ComparisonNode[];
		assert.equal(upstream.description, '↑2 ↓0');
		assert.deepEqual((await childrenOf(upstream, LIST)).map(label), ['f.ts', 'm.ts']);
		assert.equal(label(merged), 'merged ↔ origin/merged with origin/master merged');
		assert.equal(merged.description, "without origin/master's changes · 1 conflicted");
		assert.deepEqual((await childrenOf(merged, LIST)).map(label), ['f.ts']);
		assert.equal(merged.files![0].change.conflict, true);
		assert.match(await fileAt(gitRunner(repo.dir), merged.cmp.base, 'f.ts'), /<<<<<<< [^\n]*\ntwo, by master\n=======\ntwo, by merged\n>>>>>>> origin\/merged\n/);
		// new commits on top of the merge are just more of the branch
		repo.commit('more', { 'g.ts': lines('g', 'more') });
		assert.deepEqual((await childrenOf((await roots())[2], LIST)).map(label), ['f.ts', 'g.ts']);
	});

	test('a rebase that changed nothing says so', async () => {
		repo.git('checkout', '-q', '-B', 'clean', 'master');
		repo.commit('clean', { 'g.ts': lines('g', 'by clean') });
		const [, , rebased] = await roots() as ComparisonNode[];
		assert.equal(rebased.description, "without origin/master's changes");
		assert.deepEqual((await childrenOf(rebased, LIST)).map(label), ['Same as origin/clean, apart from the rebase']);

		// and with the working tree as the right side, an edit since is all there is
		const onDisk = { ...LIST, includeWorkingTree: true };
		repo.write({ 'g.ts': lines('g', 'by clean', 'and since') });
		try {
			const [, , wip] = await branchRoots({ git: memoized(gitRunner(repo.dir)), root: repo.dir, settings: onDisk, baseBranch: '', pullRequests: async () => undefined }) as ComparisonNode[];
			assert.deepEqual((await childrenOf(wip, onDisk)).map(label), ['g.ts']);
		} finally {
			repo.git('checkout', '-q', '--', 'g.ts');
		}
	});
});
