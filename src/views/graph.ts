// The Commits view's graph as its webview (media/graph.js) draws it. No vscode import.
import { type LaneColor, type LaneRow, layoutLanes } from '../lanes';
import { ago } from './nodes';
import type { CommitGraph, GraphRow } from './roots';

export interface BadgeModel {
	label: string;
	color: LaneColor;
	/** the branch Checkout Branch checks out */
	branch?: string;
	current: boolean;
	prNumber?: number;
	prUrl?: string;
	/** the branch on the remote */
	remote?: boolean;
}

/** The review base as the webview draws it: a line above the row `beforeId`. */
export interface DividerModel {
	beforeId?: string;
	label: string;
	set: boolean;
	/** the base can be put back at the branch below in the stack */
	stacked: boolean;
	fold?: { sha: string; count: number };
}

export function dividerModel(graph: CommitGraph): DividerModel | undefined {
	const { divider } = graph;
	return divider && { beforeId: graph.rows.find((r) => r.sha === divider.before)?.node.id, label: divider.label, set: divider.set, stacked: divider.below !== undefined, fold: divider.fold };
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
	/** a commit that can be marked reviewed, and how it stands */
	review?: GraphRow['review'];
}

/** One row per commit, newest first, with its lanes laid out. */
export function graphRows(graph: CommitGraph): RowModel[] {
	const lanes = layoutLanes(graph.rows.map((r) => ({ id: r.sha, parents: r.parents })), (id) => graph.colors.get(id));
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
			description: row.note ?? `${commit.author} · ${ago(commit.date)}`,
			tooltip: `${commit.sha}\n${commit.author}, ${new Date(commit.date).toLocaleString()}\n\n${commit.subject}`,
			head: row.head,
			merge: commit.parents.length > 1,
			badges: row.badges.map((b) => ({ label: b.label, color: b.color, branch: b.branch, current: b.current, prNumber: b.pr?.number, prUrl: b.pr?.url, remote: b.remote })),
			lanes: lanes[i],
			review: row.review,
		};
	});
}
