import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { gitRunner } from '../../git/exec';
import { sameOnDisk } from '../../git/model';
import { fnv1a, mirrorPath } from '../../language/mirror';
import { GrowingLegend, type Legend } from '../../language/tokens';
import { TestRepo, lines } from '../repo';

// tokens as [line, character, length, type, modifiers], in place of the numbers they travel as
type Token = [number, number, number, string, string[]];

function encode(tokens: Token[], legend: Legend): Uint32Array {
	const data: number[] = [];
	let [line, character] = [0, 0];
	for (const [l, c, length, type, modifiers] of tokens) {
		const bits = modifiers.reduce((all, m) => all | (1 << legend.tokenModifiers.indexOf(m)), 0);
		data.push(l - line, l === line ? c - character : c, length, legend.tokenTypes.indexOf(type), bits >>> 0);
		[line, character] = [l, c];
	}
	return Uint32Array.from(data);
}

function decode(data: Uint32Array, legend: Legend): Token[] {
	const tokens: Token[] = [];
	let [line, character] = [0, 0];
	for (let i = 0; i < data.length; i += 5) {
		character = data[i] === 0 ? character + data[i + 1] : data[i + 1];
		line += data[i];
		tokens.push([line, character, data[i + 2], legend.tokenTypes[data[i + 3]], legend.tokenModifiers.filter((_, bit) => data[i + 4] & (1 << bit))]);
	}
	return tokens;
}

suite('language: semantic tokens of one legend, numbered by another', () => {
	// a provider's own order, which is not the standard one
	const theirs: Legend = { tokenTypes: ['function', 'variable', 'comment'], tokenModifiers: ['readonly', 'declaration'] };
	const tokens: Token[] = [
		[0, 0, 7, 'comment', []],
		[2, 4, 5, 'function', ['declaration']],
		[2, 10, 1, 'variable', ['declaration', 'readonly']],
		[5, 1, 3, 'variable', ['readonly']],
	];

	test('the standard names are there from the start, and keep their meaning', () => {
		const ours = new GrowingLegend();
		assert.equal(ours.include(theirs), false, 'nothing new in it');
		const out = ours.translate(encode(tokens, theirs), theirs);
		assert.deepEqual(decode(out, ours), tokens);
		assert.notDeepEqual([...out], [...encode(tokens, theirs)], 'the numbers are other ones');
	});

	test('a provider\'s own types and modifiers are added once, after the ones there were', () => {
		const ours = new GrowingLegend();
		const before = { tokenTypes: [...ours.tokenTypes], tokenModifiers: [...ours.tokenModifiers] };
		const custom: Legend = { tokenTypes: ['variable', 'lifetime', 'selfParameter'], tokenModifiers: ['mutable', 'static'] };
		assert.equal(ours.include(custom), true);
		assert.equal(ours.include(custom), false, 'known the second time');
		assert.deepEqual(ours.tokenTypes, [...before.tokenTypes, 'lifetime', 'selfParameter']);
		assert.deepEqual(ours.tokenModifiers, [...before.tokenModifiers, 'mutable']);
		// what was numbered by the legend as it was still reads the same
		assert.deepEqual(decode(encode(tokens, before), ours), tokens);

		const own: Token[] = [[1, 0, 2, 'lifetime', ['mutable']], [1, 3, 4, 'selfParameter', ['static', 'mutable']], [3, 0, 1, 'variable', []]];
		assert.deepEqual(decode(ours.translate(encode(own, custom), custom), ours), [[1, 0, 2, 'lifetime', ['mutable']], [1, 3, 4, 'selfParameter', ['static', 'mutable']], [3, 0, 1, 'variable', []]]);
	});

	test('a token of a type the legend doesn\'t have is dropped, and the ones after it stay where they are', () => {
		const ours = new GrowingLegend();
		const unknown: Legend = { tokenTypes: ['variable', 'not included'], tokenModifiers: ['not included either', 'readonly'] };
		const mixed: Token[] = [
			[0, 2, 1, 'not included', []],
			[0, 5, 3, 'variable', ['readonly', 'not included either']],
			[0, 9, 2, 'not included', []],
			[0, 12, 1, 'variable', []],
			[4, 3, 2, 'not included', ['readonly']],
			[4, 8, 2, 'variable', []],
			[6, 0, 1, 'not included', []],
		];
		assert.deepEqual(decode(ours.translate(encode(mixed, unknown), unknown), ours), [
			[0, 5, 3, 'variable', ['readonly']],
			[0, 12, 1, 'variable', []],
			[4, 8, 2, 'variable', []],
		]);
		// an index past the end of its own legend, as a provider with a bug sends
		assert.deepEqual(decode(ours.translate(Uint32Array.from([0, 1, 2, 7, 0, 1, 0, 3, 0, 0]), unknown), ours), [[1, 0, 3, 'variable', []]]);
	});

	test('no tokens, and numbers that are not whole tokens', () => {
		const ours = new GrowingLegend();
		assert.equal(ours.translate(new Uint32Array(), theirs).length, 0);
		assert.deepEqual(decode(ours.translate(Uint32Array.from([0, 0, 7, 2, 0, 1, 1]), theirs), ours), [[0, 0, 7, 'comment', []]]);
	});

	test('modifiers are the bits of one number: the thirty-third is left out, the thirty-second is kept', () => {
		const ours = new GrowingLegend();
		const many: Legend = { tokenTypes: ['variable'], tokenModifiers: Array.from({ length: 40 }, (_, i) => `m${i}`) };
		assert.equal(ours.include(many), true);
		assert.equal(ours.tokenModifiers.length, 32);
		const last = ours.tokenModifiers[31];
		const kept = many.tokenModifiers.indexOf(last);
		// its three highest modifiers that fit (the last one in the top bit), and the first that doesn't
		const data = Uint32Array.from([0, 0, 1, 0, ((1 << kept) | (1 << (kept - 1)) | (1 << (kept + 1))) >>> 0]);
		assert.deepEqual(decode(ours.translate(data, many), ours), [[0, 0, 1, 'variable', [`m${kept - 1}`, last]]]);
		assert.equal(ours.include(many), false, 'what doesn\'t fit is not news each time');
	});
});

