import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Git, gitRunner } from '../../git/exec';
import { changedFiles, commitComparison, commitsBetween } from '../../git/model';
import { rewriteCommit } from '../../git/rewrite';
import { blameLines, deletedLines, fingerprints, patchIdOf, patchIdsOf, patchText, pathsOf, sinceReviewed } from '../../review/state';
import { type CommitNode, childrenOf } from '../../views/nodes';
import { graphRows, sharedPrefix } from '../../views/graph';
import { commitGraph } from '../../views/roots';
import { lines } from '../repo';
import { LIST, harness } from './reviewRepo';

suite('review', function () {
	this.timeout(60000);
	const { setup, state, branchFiles } = harness();

	test('a patch id ignores where the lines are and how they are indented', () => {
		const diff = (at: number, indent: string) => lines('diff --git a/x b/x', 'index 111..222 100644', '--- a/x', '+++ b/x', `@@ -${at},2 +${at},3 @@`, ' context', `+${indent}added`, '-removed');
		assert.equal(patchIdOf(diff(3, '')), patchIdOf(diff(40, '\t')));
		assert.notEqual(patchIdOf(diff(3, '')), patchIdOf(diff(3, '').replace('added', 'other')));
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

	test('what an amend changed is the files it left otherwise than they were reviewed, a rebase in between left out', async () => {
		const { repo, c, context, review } = setup();
		await review.setReviewed(c);
		const git = gitRunner(repo.dir);

		// the parent elsewhere, and c.ts edited: a.ts, which the rebase moved, isn't in it
		repo.git('checkout', '-q', 'master');
		repo.commit('elsewhere', { 'a.ts': lines('one', 'two', 'three', 'four', 'five') });
		repo.git('checkout', '-q', 'feature');
		repo.git('rebase', '-q', '-X', 'theirs', 'master');
		repo.write({ 'c.ts': lines('c', 'and more') });
		repo.git('commit', '-q', '-a', '--amend', '--no-edit');
		const s = await state(context);
		const now = s.commits.at(-1)!;
		assert.equal(s.amendedFrom.get(now.sha), c);
		const since = await sinceReviewed(git, c, now);
		assert.ok(since);
		assert.deepEqual(since.files.map((f) => f.path), ['c.ts']);
		assert.deepEqual(since.conflicts, []);
		assert.equal(await sinceReviewed(git, '0123456789012345678901234567890123456789', now), undefined);
	});

	test('an amended commit keeps viewed the files the amend left as they were reviewed', async () => {
		const { repo, c, context, review } = setup();
		await review.setReviewed(c);
		const commitFiles = async () => {
			const s = await state(context);
			const commit = s.commits.at(-1)!;
			const node: CommitNode = { kind: 'commit', id: commit.sha, git: context().git, root: repo.dir, commit, cmp: commitComparison(commit) };
			await childrenOf(node, LIST);
			return { s, commit, viewed: [...await review.viewedIn(node)].sort() };
		};

		repo.write({ 'c.ts': lines('c', 'and more') });
		repo.git('commit', '-q', '-a', '--amend', '--no-edit');
		await review.carryAmended();
		let { s, commit, viewed } = await commitFiles();
		assert.deepEqual(viewed, ['a.ts'], 'c.ts is to be looked at again');
		assert.ok(!s.reviewed.has(commit.sha) && s.amended.has(commit.sha));

		// carried once: a.ts unticked since stays so
		await review.setReviewed(commit.sha, false);
		await review.carryAmended();
		assert.deepEqual((await commitFiles()).viewed, []);

		// viewing c.ts makes it reviewed again
		await review.setReviewed(commit.sha, true);
		({ s, commit } = await commitFiles());
		assert.ok(s.reviewed.has(commit.sha));

		// an amend that only takes c.ts out leaves the rest as reviewed: reviewed still
		repo.git('rm', '-q', 'c.ts');
		repo.git('commit', '-q', '--amend', '--no-edit');
		await review.carryAmended();
		({ s, commit, viewed } = await commitFiles());
		assert.deepEqual(viewed, ['a.ts']);
		assert.ok(s.reviewed.has(commit.sha) && !s.amended.has(commit.sha));
	});

	test('a commit amended while it is being reviewed keeps viewed the files the amend left as they were', async () => {
		const { repo, c, context, review } = setup();
		const commitFiles = async () => {
			const s = await state(context);
			const commit = s.commits.at(-1)!;
			const node: CommitNode = { kind: 'commit', id: commit.sha, git: context().git, root: repo.dir, commit, cmp: commitComparison(commit) };
			const files = (await childrenOf(node, LIST)).filter((n) => n.kind === 'file');
			return { s, commit, files, viewed: [...await review.viewedIn(node)].sort() };
		};
		const view = async (path: string) => review.setViewed((await commitFiles()).files.find((f) => f.change.path === path)!, true);
		const branchViewed = async () => [...await review.viewedIn(await branchFiles(context))].sort();

		// partway through c: a.ts is viewed, c.ts is edited and saved into the commit
		await view('a.ts');
		const done = await rewriteCommit(context().git, { rev: c, file: 'c.ts', text: lines('c', 'and more') }, 'amend');
		repo.git('status');
		assert.equal(done?.amended, c);
		await review.carryRewritten(c, done.commit);
		let { s, commit, viewed } = await commitFiles();
		assert.equal(commit.sha, done.commit);
		assert.deepEqual(viewed, ['a.ts'], 'a.ts is as it was viewed; c.ts was never viewed');
		assert.ok(!s.reviewed.has(commit.sha) && !s.amended.has(commit.sha));

		// the file that is edited is the one to look at again
		await review.setReviewed(commit.sha, false);
		await view('c.ts');
		const again = await rewriteCommit(context().git, { rev: commit.sha, file: 'c.ts', text: lines('c', 'and more still') }, 'amend');
		repo.git('status');
		await review.carryRewritten(commit.sha, again!.commit);
		assert.deepEqual((await commitFiles()).viewed, []);

		// an older commit: the ones replayed after it stay as they were, and so does the branch's file
		await review.setReviewed((await state(context)).commits[1].sha, true);
		await view('c.ts');
		assert.deepEqual(await branchViewed(), ['b.ts', 'c.ts']);
		const first = (await state(context)).commits[0].sha;
		const older = await rewriteCommit(context().git, { rev: first, file: 'a.ts', text: lines('one', 'two', 'three', 'four', 'five') }, 'amend');
		repo.git('status');
		await review.carryRewritten(first, older!.commit);
		({ s, viewed } = await commitFiles());
		assert.deepEqual(viewed, ['c.ts']);
		assert.deepEqual(s.commits.map((k) => s.reviewed.has(k.sha)), [false, true, false]);
		assert.deepEqual(await branchViewed(), ['b.ts', 'c.ts']);

		// an amend that leaves only viewed files in the commit: it is reviewed
		const was = (await commitFiles()).commit.sha;
		repo.git('checkout', '-q', 'HEAD~1', '--', 'a.ts');
		repo.git('commit', '-q', '--amend', '--no-edit');
		await review.carryRewritten(was, repo.git('rev-parse', 'HEAD'));
		({ s, commit, viewed } = await commitFiles());
		assert.deepEqual(viewed, ['c.ts']);
		assert.ok(s.reviewed.has(commit.sha));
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
		// how far the review is: of the commits above its start
		assert.deepEqual(graph.progress, { viewed: 1, total: 2, changed: 0 });
		assert.deepEqual([graph.divider?.label, graph.divider?.up, graph.divider?.down], ['Review starts here', true, true]);

		// one of c's two files viewed: the commit is half looked at
		const s = await state(context);
		const commit = s.commits.at(-1)!;
		const node: CommitNode = { kind: 'commit', id: commit.sha, git: context().git, root: context().root, commit, cmp: commitComparison(commit) };
		await childrenOf(node, LIST);
		await review.setViewed(node.files!.find((f) => f.change.path === 'c.ts')!, true);
		const c = (await commitGraph(context())).rows.find((r) => r.sha === commit.sha)?.review;
		assert.deepEqual([c?.reviewed, c?.partial, c?.left], [false, true, 1]);
	});

	test('branches are named in the graph by what they do not share', () => {
		assert.equal(sharedPrefix(['feature/retry-queue', 'feature/retry-ui', 'feature/queue-core']), 'feature/');
		assert.equal(sharedPrefix(['feature-1', 'feature-2']), '');
		assert.equal(sharedPrefix(['only/one']), '');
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
