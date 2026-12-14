import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitRunner } from '../../git/exec';
import { type RebasePlan, interactiveRebase } from '../../git/rebase';
import { TestRepo, lines } from '../repo';

// git's editor for the todo list takes it as it is
const UNATTENDED = { GIT_SEQUENCE_EDITOR: 'true', GIT_EDITOR: 'true', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

suite('an interactive rebase from a commit', function () {
	this.timeout(60000);
	const repo = new TestRepo();
	const git = gitRunner(repo.dir);
	let root: string, one: string, two: string, three: string, other: string;
	suiteTeardown(() => repo.dispose());

	suiteSetup(() => {
		root = repo.commit('root', { 'f.ts': lines('f') });
		repo.git('checkout', '-q', '-b', 'other');
		other = repo.commit('other', { 'o.ts': lines('o') });
		repo.git('checkout', '-q', '-b', 'feat', 'master');
		one = repo.commit('one', { 'one.ts': lines('one') });
		two = repo.commit('two', { 'two.ts': lines('two') });
		three = repo.commit('three', { 'three.ts': lines('three') });
	});

	const plan = async (rev: string, start: 'beforeCommit' | 'atCommit' = 'beforeCommit', autosquash = false) => {
		const made = await interactiveRebase(git, rev, { start, autosquash });
		assert.equal(typeof made, 'object', String(made));
		return made as RebasePlan;
	};

	test('before the commit: onto its parent, with the commit in the todo list', async () => {
		assert.deepEqual(await plan(two), { args: ['rebase', '--interactive', one], commits: 2 });
		assert.deepEqual(await plan(three), { args: ['rebase', '--interactive', two], commits: 1 });
	});

	test('before the first commit of the repository: from the root', async () => {
		assert.deepEqual(await plan(root), { args: ['rebase', '--interactive', '--root'], commits: 4 });
	});

	test('at the commit: onto it, with only the commits after it', async () => {
		assert.deepEqual(await plan(one, 'atCommit'), { args: ['rebase', '--interactive', one], commits: 2 });
		assert.match(String(await interactiveRebase(git, three, { start: 'atCommit', autosquash: false })), /no commits after it/);
	});

	test('--autosquash only when asked for', async () => {
		assert.deepEqual((await plan(two, 'beforeCommit', true)).args, ['rebase', '--interactive', '--autosquash', one]);
		assert.deepEqual((await plan(one, 'atCommit', true)).args, ['rebase', '--interactive', '--autosquash', one]);
	});

	test('not for a commit of another branch, or what is no commit', async () => {
		assert.match(String(await interactiveRebase(git, other, { start: 'beforeCommit', autosquash: false })), /not in the history/);
		assert.match(String(await interactiveRebase(git, 'nothing', { start: 'beforeCommit', autosquash: false })), /not a commit/);
	});

	test('not while a rebase is under way', async () => {
		const marker = path.join(repo.dir, '.git', 'rebase-merge');
		fs.mkdirSync(marker);
		try {
			assert.match(String(await interactiveRebase(git, two, { start: 'beforeCommit', autosquash: false })), /under way/);
		} finally {
			fs.rmdirSync(marker);
		}
	});

	test('git takes what is planned: a fixup is folded in with --autosquash, and left without', async () => {
		repo.write({ 'two.ts': lines('two', 'fixed') });
		repo.git('add', '-A');
		repo.git('commit', '-q', '--fixup', two);
		const subjects = () => repo.git('log', '--format=%s', 'master..HEAD').split('\n');

		await git.run(['-c', 'rebase.autoSquash=false', ...(await plan(two)).args], undefined, { env: UNATTENDED });
		assert.deepEqual(subjects(), ['fixup! two', 'three', 'two', 'one']);

		await git.run((await plan(two, 'beforeCommit', true)).args, undefined, { env: UNATTENDED });
		assert.deepEqual(subjects(), ['three', 'two', 'one']);
		assert.equal(repo.git('show', 'HEAD~1:two.ts'), 'two\nfixed');

		// from the root too
		await git.run((await plan(root)).args, undefined, { env: UNATTENDED });
		assert.deepEqual(subjects(), ['three', 'two', 'one']);
	});
});