suite('language: where the copy of a commit\'s file goes', () => {
	const storage = path.resolve('storage', 'mirror');
	const root = path.resolve('work', 'project');
	const rev = '0123456789abcdef0123456789abcdef01234567';

	test('under the storage folder, with the file\'s own name and folders', () => {
		const copy = mirrorPath(storage, root, rev, 'src/deep/nested/module.py')!;
		assert.ok(copy.startsWith(storage + path.sep));
		assert.ok(copy.endsWith(path.join('src', 'deep', 'nested', 'module.py')));
		assert.equal(mirrorPath(storage, root, rev, 'src\\deep\\nested\\module.py'), copy, 'either separator');
		// one folder of the storage per repository and revision
		assert.equal(path.relative(storage, copy).split(path.sep).length, 5);
		assert.equal(path.dirname(mirrorPath(storage, root, rev, 'Makefile')!), path.dirname(path.dirname(mirrorPath(storage, root, rev, 'src/main.c')!)));
	});

	test('a file at two commits, or in two repositories, is two copies', () => {
		const copy = mirrorPath(storage, root, rev, 'src/a.ts');
		assert.notEqual(mirrorPath(storage, root, rev.replace('0', 'f'), 'src/a.ts'), copy);
		assert.notEqual(mirrorPath(storage, path.resolve('work', 'another'), rev, 'src/a.ts'), copy);
		assert.equal(mirrorPath(storage, root, rev, 'src/a.ts'), copy, 'and the same file is the same copy');
		// a root spelled another way is the same repository where the file system says so
		assert.equal(mirrorPath(storage, root.toUpperCase(), rev, 'src/a.ts'), copy);
		assert.equal(mirrorPath(storage, root + path.sep, rev, 'src/a.ts'), copy);
	});

	test('nothing is written outside the folder', () => {
		for (const file of ['../outside.ts', 'src/../../outside.ts', '/etc/passwd', 'C:/Windows/system.ini', 'src//a.ts', './a.ts', 'src/', '']) {
			assert.equal(mirrorPath(storage, root, rev, file), undefined, file);
		}
		assert.equal(mirrorPath(storage, root, '', 'src/a.ts'), undefined, 'no revision: the missing side of an added file');
		// a revision is a commit's id, but one that isn't still names a folder of the storage
		const named = mirrorPath(storage, root, '../../refs/heads/topic', 'src/a.ts')!;
		assert.ok(named.startsWith(storage + path.sep));
		assert.equal(path.relative(storage, named).split(path.sep).length, 3);
	});

	test('the short name of a text is eight hex digits, the same each time', () => {
		assert.equal(fnv1a(''), '811c9dc5');
		assert.equal(fnv1a('a'), 'e40c292c');
		assert.match(fnv1a(root), /^[0-9a-f]{8}$/);
		assert.notEqual(fnv1a('src/a.ts'), fnv1a('src/b.ts'));
	});
});

