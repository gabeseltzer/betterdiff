import * as assert from 'node:assert/strict';
import { childrenOf } from '../../views/nodes';
import { commitGraph } from '../../views/roots';
import { lines } from '../repo';
import { LIST, harness } from './reviewRepo';

suite('review: the base', function () {
	this.timeout(60000);
	const { setup, state, branchFiles } = harness();

	test('the review start moves a commit at a time, and says where it is under Branch changes', async () => {
		const { a, b, context, review } = setup();
		assert.equal(await review.moveBase(-1), false, 'at the merge base already');
		assert.equal(await review.moveBase(1), true);
		assert.equal((await state(context)).base?.sha, a);
		await review.moveBase(1);
		assert.equal((await state(context)).base?.sha, b);
		// a row under the comparison says so, and resets it
		const base = await branchFiles(context);
		const [note] = await childrenOf(base, LIST);
		assert.ok(note.kind === 'message' && note.label.startsWith('Review starts after ') && note.label.endsWith(' b') && note.command?.command === 'betterdiff.review.resetStart');
		assert.deepEqual(base.files!.map((f) => f.change.path), ['a.ts', 'c.ts'], 'the row is not a file');

		await review.moveBase(-1);
		assert.equal((await state(context)).base?.sha, a);
		assert.equal(await review.moveBase(-1), true);
		assert.equal((await state(context)).base, undefined, 'back at the merge base');
		assert.equal((await commitGraph(context())).divider?.down, false);
	});

	test('reviewed commits right above the base can be folded into it', async () => {
		const { a, b, c, context, review } = setup();
		await review.setReviewed(b);
		let s = await state(context);
		assert.deepEqual([...s.reviewed], [b]);
		assert.equal(s.fold, undefined, 'a is in the way');

		await review.setReviewed(a);
		s = await state(context);
		assert.deepEqual(s.fold && [s.fold.to.sha, s.fold.count], [b, 2]);
		assert.equal(s.base, undefined);

		assert.equal(await review.fold(), true);
		s = await state(context);
		assert.equal(s.base?.sha, b);
		assert.deepEqual([...s.folded].sort(), [a, b].sort());
		assert.equal(s.fold, undefined);

		const base = await branchFiles(context);
		assert.deepEqual([base.label, base.description?.startsWith('since ')], ['Branch changes', true]);
		assert.equal(base.cmp.base, b);
		assert.deepEqual(base.files!.map((f) => f.change.path), ['a.ts', 'c.ts']);

		await review.setReviewed(c);
		assert.equal((await state(context)).fold?.count, 1);
		await review.resetBase();
		assert.equal((await branchFiles(context)).description, 'vs master');
	});

	test('a stacked branch starts at the tip of the branch below, until a base is set on it', async () => {
		const { repo, a, c, context, review } = setup();
		repo.git('checkout', '-q', '-b', 'upper');
		const d = repo.commit('d', { 'd.ts': lines('d') });
		repo.commit('e', { 'e.ts': lines('e') });

		let s = await state(context);
		assert.deepEqual([s.base?.sha, s.stackedOn], [c, 'feature']);
		assert.equal(s.folded.size, 3);
		let base = await branchFiles(context);
		assert.equal(base.description, 'vs feature');
		assert.equal(base.cmp.base, c);
		assert.deepEqual(base.files!.map((f) => f.change.path), ['d.ts', 'e.ts']);
		const graph = await commitGraph(context());
		assert.deepEqual([graph.divider?.before, graph.divider?.set], [c, true]);

		// the branch below sits on the base branch
		repo.git('checkout', '-q', 'feature');
		assert.equal((await branchFiles(context)).description, 'vs master');
		assert.equal((await state(context)).base, undefined);
		// it moved on: history no longer says what the branch above is stacked on, a pull request does
		repo.commit('later', { 'later.ts': lines('later') });
		repo.git('checkout', '-q', 'upper');
		assert.equal((await state(context)).base, undefined);
		const pr = { number: 1, title: 'upper', head: 'upper', base: 'feature', url: '', draft: false };
		s = await state(() => ({ ...context(), pullRequests: async () => [pr] }));
		assert.deepEqual([s.base?.sha, s.stackedOn], [c, 'feature'], 'where the branch left the one below');
		repo.git('checkout', '-q', 'feature');
		repo.git('reset', '-q', '--hard', c);
		repo.git('checkout', '-q', 'upper');

		// a base set on the branch is kept, whatever is checked out in between
		await review.setBase(d);
		repo.git('checkout', '-q', 'feature');
		repo.git('checkout', '-q', 'upper');
		s = await state(context);
		assert.deepEqual([s.base?.sha, s.stackedOn], [d, undefined]);
		base = await branchFiles(context);
		assert.deepEqual([base.description?.startsWith('since '), base.contextValue], [true, 'betterdiff.comparison.reviewStart.stacked']);
		await review.setBase(a);
		assert.equal((await state(context)).base?.sha, a, 'below the branch below, too');

		// so is the merge base, once the base was put back there
		await review.resetBase();
		s = await state(context);
		assert.deepEqual([s.base, s.stackedOn], [undefined, undefined]);
		base = await branchFiles(context);
		assert.equal(base.description, 'vs master');
		assert.deepEqual(base.files!.map((f) => f.change.path), ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);
		const pinned = await commitGraph(context());
		assert.deepEqual([pinned.divider?.set, pinned.divider?.below], [false, 'feature']);
		assert.equal((await branchFiles(context)).contextValue, 'betterdiff.comparison.stacked');
		// and from there, or from a base that was set, back to the branch below
		assert.equal(await review.canFollowStack(), 'feature');
		await review.resetBase('default');
		assert.equal(await review.canFollowStack(), undefined, 'it is there');
		assert.equal((await commitGraph(context())).divider?.below, undefined);
		assert.equal((await branchFiles(context)).description, 'vs feature');
	});
});
