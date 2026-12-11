// Running git. No vscode import, so the unit tests use it against throwaway repositories.
import { execFile } from 'node:child_process';

export interface RunOptions {
	/** set for this command, on top of the environment */
	env?: Record<string, string>;
	/** written to the command's stdin */
	input?: string;
}

export interface Git {
	/** The repository root the commands run in. */
	readonly cwd: string;
	/**
	 * A repeated command is answered from memory (see `memoized`): asking for more than is needed
	 * once is cheaper than asking for each thing as it is needed.
	 */
	readonly remembers?: boolean;
	/**
	 * stdout of `git <args>`; rejects when git exits with an error. Exit codes in `okExit` are not
	 * errors (`merge-tree` exits with 1 to say there were conflicts).
	 */
	run(args: readonly string[], okExit?: readonly number[], options?: RunOptions): Promise<string>;
}

/** Runs `gitPath` in `cwd`. */
export function gitRunner(cwd: string, gitPath = 'git'): Git {
	// Without optional locks, a diff against the working tree doesn't rewrite .git/index,
	// which our own watcher would take for a change.
	const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
	return {
		cwd,
		run: (args, okExit, options) => new Promise((resolve, reject) => {
			const child = execFile(gitPath, args, { cwd, env: options?.env ? { ...env, ...options.env } : env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
				if (error && !(typeof error.code === 'number' && okExit?.includes(error.code))) {
					reject(new Error(`git ${args.join(' ')}: ${stderr.trim() || error.message}`));
				} else {
					resolve(stdout);
				}
			});
			if (options?.input !== undefined) {
				// a command that fails before it reads closes the pipe: the failure is reported above
				child.stdin?.on('error', () => { });
				child.stdin?.end(options.input);
			}
		}),
	};
}

/** A Git that answers a repeated command from memory: one per refresh of the views. */
export function memoized(git: Git): Git {
	const cache = new Map<string, Promise<string>>();
	return {
		cwd: git.cwd,
		remembers: true,
		run: (args, okExit, options) => {
			if (options) {
				// a command that is given something writes something: never from memory
				return git.run(args, okExit, options);
			}
			const key = args.join('\0');
			let hit = cache.get(key);
			if (!hit) {
				hit = git.run(args, okExit);
				cache.set(key, hit);
			}
			return hit;
		},
	};
}

/** stdout, or undefined when git exits with an error (a ref that doesn't exist, say). */
export async function tryRun(git: Git, args: readonly string[]): Promise<string | undefined> {
	try {
		return await git.run(args);
	} catch {
		return undefined;
	}
}
