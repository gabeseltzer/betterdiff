// What the review tests share: a small branch to review, copied for each test.
import { type Git, gitRunner, memoized } from '../../git/exec';
import { ReviewController } from '../../review/controller';
import { type Memento, ReviewStore } from '../../review/store';
import { type ComparisonNode, type Settings, childrenOf } from '../../views/nodes';
import { type RootContext, branchRoots, currentReview } from '../../views/roots';
import { TestRepo, lines } from '../repo';

export const LIST: Settings = { layout: 'list', commitsOrder: 'oldestFirst', includeWorkingTree: false };

export function memento(): Memento {
	const values = new Map<string, unknown>();
	return {
		get: <T>(key: string) => values.get(key) as T | undefined,
		update: async (key, value) => {
			values.set(key, value);
		},
	};
}

/** master: base; feature: "a" (a.ts), "b" (b.ts), "c" (a.ts again, c.ts). */
function makeFeatureRepo() {
	const repo = new TestRepo();
	repo.commit('base', { 'a.ts': lines('one', 'two', 'three'), 'README.md': lines('# test') });
	repo.git('checkout', '-q', '-b', 'feature');
	const a = repo.commit('a', { 'a.ts': lines('one', 'two', 'three', 'four') });
	const b = repo.commit('b', { 'b.ts': lines('b') });
	const c = repo.commit('c', { 'a.ts': lines('zero', 'one', 'two', 'three', 'four'), 'c.ts': lines('c') });
	return { repo, a, b, c };
}

// made once, and copied for each test
let template: ReturnType<typeof makeFeatureRepo> | undefined;
export function featureRepo() {
	template ??= makeFeatureRepo();
	return { ...template, repo: new TestRepo('betterdiff-', template.repo) };
}

/** For a suite: `setup()` gives a test its own repository, gone when the test is over. */
export function harness() {
	const repos: TestRepo[] = [];
	teardown(() => {
		for (const r of repos.splice(0)) {
			r.dispose();
		}
	});
	suiteTeardown(() => {
		// the next suite, when they run one after the other, makes its own
		template?.repo.dispose();
		template = undefined;
	});
	const setup = () => {
		const made = featureRepo();
		repos.push(made.repo);
		const store = new ReviewStore(memento());
		// As the extension has it: what git said is kept until the repository changes, which here
		// is whenever the test writes to it.
		let git: Git | undefined;
		for (const change of ['write', 'commit', 'git'] as const) {
			const run = made.repo[change].bind(made.repo) as (...args: unknown[]) => unknown;
			(made.repo as unknown as Record<string, unknown>)[change] = (...args: unknown[]) => {
				git = undefined;
				try {
					return run(...args);
				} finally {
					git = undefined;
				}
			};
		}
		const context = (): RootContext => ({
			git: git ??= memoized(gitRunner(made.repo.dir)), root: made.repo.dir, settings: LIST, baseBranch: '', pullRequests: async () => undefined,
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
	return { setup, state, branchFiles };
}
