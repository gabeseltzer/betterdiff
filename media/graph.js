// The webview of two views (src/views/graphView.ts), told apart by the body's data-mode.
// graph: the Commits view of the Stack container. It draws the rows src/views/graph.ts lays out,
// in the manner of VS Code's Source Control Graph. A commit opens to the files it changed; a file
// opens its diff. Nothing is ticked there.
// review: the Review view. A header says what is reviewed, from where, and how far; under it the
// same commits without the graph, in the order they are walked, or the branch's files. A commit
// and a file each have a checkbox (viewed).
(function () {
	const vscode = acquireVsCodeApi();
	const REVIEW = document.body.dataset.mode === 'review';
	const NS = 'http://www.w3.org/2000/svg';
	// a lane's width, a row's height, the radius of a lane changing column
	const W = 11, H = 22, R = 5;
	const MID = H / 2;

	const head = document.getElementById('head');
	const list = document.getElementById('list');
	const saved = vscode.getState() ?? {};
	/** the commits that are open, by row id (kept while the view is hidden) */
	const expanded = new Set(saved.expanded ?? []);
	/** the folders that are closed in the list by file, by path */
	const collapsed = new Set(saved.collapsed ?? []);
	/** the commits before the review start are listed */
	let beforeOpen = saved.beforeOpen === true;
	/** row id -> the files it changed, once asked for */
	const files = new Map();
	let rows = [];
	let messages = [];
	let selected;
	/** the row id the selected file is kept under */
	let selectedOwner;
	/** its path: the same file in the other list is shown as selected when its own row isn't drawn */
	let selectedPath;
	/** the selected file's own row is in the list that isn't shown: its path says which rows are it */
	let byPath = false;
	const chosen = (file) => file.id === selected || (byPath && file.path !== undefined && file.path === selectedPath);
	/** the branch the header was last drawn for */
	let of;
	/** a row to scroll to once it's drawn */
	let reveal;
	/** review: where it starts: { detail, set, stacked, fold, up, down } */
	let divider;
	/** review: { viewed, total, changed } of the commits above the start */
	let progress;
	/** review: { branch, pr, from, to } */
	let header;
	/** review: { group: 'commit' | 'file', hideViewed } */
	let options = { group: 'commit', hideViewed: false };
	/** review: the order the commits are listed in */
	let order = 'newestFirst';
	/** the order the commits are walked in: their numbers */
	let walk = 'oldestFirst';
	/** review: the branch's files since the review start: { id, tree, total, viewed } */
	let branch;

	const x = (column) => W * (column + 1);
	const save = () => vscode.setState({ expanded: [...expanded], collapsed: [...collapsed], beforeOpen });
	const count = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

	function el(tag, className, text) {
		const e = document.createElement(tag);
		e.className = className;
		if (text !== undefined) {
			e.textContent = text;
		}
		return e;
	}

	function shape(tag, className, attributes) {
		const s = document.createElementNS(NS, tag);
		s.setAttribute('class', className);
		for (const [name, value] of Object.entries(attributes)) {
			s.setAttribute(name, String(value));
		}
		return s;
	}

	const line = (d, color) => shape('path', `lane c-${color}`, { d });

	/** `state`: true, false, or 'partial' (some of a commit's files are viewed) */
	function checkbox(state, title) {
		const box = el('span', `check${state === true ? ' on' : state === 'partial' ? ' part' : ''}`);
		box.dataset.checked = state === 'partial' ? 'mixed' : String(state);
		box.title = title;
		return box;
	}

	/** Keeps the subjects in one column on rows that have no checkbox. */
	const noCheckbox = () => el('span', 'check none');

	/** The arrow of a row that opens. */
	const twisty = (open) => el('span', `twisty${open ? ' open' : ''}`);

	function canvas(columns) {
		const width = W * (columns + 1);
		return shape('svg', 'graph', { width, height: H, viewBox: `0 0 ${width} ${H}` });
	}

	/** A commit's row of the graph: the lanes passing by, those ending in it, and its circle. */
	function graphOf(row) {
		const { lanes } = row;
		const svg = canvas(lanes.columns);
		const at = x(lanes.circle);
		for (const s of lanes.segments) {
			if (s.kind === 'through') {
				svg.append(line(s.from === s.to
					? `M ${x(s.from)} 0 V ${H}`
					: `M ${x(s.from)} 0 V ${MID - R} A ${R} ${R} 0 0 1 ${x(s.from) - R} ${MID} H ${x(s.to) + R} A ${R} ${R} 0 0 0 ${x(s.to)} ${MID + R} V ${H}`, s.color));
			} else if (s.kind === 'in') {
				svg.append(line(s.from === lanes.circle
					? `M ${at} 0 V ${MID}`
					: `M ${x(s.from)} 0 A ${W} ${W} 0 0 1 ${x(s.from) - W} ${MID} H ${at}`, s.color));
			} else {
				svg.append(line(s.to === lanes.circle
					? `M ${at} ${MID} V ${H}`
					: `M ${at} ${MID} H ${x(s.to) - W} A ${W} ${W} 0 0 1 ${x(s.to)} ${H}`, s.color));
			}
		}
		const color = `c-${lanes.color}`;
		if (row.kind === 'uncommitted') {
			svg.append(shape('circle', `dot hollow ${color}`, { cx: at, cy: MID, r: 4 }));
		} else if (row.head) {
			svg.append(shape('circle', `dot ${color}`, { cx: at, cy: MID, r: 5 }), shape('circle', 'hole', { cx: at, cy: MID, r: 2 }));
		} else if (row.merge) {
			svg.append(shape('circle', `dot ${color}`, { cx: at, cy: MID, r: 5 }), shape('circle', 'hole', { cx: at, cy: MID, r: 3 }));
		} else {
			svg.append(shape('circle', `dot ${color}`, { cx: at, cy: MID, r: 4 }));
		}
		return svg;
	}

	/** Under an open commit: the lanes that go on below it. */
	function lanesBelow(row) {
		const { below } = row.lanes;
		const svg = canvas(Math.max(below.length, row.lanes.circle + 1));
		below.forEach((color, column) => svg.append(line(`M ${x(column)} 0 V ${H}`, color)));
		return svg;
	}

	/** `number`: review only, the commit's place in the walk. */
	function commitRow(row, number) {
		const { review } = row;
		// before the review start a commit is out of the review: no checkbox, and it recedes
		const inReview = review && !review.folded;
		const div = el('div', `row ${row.kind}${review?.reviewed ? ' viewed' : ''}${review?.folded ? ' below' : ''}`);
		div.dataset.id = row.id;
		div.tabIndex = -1;
		div.title = row.tooltip;
		div.setAttribute('role', 'treeitem');
		if (row.kind !== 'boundary') {
			div.setAttribute('aria-expanded', String(expanded.has(row.id)));
		}
		if (row.sha) {
			div.dataset.sha = row.sha;
			div.dataset.vscodeContext = JSON.stringify({
				webviewSection: 'commit', betterdiffSha: true, sha: row.sha,
				betterdiffReviewable: Boolean(review), betterdiffInReview: Boolean(inReview), betterdiffViewed: Boolean(review?.reviewed), betterdiffChanged: Boolean(review?.amended),
			});
		}
		if (REVIEW) {
			const state = review?.reviewed ? true : review?.partial || review?.amended ? 'partial' : false;
			const title = state === true ? 'Viewed' : state === 'partial' ? `${count(review.left, 'file', 'files')} left to view: mark as viewed` : 'Mark as viewed';
			// the number's column is kept on the rows that have none, so the subjects line up
			div.append(twisty(expanded.has(row.id)), inReview ? checkbox(state, title) : noCheckbox(), el('span', 'number', number === undefined ? '' : String(number)));
		} else {
			div.append(graphOf(row));
		}
		div.append(el('span', 'subject', row.subject), el('span', 'desc', row.description ?? ''));
		if (REVIEW && review?.amended) {
			// a button: it opens what changed
			const changed = el('button', 'chip changed', 'changed');
			changed.title = `This commit changed since you viewed it${review.partial ? ` (${count(review.left, 'file', 'files')} to view again)` : ''}: show what changed`;
			div.append(changed);
		}
		if (!REVIEW && row.badges.length) {
			const badges = el('span', 'badges');
			for (const b of row.badges) {
				const badge = b.remote
					? el('span', 'pushed', '\u2601\uFE0E')
					: el('span', `badge c-${b.color}${b.current ? ' current' : ''}${b.label.length <= 8 ? ' short' : ''}`, b.label);
				badge.title = b.title;
				if (b.branch) {
					badge.dataset.vscodeContext = JSON.stringify({
						webviewSection: 'ref', branch: b.branch, prUrl: b.prUrl,
						betterdiffRef: b.current ? 'current' : 'other', betterdiffPr: Boolean(b.prUrl),
					});
				}
				badges.append(badge);
			}
			div.append(badges);
		}
		return div;
	}

	/** `owner`: the row id its files are kept under. `indent`: review only, in pixels; none under a commit. `ticked`: review only. */
	function fileRow(owner, file, indent, lanesOf, ticked = true) {
		const div = el('div', `row file${indent === undefined ? ' of-commit' : ''}`);
		div.dataset.id = file.id;
		div.dataset.owner = owner;
		if (file.path !== undefined) {
			div.dataset.file = file.path;
		}
		div.tabIndex = -1;
		div.title = file.tooltip;
		div.setAttribute('role', 'treeitem');
		if (REVIEW) {
			if (indent !== undefined) {
				div.style.paddingLeft = `${indent}px`;
			}
			div.append(ticked ? checkbox(file.viewed, file.viewed ? 'Viewed' : 'Mark as viewed') : noCheckbox());
		} else {
			// the lanes stay in their column
			div.append(lanesBelow(lanesOf));
		}
		div.append(el('span', 'name', file.name), el('span', 'desc', file.description), el('span', `status s-${file.status}`, file.letter));
		return div;
	}

	function messageRow(message) {
		const div = el('div', `row message${message.command || message.action ? ' link' : ''}`);
		div.tabIndex = -1;
		if (message.command) {
			div.dataset.command = message.command;
		}
		if (message.action) {
			div.dataset.action = message.action;
		}
		div.append(el('span', 'subject', message.label), el('span', 'desc', message.description ?? ''));
		return div;
	}

	/** The commits that are out of the review, as one row that opens to them. */
	function beforeRow(n) {
		const div = el('div', 'row before');
		div.tabIndex = -1;
		div.dataset.action = 'before';
		div.setAttribute('role', 'treeitem');
		div.setAttribute('aria-expanded', String(beforeOpen));
		div.title = `The review starts after ${n === 1 ? 'this commit' : 'these commits'} (${divider?.detail ?? ''}). From, above, moves the start; so does a commit's context menu.`;
		if (divider) {
			div.dataset.vscodeContext = JSON.stringify({ webviewSection: 'reviewStart', betterdiffStartSet: divider.set, betterdiffStacked: divider.stacked, betterdiffSkippable: Boolean(divider.fold), betterdiffStartUp: divider.up, betterdiffStartDown: divider.down });
		}
		div.append(twisty(beforeOpen), el('span', 'subject', 'Before the review start'), el('span', 'desc', count(n, 'commit', 'commits')));
		const include = el('button', 'move include', 'Include');
		include.title = 'Start the review at the merge base with the base branch: these commits come into it';
		div.append(include);
		return div;
	}

	function folderRow(folder, depth) {
		const open = !collapsed.has(folder.path);
		const div = el('div', 'row folder');
		div.tabIndex = -1;
		div.dataset.action = 'folder';
		div.dataset.path = folder.path;
		div.title = folder.path;
		div.style.paddingLeft = `${4 + depth * 12}px`;
		div.dataset.depth = String(depth);
		div.setAttribute('role', 'treeitem');
		div.setAttribute('aria-expanded', String(open));
		div.append(twisty(open), el('span', 'name', folder.name));
		return div;
	}

	/** Review: the commits above the review start in the order they are walked, then those before it. */
	function commitList(nodes) {
		let fileCount = 0;
		const inReview = rows.filter((r) => r.kind === 'uncommitted' || (r.review && !r.review.folded));
		const before = rows.filter((r) => r.review?.folded);
		const walked = (all) => (order === 'newestFirst' ? all : [...all].reverse());
		const oldest = [...inReview].reverse().filter((r) => r.kind === 'commit');
		const numbers = new Map((walk === 'newestFirst' ? [...oldest].reverse() : oldest).map((r, i) => [r.id, i + 1]));
		list.style.setProperty('--digits', String(String(oldest.length).length));
		// the row of the diff in front is never hidden
		const holds = (row) => expanded.has(row.id) && (files.get(row.id) ?? []).some(chosen);
		const withFiles = (row, number) => {
			nodes.push(commitRow(row, number));
			if (expanded.has(row.id)) {
				const ticked = row.kind === 'uncommitted' || !row.review?.folded;
				for (const file of files.get(row.id) ?? []) {
					if (options.hideViewed && ticked && file.viewed && !chosen(file)) {
						continue;
					}
					nodes.push(fileRow(row.id, file, undefined, undefined, ticked));
					fileCount++;
				}
			}
		};
		let hidden = 0;
		for (const row of walked(inReview)) {
			if (options.hideViewed && row.review?.reviewed && !holds(row)) {
				hidden++;
			} else {
				withFiles(row, numbers.get(row.id));
			}
		}
		if (inReview.length === 0 && rows.length > 0) {
			nodes.push(messageRow({ label: 'Nothing above the review start', description: 'From, above, moves it' }));
		}
		if (hidden > 0) {
			nodes.push(messageRow({ label: `${count(hidden, 'viewed commit', 'viewed commits')} hidden`, description: 'Show', action: 'show' }));
		}
		if (before.length > 0) {
			nodes.push(beforeRow(before.length));
			if (beforeOpen) {
				walked(before).forEach((row) => withFiles(row));
			}
		}
		return { shown: inReview.length - hidden, fileCount };
	}

	/** Review: the files the branch changed since the review start. */
	function fileList(nodes) {
		if (!branch) {
			nodes.push(messageRow({ label: 'Loading files\u2026' }));
			return { shown: 0, fileCount: 0 };
		}
		let fileCount = 0;
		const visible = (file) => !(options.hideViewed && file.viewed) || chosen(file);
		const any = (folder) => folder.files.some(visible) || folder.folders.some(any);
		const walk = (folder, depth) => {
			for (const sub of folder.folders) {
				if (any(sub)) {
					nodes.push(folderRow(sub, depth));
					if (!collapsed.has(sub.path)) {
						walk(sub, depth + 1);
					}
				}
			}
			for (const file of folder.files.filter(visible)) {
				const node = fileRow(branch.id, file, 10 + depth * 12);
				node.dataset.depth = String(depth);
				nodes.push(node);
				fileCount++;
			}
		};
		walk(branch.tree, 0);
		const all = files.get(branch.id) ?? [];
		const hidden = options.hideViewed ? all.filter((f) => !visible(f)).length : 0;
		if (all.length === 0) {
			nodes.push(messageRow({ label: 'No changes since the review start' }));
		}
		if (hidden > 0) {
			nodes.push(messageRow({ label: `${count(hidden, 'viewed file', 'viewed files')} hidden`, description: 'Show', action: 'show' }));
		}
		return { shown: 0, fileCount };
	}

	/** Graph: every commit of the stack, newest first, with its lanes. */
	function graphList(nodes) {
		let fileCount = 0;
		for (const row of rows) {
			nodes.push(commitRow(row));
			if (expanded.has(row.id)) {
				for (const file of files.get(row.id) ?? []) {
					nodes.push(fileRow(row.id, file, 0, row));
					fileCount++;
				}
			}
		}
		return { shown: rows.length, fileCount };
	}

	function button(className, text, title, data) {
		const b = el('button', className, text);
		b.type = 'button';
		b.title = title;
		Object.assign(b.dataset, data);
		return b;
	}

	/** A value that opens a list to pick another from: what it is of, the value, and an arrow. */
	function pick(name, value, title, command) {
		const b = button('h-pick', '', title, { command });
		b.append(el('span', 'h-pick-name', name), el('span', 'h-pick-value', value), el('span', 'h-pick-arrow'));
		b.setAttribute('aria-haspopup', 'listbox');
		b.setAttribute('aria-label', `${name}: ${value}`);
		return b;
	}

	/** Review: what is reviewed, from where to where, how far, and how the list is drawn. */
	function renderHead() {
		if (!REVIEW || !header) {
			head.replaceChildren();
			return;
		}
		const title = el('div', 'h-line');
		title.append(el('span', 'h-branch', header.branch));
		if (header.pr) {
			title.append(button('h-link', `#${header.pr.number}`, 'Open the pull request', { command: 'betterdiff.openPullRequest' }));
		}
		const scope = el('div', 'h-line h-wrap');
		if (header.from) {
			scope.append(pick('From', header.from, 'Where the review starts: the commits after this are the ones to review. Click to choose another start: the branch below, the merge base, or after a commit.', 'betterdiff.review.setStart'));
		}
		scope.append(pick('To', header.to, 'Where the review ends: the files on disk (uncommitted changes included), or the last commit. Click to choose.', 'betterdiff.review.setEnd'));

		const filesDone = branch && branch.total > 0 ? branch.viewed / branch.total : undefined;
		const commitsDone = progress && progress.total > 0 ? progress.viewed / progress.total : undefined;
		const bar = el('div', 'progress');
		const done = el('span', 'done');
		const percent = Math.round(100 * (filesDone ?? commitsDone ?? 0));
		done.style.width = `${percent}%`;
		bar.append(done);
		bar.setAttribute('role', 'progressbar');
		bar.setAttribute('aria-label', 'Viewed');
		bar.setAttribute('aria-valuemin', '0');
		bar.setAttribute('aria-valuemax', '100');
		bar.setAttribute('aria-valuenow', String(percent));
		const stats = el('div', 'h-line');
		stats.append(el('span', 'h-stats', [
			branch && branch.total > 0 && `${branch.viewed} of ${count(branch.total, 'file', 'files')}`,
			progress && `${progress.viewed} of ${count(progress.total, 'commit', 'commits')}`,
		].filter(Boolean).join(' · ')));
		if (progress?.changed) {
			const changed = el('span', 'h-changed', `${progress.changed} changed`);
			changed.title = `${count(progress.changed, 'commit', 'commits')} changed since viewed`;
			stats.append(changed);
		}
		// the files are still on their way: not finished yet
		// as Continue has it, when the host said: a file that isn't committed is in no commit, and an empty commit has no file
		const finished = branch !== undefined && (branch.left === undefined ? (filesDone ?? 1) === 1 && (commitsDone ?? 1) === 1 : !branch.left);
		const go = button('h-go', finished ? 'All viewed' : 'Continue', 'Open the first file that is not viewed yet', { command: 'betterdiff.review.continue' });
		go.disabled = finished;

		const tools = el('div', 'h-line h-tools');
		const group = el('span', 'h-seg');
		for (const [value, label] of [['commit', 'Commits'], ['file', 'Files']]) {
			const b = button(options.group === value ? 'on' : '', label, value === 'commit' ? 'The commits, in the order they are walked' : 'The files the branch changed since the review start', { group: value });
			b.setAttribute('aria-pressed', String(options.group === value));
			group.append(b);
		}
		const hide = button(`h-toggle${options.hideViewed ? ' on' : ''}`, 'Hide viewed', 'List only what is left to view', { hide: '1' });
		hide.setAttribute('aria-pressed', String(options.hideViewed));
		tools.append(go, group, hide);
		// the button that has the focus keeps it
		const keyOf = (b) => (b?.tagName === 'BUTTON' ? JSON.stringify(b.dataset) : undefined);
		const focused = head.contains(document.activeElement) ? keyOf(document.activeElement) : undefined;
		head.replaceChildren(title, scope, bar, stats, tools);
		if (focused !== undefined) {
			// Continue with nothing left can't be pressed: the focus stays in the header
			([...head.querySelectorAll('button')].find((b) => keyOf(b) === focused && !b.disabled) ?? head.querySelector('.h-seg .on'))?.focus();
		}
	}

	function setOptions(change) {
		options = { ...options, ...change };
		vscode.postMessage({ type: 'options', options: change });
		render();
	}

	function render() {
		renderHead();
		// The row that has the focus keeps it; when it is gone (ticked, with what is viewed hidden),
		// the next row that is left does, then the one before: never a row that only says something.
		const active = document.activeElement;
		const before = list.contains(active) ? active.closest('.row') : undefined;
		const old = before ? [...list.children] : [];
		const at = old.indexOf(before);
		const focused = before && [...old.slice(at), ...old.slice(0, at).reverse()].filter((n) => n === before || n.getAttribute('role') === 'treeitem').map(keyOfRow);
		const inner = before && active !== before && active.tagName === 'BUTTON' ? active.className : undefined;
		const nodes = messages.map(messageRow);
		byPath = REVIEW && selected !== undefined && (options.group === 'file'
			? !(files.get(branch?.id) ?? []).some((f) => f.id === selected)
			: !rows.some((r) => r.id === selectedOwner));
		const { shown, fileCount } = !REVIEW ? graphList(nodes) : options.group === 'file' && header ? fileList(nodes) : commitList(nodes);
		for (const node of nodes) {
			const on = node.dataset.id !== undefined && (node.dataset.id === selected || (byPath && node.dataset.file !== undefined && node.dataset.file === selectedPath));
			node.classList.toggle('selected', on);
			if (node.getAttribute('role') === 'treeitem') {
				node.setAttribute('aria-selected', String(on));
				const box = node.querySelector(':scope > .check:not(.none)');
				if (box) {
					node.setAttribute('aria-checked', box.dataset.checked);
				}
			} else {
				node.setAttribute('role', 'none');
			}
		}
		list.replaceChildren(...nodes);
		if (focused) {
			const byKey = new Map(nodes.map((n) => [keyOfRow(n), n]));
			const row = focused.map((k) => byKey.get(k)).find(Boolean);
			const button = inner !== undefined && row && keyOfRow(row) === focused[0] ? [...row.querySelectorAll('button')].find((b) => b.className === inner) : undefined;
			// where the list was scrolled to is left alone
			(button ?? row ?? list).focus({ preventScroll: true });
		}
		const target = reveal && (rowOf(reveal) ?? nodes.find((n) => n.classList.contains('selected')));
		if (target) {
			target.scrollIntoView({ block: 'nearest' });
			reveal = undefined;
		}
		vscode.postMessage({ type: 'rendered', rows: shown, files: fileCount, selected: nodes.some((n) => n.classList.contains('selected')) ? selected : undefined });
	}

	const rowOf = (id) => [...list.children].find((n) => n.dataset.id === id);
	/** What a row is, from one drawing to the next. */
	const keyOfRow = (n) => n.dataset.id ?? `${n.dataset.action ?? n.dataset.command ?? ''}:${n.dataset.path ?? ''}`;

	function askFiles(id) {
		vscode.postMessage({ type: 'files', id });
	}

	function toggle(id, open = !expanded.has(id)) {
		if (open) {
			expanded.add(id);
			if (!files.has(id)) {
				askFiles(id);
			}
		} else {
			expanded.delete(id);
		}
		save();
		render();
	}

	/** A row that opens something of the list's own. True when it was one. */
	function listAction(node, open) {
		switch (node.dataset.action) {
			case 'show':
				setOptions({ hideViewed: false });
				return true;
			case 'before':
				beforeOpen = open ?? !beforeOpen;
				break;
			case 'folder':
				if (open ?? collapsed.has(node.dataset.path)) {
					collapsed.delete(node.dataset.path);
				} else {
					collapsed.add(node.dataset.path);
				}
				break;
			default:
				return false;
		}
		save();
		render();
		[...list.children].find((n) => n.dataset.action === node.dataset.action && n.dataset.path === node.dataset.path)?.focus();
		return true;
	}

	function activate(node) {
		if (node.dataset.command) {
			vscode.postMessage({ type: 'command', command: node.dataset.command });
			return;
		}
		if (listAction(node)) {
			return;
		}
		const { id } = node.dataset;
		if (id === undefined) {
			return;
		}
		selected = id;
		selectedOwner = node.dataset.owner;
		selectedPath = node.dataset.file;
		if (node.classList.contains('file')) {
			render();
			vscode.postMessage({ type: 'open', id });
		} else if (node.classList.contains('boundary')) {
			render();
		} else {
			toggle(id);
		}
		rowOf(id)?.focus();
	}

	/** A click on something inside a row that isn't the row's own action. True when it was one. */
	function act(target, node) {
		if (target.closest('.include')) {
			vscode.postMessage({ type: 'command', command: 'betterdiff.review.resetStart' });
			return true;
		}
		const box = target.closest('.check');
		if (box && !box.classList.contains('none')) {
			if (node.classList.contains('file')) {
				const file = (files.get(node.dataset.owner) ?? []).find((f) => f.id === node.dataset.id);
				if (file) {
					// shown at once; the answer comes with the next model
					file.viewed = !file.viewed;
					if (branch && node.dataset.owner === branch.id) {
						branch.viewed += file.viewed ? 1 : -1;
					}
					render();
					vscode.postMessage({ type: 'viewed', id: file.id, viewed: file.viewed });
				}
			} else if (node.dataset.sha) {
				vscode.postMessage({ type: 'review', sha: node.dataset.sha });
			}
			return true;
		}
		if (target.closest('.changed') && node.dataset.sha) {
			vscode.postMessage({ type: 'changed', sha: node.dataset.sha });
			return true;
		}
		return false;
	}

	head.addEventListener('click', (e) => {
		const b = e.target.closest?.('button');
		if (!b || b.disabled) {
			return;
		}
		if (b.dataset.command) {
			vscode.postMessage({ type: 'command', command: b.dataset.command });
		} else if (b.dataset.group) {
			setOptions({ group: b.dataset.group });
		} else if (b.dataset.hide) {
			setOptions({ hideViewed: !options.hideViewed });
		}
	});

	list.addEventListener('scroll', () => head.classList.toggle('scrolled', list.scrollTop > 0), { passive: true });

	list.addEventListener('click', (e) => {
		const node = e.target.closest?.('.row');
		if (node && !act(e.target, node)) {
			activate(node);
		}
	});

	list.addEventListener('keydown', (e) => {
		if (e.target.closest?.('button')) {
			return; // a button in a row: the key is its own
		}
		const all = [...list.querySelectorAll('.row')];
		const node = document.activeElement?.closest?.('.row');
		const at = all.indexOf(node);
		const go = (to) => {
			if (to) {
				to.focus();
				to.scrollIntoView({ block: 'nearest' });
			}
		};
		const opens = node?.hasAttribute('aria-expanded');
		const isOpen = node?.getAttribute('aria-expanded') === 'true';
		switch (e.key) {
			case 'ArrowDown':
				go(all[at + 1]);
				break;
			case 'ArrowUp':
				go(at === -1 ? all[all.length - 1] : all[at - 1]);
				break;
			case 'Enter':
				if (node) {
					activate(node);
				}
				break;
			case ' ': {
				// the tick, on a row that has one
				const box = node?.querySelector(':scope > .check:not(.none)');
				if (box) {
					act(box, node);
				} else if (node) {
					activate(node);
				}
				break;
			}
			case 'ArrowRight':
				if (opens && isOpen) {
					// to what is in it, when anything is
					const next = all[at + 1];
					if (next && (node.dataset.action || next.dataset.owner === node.dataset.id)) {
						go(next);
					}
				} else if (opens && !listAction(node, true)) {
					toggle(node.dataset.id, true);
					rowOf(node.dataset.id)?.focus();
				}
				break;
			case 'ArrowLeft':
				if (opens && isOpen) {
					if (!listAction(node, false)) {
						toggle(node.dataset.id, false);
						rowOf(node.dataset.id)?.focus();
					}
				} else if (node?.dataset.depth !== undefined) {
					// in the tree of files: the folder it is in
					go(all.slice(0, at).reverse().find((n) => n.classList.contains('folder') && Number(n.dataset.depth) < Number(node.dataset.depth)));
				} else if (node?.classList.contains('file')) {
					go(rowOf(node.dataset.owner));
				} else if (node?.classList.contains('below')) {
					go(all.find((n) => n.classList.contains('before')));
				}
				break;
			default:
				return;
		}
		e.preventDefault();
	});

	/** Opens the folders a file is in. True when it is in this one. */
	function openTo(folder, id, path) {
		const within = folder.files.some((f) => f.id === id || (path !== undefined && f.path === path)) || folder.folders.filter((sub) => openTo(sub, id, path)).length > 0;
		if (within) {
			collapsed.delete(folder.path);
		}
		return within;
	}

	const flatten = (folder) => [...folder.folders.flatMap(flatten), ...folder.files];

	window.addEventListener('message', ({ data }) => {
		switch (data.type) {
			case 'model': {
				rows = data.rows;
				messages = data.messages;
				divider = data.divider;
				progress = data.progress;
				header = data.header;
				options = data.options ?? options;
				order = data.order ?? order;
				walk = data.walk ?? walk;
				if (!header || header.branch !== of) {
					// another branch, or none: its files are not this one's
					if (branch) {
						files.delete(branch.id);
					}
					branch = undefined;
				}
				of = header?.branch;
				const ids = new Set(rows.map((r) => r.id));
				for (const id of [...expanded]) {
					if (!ids.has(id)) {
						expanded.delete(id);
					}
				}
				for (const id of [...files.keys()]) {
					if (!ids.has(id) && id !== branch?.id) {
						files.delete(id);
					}
				}
				// a commit's files never change, but which of them are viewed does
				for (const id of expanded) {
					askFiles(id);
				}
				save();
				render();
				break;
			}
			case 'files':
				if (data.id !== branch?.id) {
					files.set(data.id, data.files);
					render();
				}
				break;
			case 'branch':
				if (!header) {
					break; // nothing is reviewed
				}
				branch = data;
				files.set(data.id, flatten(data.tree));
				// a file that was selected while these were on their way
				if (selected !== undefined && openTo(branch.tree, selected, selectedPath)) {
					save();
				}
				render();
				break;
			case 'select': {
				selected = data.id;
				selectedOwner = data.owner;
				selectedPath = data.path;
				reveal = data.id;
				// a file of a commit: its commit opens, and so does the group it is in
				const owner = rows.find((r) => r.id === data.owner);
				if (owner) {
					expanded.add(data.owner);
					if (owner.review?.folded) {
						beforeOpen = true;
					}
					if (!files.has(data.owner)) {
						askFiles(data.owner);
					}
				}
				// a file of the branch: the folders it is in open
				if (branch) {
					openTo(branch.tree, data.id, data.path);
				}
				save();
				render();
				break;
			}
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
