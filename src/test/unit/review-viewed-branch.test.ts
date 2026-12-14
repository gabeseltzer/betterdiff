import * as assert from 'node:assert/strict';
import { ReviewController } from '../../review/controller';
import { type CommitNode, type ComparisonNode, childrenOf } from '../../views/nodes';
import { type RootContext, commitRoots, stackRoots } from '../../views/roots';
import { lines } from '../repo';
import { LIST, harness } from './reviewRepo';

suite('review: viewed in the branch', function () {
	this.timeout(60000);
	const { setup, branchFiles } = harness();

	test('a file viewed in every commit above the review base that changed it is viewed in the branch', async () => {
		const { repo, a, b, c, store, context, review } = setup();
		const file = async (sha: string, path: string) => {
			const node = (await commitRoots(context()) as CommitNode[]).find((n) => n.commit.sha === sha)!;
			await childrenOf(node, LIST);
			return node.files!.find((f) => f.change.path === path)!;
		};
		const inBranch = async (ctx = context) => [...await review.viewedIn(await branchFiles(ctx))].sort();

		// a.ts is changed by a and by c: it takes both
		await review.setViewed(await file(a, 'a.ts'), true);
		assert.deepEqual(await inBranch(), []);
		await review.setViewed(await file(c, 'a.ts'), true);
		assert.deepEqual(await inBranch(), ['a.ts']);
		await review.setViewed(await file(a, 'a.ts'), false);
		assert.deepEqual(await inBranch(), []);
		assert.deepEqual([...await review.viewedIn((await file(c, 'a.ts')).owner)], ['a.ts'], 'c keeps its own');

		// a commit's checkbox is its files' checkboxes
		await review.setReviewed(a);
		await review.setReviewed(b);
		assert.deepEqual(await inBranch(), ['a.ts', 'b.ts']);
		await review.setReviewed(c);
		assert.deepEqual(await inBranch(), ['a.ts', 'b.ts', 'c.ts']);
		await review.setReviewed(c, false);
		assert.deepEqual(await inBranch(), ['b.ts']);

		// above the review base, only the commits above it count
		await review.setBase(a);
		await review.setViewed(await file(c, 'a.ts'), true);
		assert.deepEqual(await inBranch(), ['a.ts', 'b.ts']);
		// and a commit below it says nothing of the comparison
		await review.setViewed(await file(a, 'a.ts'), false);
		assert.deepEqual(await inBranch(), ['a.ts', 'b.ts']);
		await review.resetBase();

		// what is not committed was not seen in any commit
		const onDisk = (): RootContext => ({ ...context(), settings: { ...LIST, includeWorkingTree: true } });
		const withDisk = new ReviewController(store, onDisk);
		repo.write({ 'c.ts': lines('c', 'not committed') });
		try {
			await withDisk.setReviewed(c, true);
			assert.deepEqual(await inBranch(onDisk), ['b.ts']);
		} finally {
			repo.git('checkout', '-q', '--', 'c.ts');
		}
		await withDisk.setReviewed(c, false);
		await withDisk.setReviewed(c, true);
		assert.deepEqual(await inBranch(onDisk), ['b.ts', 'c.ts']);
	});

	test('a file viewed in a branch of the Stack view is viewed in each of its commits that changed it', async () => {
		const { repo, a, b, c, context, review } = setup();
		repo.git('checkout', '-q', '-b', 'upper');
		const d = repo.commit('d', { 'a.ts': lines('zero', 'one', 'two', 'three', 'four', 'five'), 'd.ts': lines('d') });
		const layer = async (branch: string, path: string) => {
			const node = (await stackRoots(context()) as ComparisonNode[]).find((n) => n.branch === branch)!;
			await childrenOf(node, LIST);
			return node.files!.find((f) => f.change.path === path)!;
		};
		const inCommit = async (sha: string) => {
			const node = (await commitRoots(context()) as CommitNode[]).find((n) => n.commit.sha === sha)!;
			await childrenOf(node, LIST);
			return [...await review.viewedIn(node)].sort();
		};
		const reviewed = async () => [...(await review.current())!.state.reviewed].sort();

		// the branch below: its two commits that changed a.ts, and not the one above
		await review.setViewed(await layer('feature', 'a.ts'), true);
		assert.deepEqual([await inCommit(a), await inCommit(b), await inCommit(c), await inCommit(d)], [['a.ts'], [], ['a.ts'], []]);
		assert.deepEqual(await reviewed(), [a], 'a commit with all its files viewed is reviewed');
		await review.setViewed(await layer('feature', 'c.ts'), true);
		assert.deepEqual(await reviewed(), [a, c].sort());

		// the checked-out branch: the Branch view's comparison (upper ↔ feature) follows
		await review.setViewed(await layer('upper', 'a.ts'), true);
		assert.deepEqual(await inCommit(d), ['a.ts']);
		assert.deepEqual([...await review.viewedIn(await branchFiles(context))], ['a.ts']);

		// and the same for not
		await review.setViewed(await layer('upper', 'a.ts'), false);
		assert.deepEqual(await inCommit(d), []);
		assert.deepEqual([...await review.viewedIn(await branchFiles(context))], []);
		await review.setViewed(await layer('feature', 'a.ts'), false);
		assert.deepEqual([await inCommit(a), await inCommit(c)], [[], ['c.ts']]);
		assert.deepEqual(await reviewed(), []);
	});

	test('a branch of the Stack view follows its commits, and the Branch view\'s comparison', async () => {
		const { repo, a, b, c, context, review } = setup();
		repo.git('checkout', '-q', '-b', 'upper');
		const d = repo.commit('d', { 'a.ts': lines('zero', 'one', 'two', 'three', 'four', 'five'), 'd.ts': lines('d') });
		const node = async (branch: string) => {
			const layer = (await stackRoots(context()) as ComparisonNode[]).find((n) => n.branch === branch)!;
			await childrenOf(layer, LIST);
			return layer;
		};
		const inLayer = async (branch: string) => [...await review.viewedIn(await node(branch))].sort();
		const inBranch = async () => [...await review.viewedIn(await branchFiles(context))].sort();
		const file = async (sha: string, path: string) => {
			const commit = (await commitRoots(context()) as CommitNode[]).find((n) => n.commit.sha === sha)!;
			await childrenOf(commit, LIST);
			return commit.files!.find((f) => f.change.path === path)!;
		};
		const branchFile = async (path: string) => (await branchFiles(context)).files!.find((f) => f.change.path === path)!;

		// a commit's file: its branch has the file viewed once every commit of it that changed it does
		await review.setViewed(await file(a, 'a.ts'), true);
		assert.deepEqual(await inLayer('feature'), []);
		await review.setViewed(await file(c, 'a.ts'), true);
		assert.deepEqual([await inLayer('feature'), await inLayer('upper'), await inBranch()], [['a.ts'], [], []]);
		await review.setViewed(await file(a, 'a.ts'), false);
		assert.deepEqual(await inLayer('feature'), []);

		// a commit's checkbox
		await review.setReviewed(b);
		assert.deepEqual(await inLayer('feature'), ['b.ts']);
		await review.setReviewed(d);
		assert.deepEqual([await inLayer('upper'), await inBranch()], [['a.ts', 'd.ts'], ['a.ts', 'd.ts']]);
		await review.setReviewed(d, false);
		assert.deepEqual([await inLayer('upper'), await inBranch(), await inLayer('feature')], [[], [], ['b.ts']]);

		// a file of the Branch view's comparison (upper ↔ feature), through the commits it marks
		await review.setViewed(await branchFile('d.ts'), true);
		assert.deepEqual(await inLayer('upper'), ['d.ts']);
		await review.setViewed(await branchFile('d.ts'), false);
		assert.deepEqual(await inLayer('upper'), []);

		// with the base at the merge base, the comparison takes in both branches: a.ts in it marks
		// a, c and d, and so each branch's a.ts
		await review.resetBase();
		assert.deepEqual(await inBranch(), ['b.ts'], 'b was reviewed: its file is viewed now that it is above the base');
		await review.setViewed(await branchFile('a.ts'), true);
		assert.deepEqual([await inLayer('feature'), await inLayer('upper')], [['a.ts', 'b.ts'], ['a.ts']]);
		// and a branch's a.ts not viewed is the whole comparison's not viewed
		await review.setViewed((await node('feature')).files!.find((f) => f.change.path === 'a.ts')!, false);
		assert.deepEqual([await inLayer('feature'), await inLayer('upper'), await inBranch()], [['b.ts'], ['a.ts'], ['b.ts']]);

		// marking a commit reviewed as the base moves to it reaches its branch in the Stack view
		await review.setBase(c, true);
		assert.deepEqual(await inLayer('feature'), ['b.ts', 'c.ts'], 'a.ts is still not viewed in a');
		assert.deepEqual(await inBranch(), ['a.ts'], 'only d is above the base, and it has a.ts viewed');
	});
});
