// The Commits view's graph as its webview (media/graph.js) draws it. No vscode import.
import { type LaneColor, type LaneRow, layoutLanes } from '../lanes';
import { ago } from './nodes';
import type { CommitGraph, GraphRow } from './roots';

export interface BadgeModel {
	/** short: without what the stack's branches all start with, or the remote's name */
	label: string;
	/** in full, with its pull request */
	title: string;
	color: LaneColor;
	/** the branch Checkout Branch checks out */
	branch?: string;
	current: boolean;
	prUrl?: string;
	/** the branch on the remote: drawn as a mark, not a name */
	remote?: boolean;
}

/** The review start as the webview draws it: a line above the row `beforeId`. */
export interface DividerModel {
	beforeId?: string;
	label: string;
	detail: string;
	set: boolean;
	/** the start can be put back at the branch below in the stack */
	stacked: boolean;
	fold?: { sha: string; count: number };
	up: boolean;
	down: boolean;
}

export function dividerModel(graph: CommitGraph): DividerModel | undefined {
	const { divider } = graph;
	return divider && {
		beforeId: graph.rows.find((r) => r.sha === divider.before)?.node.id, label: divider.label, detail: divider.detail, set: divider.set,
		stacked: divider.below !== undefined, fold: divider.fold, up: divider.up, down: divider.down,
	};
}

/** What every one of `names` starts with, up to a slash: `feature/` of `feature/a` and `feature/b`. */
export function sharedPrefix(names: readonly string[]): string {
	if (names.length < 2) {
		return '';
	}
	let prefix = names[0];
	for (const name of names) {
		while (!name.startsWith(prefix)) {
			prefix = prefix.slice(0, -1);
		}
	}
	return prefix.slice(0, prefix.lastIndexOf('/') + 1);
}

export interface RowModel {
	/** the node's id: what the webview asks for files with */
	id: string;
	kind: 'commit' | 'uncommitted' | 'boundary';
	sha?: string;
	subject: string;
	description?: string;
	tooltip: string;
	/** the checked-out commit */
	head: boolean;
	merge: boolean;
	badges: BadgeModel[];
	lanes: LaneRow;
	/** a commit that can be marked viewed, and how it stands */
	review?: GraphRow['review'];
}

/** One row per commit, newest first, with its lanes laid out. */
export function graphRows(graph: CommitGraph): RowModel[] {
	const lanes = layoutLanes(graph.rows.map((r) => ({ id: r.sha, parents: r.parents })), (id) => graph.colors.get(id));
	// the stack's branches are told apart by what comes after what they share
	const prefix = sharedPrefix([...new Set(graph.rows.flatMap((r) => r.badges.flatMap((b) => b.branch ?? [])))]);
	const badge = (b: GraphRow['badges'][number]): BadgeModel => ({
		label: b.branch ? b.label.slice(prefix.length) : b.remote ? b.label : b.label.slice(b.label.indexOf('/') + 1),
		title: [b.label, b.pr && `#${b.pr.number} ${b.pr.title}`, b.current && '(checked out)', b.remote && 'on the remote: the commits above it are not pushed'].filter(Boolean).join(' '),
		color: b.color, branch: b.branch, current: b.current, prUrl: b.pr?.url, remote: b.remote,
	});
	return graph.rows.map((row, i): RowModel => {
		const { node } = row;
		if (node.kind === 'comparison') {
			return { id: node.id, kind: 'uncommitted', subject: node.label, tooltip: 'What is on disk and not committed', head: false, merge: false, badges: [], lanes: lanes[i] };
		}
		const { commit } = node;
		return {
			id: node.id,
			kind: row.boundary ? 'boundary' : 'commit',
			sha: commit.sha,
			subject: commit.subject,
			// who and when are in the tooltip: the row is the subject's
			description: row.note,
			tooltip: `${commit.subject}\n\n${commit.author}, ${ago(commit.date)} (${new Date(commit.date).toLocaleString()})\n${commit.sha}`,
			head: row.head,
			merge: commit.parents.length > 1,
			badges: row.badges.map(badge),
			lanes: lanes[i],
			review: row.review,
		};
	});
}