suite('git: is the file on disk the one a commit has', function () {
	this.timeout(60000);
	let repo: TestRepo;
	let first: string;
	let second: string;
	const g = () => gitRunner(repo.dir);

	setup(() => {
		repo = new TestRepo();
		first = repo.commit('first', { 'src/app.py': lines('def main():', '    return 1'), 'docs/guide.md': lines('# Guide') });
		second = repo.commit('second', { 'src/app.py': lines('def main():', '    return 2') });
	});
	teardown(() => repo.dispose());

	test('the same at the commit it was checked out from, and at any commit that left it alone', async () => {
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), true);
		assert.equal(await sameOnDisk(g(), 'HEAD', 'src\\app.py'), true, 'either separator');
		assert.equal(await sameOnDisk(g(), first, 'src/app.py'), false, 'the commit before had another text');
		// untouched since the first commit
		assert.equal(await sameOnDisk(g(), first, 'docs/guide.md'), true);
		assert.equal(await sameOnDisk(g(), second, 'docs/guide.md'), true);
	});

	test('an edit on disk, saved or put back, staged or not', async () => {
		repo.write({ 'src/app.py': lines('def main():', '    return 3') });
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), false);
		repo.git('add', '-A');
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), false, 'the disk is asked, not the index');
		// back to what the first commit had: the same as that one now, whatever is checked out
		repo.write({ 'src/app.py': lines('def main():', '    return 1') });
		assert.equal(await sameOnDisk(g(), first, 'src/app.py'), true);
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), false);
	});

	test('what is not a file on both sides is not the same', async () => {
		assert.equal(await sameOnDisk(g(), second, 'src'), false, 'a folder');
		assert.equal(await sameOnDisk(g(), second, 'src/missing.py'), false, 'nowhere');
		repo.write({ 'src/new.py': lines('x = 1') });
		assert.equal(await sameOnDisk(g(), second, 'src/new.py'), false, 'only on disk');
		repo.write({ 'docs/guide.md': null });
		assert.equal(await sameOnDisk(g(), second, 'docs/guide.md'), false, 'only at the commit');
		assert.equal(await sameOnDisk(g(), 'no-such-revision', 'src/app.py'), false);
		// an empty file is a file
		const third = repo.commit('third', { 'src/empty.py': '' });
		assert.equal(await sameOnDisk(g(), third, 'src/empty.py'), true);
	});

	test('a file moved by a later commit is the same under its new name only', async () => {
		repo.git('mv', 'docs/guide.md', 'docs/manual.md');
		const moved = repo.commit('moved');
		assert.equal(await sameOnDisk(g(), moved, 'docs/manual.md'), true);
		assert.equal(await sameOnDisk(g(), second, 'docs/guide.md'), false, 'not on disk any more');
		assert.equal(await sameOnDisk(g(), second, 'docs/manual.md'), false, 'not at that commit yet');
	});

	test('line endings a checkout converts don\'t make it another file', async () => {
		const crlf = 'def main():\r\n    return 2\r\n';
		repo.git('config', 'core.autocrlf', 'true');
		repo.write({ 'src/app.py': crlf });
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), true, 'as git would store it');
		repo.git('config', 'core.autocrlf', 'false');
		assert.equal(await sameOnDisk(g(), second, 'src/app.py'), false, 'stored as it is, it is another file');
	});

	test('a name with spaces, and one that looks like a pattern', async () => {
		const odd = repo.commit('odd names', { 'my notes/to do [draft].txt': lines('one'), 'my notes/to do d.txt': lines('other') });
		assert.equal(await sameOnDisk(g(), odd, 'my notes/to do [draft].txt'), true);
		repo.write({ 'my notes/to do d.txt': lines('changed') });
		assert.equal(await sameOnDisk(g(), odd, 'my notes/to do [draft].txt'), true, 'the other file changed, not this one');
		assert.equal(await sameOnDisk(g(), odd, 'my notes/to do d.txt'), false);
	});
});
