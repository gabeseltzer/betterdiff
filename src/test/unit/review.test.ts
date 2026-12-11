import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Git, gitRunner, memoized } from '../../git/exec';
import { changedFiles, commitComparison, commitsBetween } from '../../git/model';
import { ReviewController } from '../../review/controller';
import { blameLines, deletedLines, fingerprints, patchIdOf, patchIdsOf, patchText, pathsOf } from '../../review/state';
import { type Memento, ReviewStore } from '../../review/store';
import { graphRows } from '../../views/graph';
import { type CommitNode, type ComparisonNode, type Settings, childrenOf } from '../../views/nodes';
import { type RootContext, branchRoots, commitGraph, commitRoots, currentReview } from '../../views/roots';
import { TestRepo, lines } from '../repo';

const LIST: Settings = { layout: 'list', commitsOrder: 'oldestFirst', includeWorkingTree: false };

function memento(): Memento {
	const values = new Map<string, unknown>();
	return {
		get: <T>(key: string) => values.get(key) as T | undefined,
		update: async (key, value) => {
			values.set(key, value);
		},
	};
}

/** master: base; feature: "a" (a.ts), "b" (b.ts), "c" (a.ts again, c.ts). */
function featureRepo() {
	const repo = new TestRepo();
	repo.commit('base', { 'a.ts': lines('one', 'two', 'three'), 'README.md': lines('# test') });
	repo.git('checkout', '-q', '-b', 'feature');
	const a = repo.commit('a', { 'a.ts': lines('one', 'two', 'three', 'four') });
	const b = repo.commit('b', { 'b.ts': lines('b') });
	const c = repo.commit('c', { 'a.ts': lines('zero', 'one', 'two', 'three', 'four'), 'c.ts': lines('c') });
	return { repo, a, b, c };
}

