import * as assert from 'node:assert/strict';
import { ReviewController } from '../../review/controller';
import { type CommitNode, childrenOf } from '../../views/nodes';
import { type RootContext, commitRoots } from '../../views/roots';
import { lines } from '../repo';
import { LIST, harness } from './reviewRepo';

suite('review: viewed in the branch', function () {
	this.timeout(120000);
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
});
