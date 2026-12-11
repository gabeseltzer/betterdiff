import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitRunner } from '../../git/exec';
import { EditError, type How, commitTarget, mergeIntoWorkingTree, rewriteCommit as rewrite, writersOf } from '../../git/rewrite';
import { TestRepo, lines } from '../repo';

// One suite in 3 files (rewrite, rewrite-carry, rewrite-targets): mocha runs files side by side, not
// the tests of one, and each file takes about as long as the others.
export function rewriteSuite(part: number): void {
	const test = (inPart: number): Mocha.TestFunction | ((...args: unknown[]) => void) => (inPart === part ? globalThis.test : () => { });
	suite(`saving an edit of a commit's file (${part} of 3)`, function () {
		this.timeout(60000);
		let repo: TestRepo;
		let git: ReturnType<typeof gitRunner>;
		let first: string;
		let second: string;
		let third: string;
		const rewriteCommit = (g: typeof git, rev: string, file: string, text: string, how: How, target?: string) => rewrite(g, { rev, file, text }, how, target);
		const subjects = () => repo.git('log', '--format=%s', '--reverse').split('\n');
		const read = (file: string) => fs.readFileSync(path.join(repo.dir, file), 'utf8');

		// made once, and copied for each test
		let template: TestRepo;
		suiteSetup(() => {
			template = new TestRepo();
			fs.appendFileSync(path.join(template.dir, '.git', 'config'), '[core]\n\tautocrlf = false\n[commit]\n\tgpgsign = false\n[user]\n\tname = me\n\temail = me@me\n');
			template.commit('base', { 'f.ts': lines('one', 'two', 'three', 'four', 'five', 'six', 'seven'), 'g.ts': lines('g') });
			first = template.commit('first', { 'f.ts': lines('one', 'two, first', 'three', 'four', 'five', 'six', 'seven') });
			second = template.commit('second', { 'g.ts': lines('g', 'second') });
			third = template.commit('third', { 'f.ts': lines('one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven') });
		});
		suiteTeardown(() => template.dispose());
		setup(() => {
			repo = new TestRepo('betterdiff-', template);
			git = gitRunner(repo.dir);
		});
		teardown(() => repo.dispose());

		test(1)('amending an old commit rewrites it and replays the later ones, the working tree following', async () => {
			const edited = lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven');
			const done = await rewriteCommit(git, first, 'f.ts', edited, 'amend');
			assert.ok(done);
			assert.equal(done.replayed, 2);
			assert.deepEqual(subjects(), ['base', 'first', 'second', 'third']);
			assert.equal(repo.git('rev-parse', 'HEAD'), done.head);
			assert.equal(repo.git('rev-parse', 'HEAD~2'), done.commit);
			assert.equal(repo.git('symbolic-ref', '--short', 'HEAD'), 'master');
			assert.equal(repo.git('show', `${done.commit}:f.ts`) + '\n', edited);
			// the author stays, and what is on disk is the new tip
			assert.equal(repo.git('log', '-1', '--format=%an', done.commit), 't');
			assert.equal(read('f.ts'), lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven'));
			assert.equal(repo.git('status', '--porcelain'), '');
			// the later commits change what they changed
			assert.equal(repo.git('diff', '--stat', `${third}~1`, third), repo.git('diff', '--stat', 'HEAD~1', 'HEAD'));
		});

		test(1)('a fixup commit goes right above the commit, under the later ones', async () => {
			const done = await rewriteCommit(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'fixup');
			assert.ok(done);
			assert.deepEqual(subjects(), ['base', 'first', 'fixup! first', 'second', 'third']);
			assert.equal(repo.git('rev-parse', 'HEAD~3'), first);
			assert.equal(repo.git('rev-parse', 'HEAD~2'), done.commit);
			assert.equal(repo.git('log', '-1', '--format=%an', done.commit), 'me');
			assert.equal(repo.git('diff', '--stat', first, done.commit).includes('1 insertion(+)'), true);
			assert.equal(repo.git('status', '--porcelain'), '');
			// a fixup of the fixup is a fixup of the same commit
			const again = await rewriteCommit(git, done.commit, 'f.ts', lines('nil', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'fixup');
			assert.ok(again);
			assert.deepEqual(subjects(), ['base', 'first', 'fixup! first', 'fixup! first', 'second', 'third']);
		});

		test(1)('the commit checked out is amended in place; an edit that changes nothing does nothing', async () => {
			const target = await commitTarget(git, third);
			assert.ok(typeof target !== 'string');
			assert.deepEqual({ subject: target.subject, later: target.later }, { subject: 'third', later: 0 });
			assert.equal(await rewriteCommit(git, third, 'f.ts', read('f.ts'), 'amend'), undefined);
			assert.equal(repo.git('rev-parse', 'HEAD'), third);
			const done = await rewriteCommit(git, third, 'f.ts', read('f.ts') + 'eight\n', 'amend');
			assert.equal(done?.replayed, 0);
			assert.equal(repo.git('rev-parse', 'HEAD~1'), second);
			assert.ok(read('f.ts').endsWith('eight\n'));
		});

		test(2)('an edit a later commit conflicts with, or uncommitted changes are in the way of, changes nothing', async () => {
			await assert.rejects(rewriteCommit(git, first, 'f.ts', lines('one', 'two, first', 'three', 'four', 'five', 'six, edited', 'seven'), 'amend'), (e: unknown) => e instanceof EditError && /conflicts with a later commit, \w+ third, in f\.ts/.test(e.message));
			assert.equal(repo.git('rev-parse', 'HEAD'), third);
			assert.equal(repo.git('status', '--porcelain'), '');

			// uncommitted changes where the edit is, or staged ones in the file
			const edited = lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven');
			repo.write({ 'f.ts': 'nil\n' + read('f.ts') });
			await assert.rejects(rewriteCommit(git, first, 'f.ts', edited, 'fixup'), (e: unknown) => e instanceof EditError && /uncommitted changes to f\.ts conflict/.test(e.message));
			repo.write({ 'f.ts': read('f.ts').slice(4) + 'staged\n' });
			repo.git('add', 'f.ts');
			await assert.rejects(rewriteCommit(git, first, 'f.ts', edited, 'fixup'), (e: unknown) => e instanceof EditError && /staged/.test(e.message));
			assert.equal(repo.git('rev-parse', 'HEAD'), third);
			assert.ok(read('f.ts').endsWith('staged\n'));
			assert.equal(repo.git('status', '--porcelain'), 'M  f.ts');
		});

		test(2)('uncommitted changes stay: in the edited file merged over the edit, in others as they are', async () => {
			repo.write({ 'f.ts': read('f.ts') + 'uncommitted\n', 'g.ts': lines('g', 'second', 'staged') });
			repo.git('add', 'g.ts');
			const done = await rewriteCommit(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'amend');
			assert.ok(done);
			assert.equal(repo.git('show', 'HEAD:f.ts') + '\n', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven'));
			assert.equal(read('f.ts'), lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven', 'uncommitted'));
			assert.equal(repo.git('status', '--porcelain'), 'M f.ts\nM  g.ts');
			assert.equal(repo.git('diff', '--stat').includes('1 insertion(+)'), true);
		});

		test(2)('a fixup at the tip rewrites nothing: the edit is carried to what is checked out', async () => {
			const done = await rewriteCommit(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'fixupTip');
			assert.ok(done);
			assert.deepEqual(subjects(), ['base', 'first', 'second', 'third', 'fixup! first']);
			assert.equal(repo.git('rev-parse', 'HEAD~1'), third);
			assert.deepEqual([done.replayed, done.commit], [0, done.head]);
			assert.equal(read('f.ts'), lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven'));
			assert.equal(repo.git('status', '--porcelain'), '');
			// where the tip has other lines than the commit had, it can't be carried
			await assert.rejects(rewriteCommit(git, first, 'f.ts', lines('one', 'two, first', 'three', 'four', 'five', 'six, edited', 'seven'), 'fixupTip'), (e: unknown) => e instanceof EditError && /can't be carried/.test(e.message));
			assert.equal(repo.git('rev-parse', 'HEAD'), done.head);
		});

		test(3)('an edit of the tip goes to the commit that wrote the lines it changed', async () => {
			const base = repo.git('rev-parse', `${first}~1`);
			const tipText = read('f.ts');
			const edit = (text: string) => ({ rev: third, file: 'f.ts', text });
			// a line `first` wrote, one `third` wrote, a line older than the range, and lines put between two commits' lines
			assert.deepEqual(await writersOf(git, base, edit(tipText.replace('two, first', 'two, edited'))), [first]);
			assert.deepEqual(await writersOf(git, base, edit(tipText.replace('six, third\n', ''))), [third]);
			assert.deepEqual(await writersOf(git, base, edit(tipText.replace('four', 'four, edited'))), []);
			assert.deepEqual(await writersOf(git, base, edit(tipText.replace('two, first', 'two, edited').replace('six, third', 'six, edited'))), [first, third]);
			assert.deepEqual(await writersOf(git, base, edit(tipText.replace('one\n', 'one\none and a half\n'))), [first]);

			const done = await rewriteCommit(git, third, 'f.ts', tipText.replace('two, first', 'two, edited'), 'amend', first);
			assert.ok(done);
			assert.deepEqual(subjects(), ['base', 'first', 'second', 'third']);
			assert.equal(repo.git('show', 'HEAD~2:f.ts') + '\n', lines('one', 'two, edited', 'three', 'four', 'five', 'six', 'seven'));
			assert.equal(read('f.ts'), lines('one', 'two, edited', 'three', 'four', 'five', 'six, third', 'seven'));
		});

		test(3)('what a remote has of the commits a change rewrites is counted', async () => {
			const origin = new TestRepo('betterdiff-origin-');
			try {
				repo.git('remote', 'add', 'origin', origin.dir);
				repo.git('push', '-q', 'origin', `${second}:refs/heads/pushed`);
				repo.git('fetch', '-q', 'origin');
				const pushed = async (rev: string) => (await commitTarget(git, rev) as { pushed: unknown }).pushed;
				assert.deepEqual(await pushed(first), { self: true, later: 1 });
				assert.deepEqual(await pushed(second), { self: true, later: 0 });
				assert.deepEqual(await pushed(third), { self: false, later: 0 });
			} finally {
				origin.dispose();
			}
		});

		test(3)('a commit of another branch, or one under a merge, can\'t be committed to', async () => {
			repo.git('checkout', '-q', '-b', 'side', first);
			const side = repo.commit('side', { 'side.ts': lines('side') });
			repo.git('checkout', '-q', 'master');
			assert.match(await commitTarget(git, side) as string, /not in the history/);
			repo.git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
			assert.match(await commitTarget(git, second) as string, /merge commits after/);
			assert.equal(typeof await commitTarget(git, 'HEAD'), 'object');
		});

		test(3)('rebase.updateRefs moves the branches that pointed into the rewritten commits', async () => {
			repo.git('branch', 'lower', second);
			repo.git('branch', 'at-first', first);
			assert.deepEqual((await rewriteCommit(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'amend'))?.branches, []);
			assert.equal(repo.git('rev-parse', 'lower'), second);
			repo.git('reset', '-q', '--hard', third);
			repo.git('config', 'rebase.updateRefs', 'true');
			const done = await rewriteCommit(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'), 'fixup');
			assert.deepEqual(done?.branches.sort(), ['at-first', 'lower']);
			assert.equal(repo.git('rev-parse', 'lower'), repo.git('rev-parse', 'HEAD~1'));
			// the fixup belongs to the branch its commit is the tip of
			assert.equal(repo.git('rev-parse', 'at-first'), done?.commit);
		});

		test(1)('to the working tree, the edit is merged with what changed on disk since the commit', async () => {
			repo.write({ 'f.ts': read('f.ts') + 'uncommitted\n' });
			const merged = await mergeIntoWorkingTree(git, first, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six', 'seven'));
			assert.equal(merged.conflicts, 0);
			assert.equal(merged.text, lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven', 'uncommitted'));
			assert.ok(read('f.ts').startsWith('one\n'), 'nothing is written');

			const conflicting = await mergeIntoWorkingTree(git, first, 'f.ts', lines('one', 'two, first', 'three', 'four', 'five', 'six, edited', 'seven'));
			assert.equal(conflicting.conflicts, 1);
			assert.match(conflicting.text, /<<<<<<< working tree\nsix, third\n=======\nsix, edited\n>>>>>>> your edit\n/);
			await assert.rejects(mergeIntoWorkingTree(git, first, 'gone.ts', 'x'), EditError);
		});

		test(1)('a file checked out with CRLF line endings keeps them', async () => {
			repo.write({ 'f.ts': read('f.ts').replace(/\n/g, '\r\n') + 'uncommitted\r\n' });
			const merged = await mergeIntoWorkingTree(git, third, 'f.ts', lines('zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven'));
			assert.equal(merged.conflicts, 0);
			assert.equal(merged.text, ['zero', 'one', 'two, first', 'three', 'four', 'five', 'six, third', 'seven', 'uncommitted', ''].join('\r\n'));
		});
	});
}
