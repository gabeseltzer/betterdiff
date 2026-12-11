import * as assert from 'node:assert/strict';
import { type CommitNode, childrenOf } from '../../views/nodes';
import { commitRoots } from '../../views/roots';
import { LIST, harness } from './reviewRepo';

suite('review: viewed files', function () {
	this.timeout(120000);
	const { setup, state, branchFiles } = harness();

	test('a commit whose files are all viewed is reviewed', async () => {
		const { c, context, review } = setup();
		const commits = await commitRoots(context()) as CommitNode[];
		const last = commits[commits.length - 1];
		assert.equal(last.commit.sha, c);
		await childrenOf(last, LIST);
		const [first, second] = last.files!;
		await review.setViewed(first, true);
		assert.deepEqual([...(await state(context)).reviewed], []);
		assert.deepEqual([...await review.viewedIn(last)], [first.change.path]);
		await review.setViewed(second, true);
		assert.deepEqual([...(await state(context)).reviewed], [c]);
		// c.ts is viewed in the only commit that changed it; a.ts is not viewed in a
		assert.deepEqual([...await review.viewedIn(await branchFiles(context))], ['c.ts']);

		// and not reviewed any more once one of them isn't viewed
		await review.setViewed(first, false);
		assert.deepEqual([...(await state(context)).reviewed], []);
		assert.deepEqual([...await review.viewedIn(last)], [second.change.path]);
	});

	test('a file viewed in the branch is viewed in each commit above the review base that changed it', async () => {
		const { a, b, c, context, review } = setup();
		const inCommit = async (sha: string) => {
			const node = (await commitRoots(context()) as CommitNode[]).find((n) => n.commit.sha === sha)!;
			await childrenOf(node, LIST);
			return [...await review.viewedIn(node)].sort();
		};
		const file = async (path: string) => (await branchFiles(context)).files!.find((f) => f.change.path === path)!;

		// a.ts is a's only file, and one of c's two
		await review.setViewed(await file('a.ts'), true);
		assert.deepEqual([await inCommit(a), await inCommit(b), await inCommit(c)], [['a.ts'], [], ['a.ts']]);
		assert.deepEqual([...(await state(context)).reviewed], [a]);
		await review.setViewed(await file('c.ts'), true);
		assert.deepEqual([...(await state(context)).reviewed].sort(), [a, c].sort());

		await review.setViewed(await file('a.ts'), false);
		assert.deepEqual([await inCommit(a), await inCommit(c)], [[], ['c.ts']]);
		assert.deepEqual([...(await state(context)).reviewed], []);

		// below the review base, a commit is left as it is
		await review.setReviewed(a);
		await review.setBase(a);
		await review.setViewed(await file('a.ts'), false);
		assert.deepEqual(await inCommit(a), ['a.ts']);
		assert.deepEqual([...(await state(context)).reviewed], [a]);
		await review.setViewed(await file('a.ts'), true);
		assert.deepEqual(await inCommit(c), ['a.ts', 'c.ts']);
	});

	test('a commit marked reviewed has its files viewed, and neither once it is unmarked', async () => {
		const { c, context, review } = setup();
		const commit = async () => {
			const commits = await commitRoots(context()) as CommitNode[];
			const last = commits[commits.length - 1];
			await childrenOf(last, LIST);
			return last;
		};
		await review.setReviewed(c);
		assert.deepEqual([...await review.viewedIn(await commit())].sort(), ['a.ts', 'c.ts']);
		await review.setReviewed(c, false);
		assert.deepEqual([...await review.viewedIn(await commit())], []);
		await review.setBase(c, true);
		assert.deepEqual([...await review.viewedIn(await commit())].sort(), ['a.ts', 'c.ts']);
	});
});