suite('review', function () {
	this.timeout(60000);
	const repos: TestRepo[] = [];
	teardown(() => {
		for (const r of repos.splice(0)) {
			r.dispose();
		}
	});
	const setup = () => {
		const made = featureRepo();
		repos.push(made.repo);
		const store = new ReviewStore(memento());
		const context = (): RootContext => ({
			git: memoized(gitRunner(made.repo.dir)), root: made.repo.dir, settings: LIST, baseBranch: '', pullRequests: async () => undefined,
			review: (branch) => store.data(made.repo.dir, branch),
		});
		return { ...made, store, context, review: new ReviewController(store, context) };
	};
	const state = async (context: () => RootContext) => (await currentReview(context()))!.state;
	const branchFiles = async (context: () => RootContext) => {
		const [base] = await branchRoots(context()) as [ComparisonNode];
		await childrenOf(base, LIST);
		return base;
	};

	test('a patch id ignores where the lines are and how they are indented', () => {
		const diff = (at: number, indent: string) => lines('diff --git a/x b/x', 'index 111..222 100644', '--- a/x', '+++ b/x', `@@ -${at},2 +${at},3 @@`, ' context', `+${indent}added`, '-removed');
		assert.equal(patchIdOf(diff(3, '')), patchIdOf(diff(40, '\t')));
		assert.notEqual(patchIdOf(diff(3, '')), patchIdOf(diff(3, '').replace('added', 'other')));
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
		assert.equal(base.label, 'feature ↔ review base');
		assert.equal(base.cmp.base, b);
		assert.deepEqual(base.files!.map((f) => f.change.path), ['a.ts', 'c.ts']);

		await review.setReviewed(c);
		assert.equal((await state(context)).fold?.count, 1);
		await review.resetBase();
		assert.equal((await branchFiles(context)).label, 'feature ↔ master');
	});

	test('the base can sit above a commit that is not reviewed', async () => {
		const { a, b, context, review } = setup();
		await review.setBase(b);
		const s = await state(context);
		assert.equal(s.base?.sha, b);
		assert.deepEqual([...s.reviewed], []);
		assert.ok(s.folded.has(a));
		await review.setBase(a, true);
		assert.deepEqual([...(await state(context)).reviewed], [a]);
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
		assert.equal(base.label, 'upper ↔ feature');
		assert.equal(base.cmp.base, c);
		assert.deepEqual(base.files!.map((f) => f.change.path), ['d.ts', 'e.ts']);
		const graph = await commitGraph(context());
		assert.deepEqual([graph.divider?.before, graph.divider?.set], [c, true]);

		// the branch below sits on the base branch
		repo.git('checkout', '-q', 'feature');
		assert.equal((await branchFiles(context)).label, 'feature ↔ master');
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
		assert.deepEqual([base.label, base.contextValue], ['upper ↔ review base', 'betterdiff.comparison.reviewBase.stacked']);
		await review.setBase(a);
		assert.equal((await state(context)).base?.sha, a, 'below the branch below, too');

		// so is the merge base, once the base was put back there
		await review.resetBase();
		s = await state(context);
		assert.deepEqual([s.base, s.stackedOn], [undefined, undefined]);
		base = await branchFiles(context);
		assert.equal(base.label, 'upper ↔ master');
		assert.deepEqual(base.files!.map((f) => f.change.path), ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);
		const pinned = await commitGraph(context());
		assert.deepEqual([pinned.divider?.set, pinned.divider?.below], [false, 'feature']);
		assert.equal((await branchFiles(context)).contextValue, 'betterdiff.comparison.stacked');
		// and from there, or from a base that was set, back to the branch below
		assert.equal(await review.canFollowStack(), 'feature');
		await review.resetBase('default');
		assert.equal(await review.canFollowStack(), undefined, 'it is there');
		assert.equal((await commitGraph(context())).divider?.below, undefined);
		assert.equal((await branchFiles(context)).label, 'upper ↔ feature');
	});

	test('a rebase keeps what is reviewed and where the base is; an amended commit is told', async () => {
		const { repo, a, b, context, review } = setup();
		await review.setReviewed(a);
		await review.setReviewed(b);
		await review.fold();

		repo.git('checkout', '-q', 'master');
		repo.commit('elsewhere', { 'other.ts': lines('other') });
		repo.git('checkout', '-q', 'feature');
		repo.git('rebase', '-q', 'master');
		let s = await state(context);
		assert.notEqual(s.commits[0].sha, a);
		assert.deepEqual(s.commits.map((c) => [c.subject, s.reviewed.has(c.sha)]), [['a', true], ['b', true], ['c', false]]);
		assert.equal(s.base?.subject, 'b');
		assert.deepEqual([...s.amended], []);

		// b is rewritten: it isn't the commit that was reviewed any more
		repo.git('reset', '-q', '--hard', 'HEAD~1');
		repo.write({ 'b.ts': lines('b', 'and more') });
		repo.git('commit', '-q', '-a', '--amend', '--no-edit');
		s = await state(context);
		assert.deepEqual(s.commits.map((c) => [c.subject, s.reviewed.has(c.sha), s.amended.has(c.sha)]), [['a', true, false], ['b', false, true]]);
		assert.equal(s.base, undefined, 'the commit the base was at is gone');

		// what the amend changed: the commit as it was reviewed against the commit as it is
		const now = s.commits[1].sha;
		assert.equal(s.amendedFrom.get(now), b, 'reviewed before the rebase, as b');
		const git = gitRunner(repo.dir);
		const [before, after] = [await patchText(git, b), await patchText(git, now)];
		assert.ok(before?.includes('+b') && !before.includes('+and more'));
		assert.ok(after?.includes('+and more'));
		assert.equal(await patchText(git, '0123456789012345678901234567890123456789'), undefined);
	});

	test('a file stays viewed until what it shows changes', async () => {
		const { repo, context, review } = setup();
		let base = await branchFiles(context);
		const file = (path: string) => base.files!.find((f) => f.change.path === path)!;
		await review.setViewed(file('a.ts'), true);
		await review.setViewed(file('b.ts'), true);
		base = await branchFiles(context);
		assert.deepEqual([...await review.viewedIn(base)].sort(), ['a.ts', 'b.ts']);

		repo.commit('d', { 'a.ts': lines('zero', 'one', 'two', 'three', 'four', 'five') });
		base = await branchFiles(context);
		assert.deepEqual([...await review.viewedIn(base)], ['b.ts'], 'a.ts changed since it was viewed');

		await review.setViewed(file('b.ts'), false);
		assert.deepEqual([...await review.viewedIn(await branchFiles(context))], []);
	});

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

	test('the graph has the review base and each commit\'s state', async () => {
		const { a, b, context, review } = setup();
		let graph = await commitGraph(context());
		assert.equal(graph.divider?.set, false);
		assert.equal(graph.rows.find((r) => r.sha === graph.divider?.before)?.boundary, true, 'unset, it is above the merge base');

		await review.setReviewed(a);
		await review.setBase(a);
		await review.setReviewed(b);
		graph = await commitGraph(context());
		assert.equal(graph.divider?.before, a);
		assert.deepEqual(graph.divider?.fold, { sha: b, count: 1 });
		const said = graphRows(graph).map((r) => [r.subject, r.review && [r.review.reviewed, r.review.folded]]);
		assert.deepEqual(said, [['c', [false, false]], ['b', [true, false]], ['a', [true, true]], ['base', undefined]]);
	});

	test('one git command answers for every file and every commit, and commits are only asked once', async () => {
		const { repo } = setup();
		repo.git('mv', 'b.ts', 'renamed.ts');
		repo.commit('rename', { 'renamed.ts': lines('b', 'and more', 'and more still') });
		repo.git('checkout', '-q', '-b', 'other', 'master');
		repo.commit('other', { 'other.ts': lines('other') });
		repo.git('checkout', '-q', 'feature');
		repo.git('merge', '-q', '--no-edit', 'other');
		const runs: string[] = [];
		const plain = gitRunner(repo.dir);
		const git: Git = { cwd: plain.cwd, run: (args, ok) => (runs.push(args.join(' ')), plain.run(args, ok)) };
		const [master, head] = [repo.git('rev-parse', 'master'), repo.git('rev-parse', 'HEAD')];
		const cmp = { base: master, head, baseLabel: 'master', headLabel: 'feature' };

		// a file's fingerprint is what its own diff hashes to
		const changes = await changedFiles(plain, master, head);
		runs.length = 0;
		const prints = await fingerprints(git, cmp, changes);
		assert.deepEqual([...prints.keys()].sort(), changes.map((c) => c.path).sort());
		assert.equal(runs.length, 2, 'the names and the patch');
		for (const change of changes) {
			const own = repo.git('diff', '--find-renames', master, head, '--', ...new Set([change.oldPath ?? change.path, change.path]));
			assert.equal(prints.get(change.path), patchIdOf(own), change.path);
		}
		await fingerprints(git, cmp, changes);
		assert.equal(runs.length, 2, 'two commits differ the same the next time');

		// on disk: the untracked files too, and nothing is remembered
		repo.write({ 'new.ts': lines('new'), 'a.ts': lines('changed') });
		try {
			const onDisk = { ...cmp, head: ':working-tree:' };
			const disk = await fingerprints(git, onDisk, await changedFiles(plain, master, ':working-tree:'));
			assert.equal(disk.get('new.ts'), repo.git('hash-object', '--', 'new.ts'));
			assert.notEqual(disk.get('a.ts'), prints.get('a.ts'));
			assert.equal(disk.get('c.ts'), prints.get('c.ts'));
			runs.length = 0;
			await fingerprints(git, onDisk, []);
			assert.equal(runs.length, 2);
		} finally {
			fs.rmSync(path.join(repo.dir, 'new.ts'));
			repo.git('checkout', '-q', '--', 'a.ts');
		}

		// the commits: what each changed is what its own comparison lists, a merge against its first parent
		const commits = await commitsBetween(plain, master, head);
		assert.ok(commits.some((c) => c.parents.length > 1));
		runs.length = 0;
		const paths = await pathsOf(git, commits);
		assert.equal(runs.length, 1);
		for (const commit of commits) {
			const own = commitComparison(commit);
			assert.deepEqual([...paths.get(commit.sha)!].sort(), (await changedFiles(plain, own.base, own.head)).map((c) => c.path).sort(), commit.subject);
		}
		await pathsOf(git, commits);
		assert.equal(runs.length, 1);

		const ids = await patchIdsOf(git, commits);
		assert.equal(runs.length, 2, 'one show for them all');
		assert.equal(new Set(ids).size, commits.length);
		for (const [i, commit] of commits.entries()) {
			assert.equal(ids[i], commit.parents.length > 1 ? commit.sha : patchIdOf(repo.git('show', '--format=', '--patch', commit.sha)), commit.subject);
		}
		await patchIdsOf(git, commits);
		assert.equal(runs.length, 2);

		// a blame of two commits is kept
		runs.length = 0;
		const first = await blameLines(git, master, head, 'a.ts');
		assert.deepEqual(await blameLines(git, master, head, 'a.ts'), first);
		assert.equal(runs.filter((r) => r.startsWith('blame')).length, 1);
	});

	test('blame says which commit wrote each line since the base', async () => {
		const { repo, a, c } = setup();
		const git = gitRunner(repo.dir);
		const blamed = await blameLines(git, repo.git('rev-parse', 'master'), c, 'a.ts');
		assert.deepEqual([...blamed].sort(([x], [y]) => x - y), [[1, c], [5, a]]);
	});

	test('a reverse blame says which commit deleted each line of the base', async () => {
		const { repo, a, b, c } = setup();
		// d deletes "two" (line 2 at master), e deletes "three" (line 3)
		const d = repo.commit('d', { 'a.ts': lines('zero', 'one', 'three', 'four') });
		const e = repo.commit('e', { 'a.ts': lines('zero', 'one', 'four') });
		const git = gitRunner(repo.dir);
		const master = repo.git('rev-parse', 'master');
		const deleted = await deletedLines(git, master, e, 'a.ts', [a, b, c, d, e]);
		assert.deepEqual([...deleted].sort(([x], [y]) => x - y), [[2, d], [3, e]]);
		// from a base inside the branch, and with the working tree as the head
		repo.write({ 'a.ts': lines('zero', 'four') });
		try {
			assert.deepEqual([...await deletedLines(git, d, ':working-tree:', 'a.ts', [a, b, c, d, e])], [[3, e]], '"three" is line 3 at d; "one" is only gone on disk');
		} finally {
			repo.git('checkout', '-q', '--', 'a.ts');
		}
	});
});
