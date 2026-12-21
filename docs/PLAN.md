# Better Diff — Plan

Last updated: 2026-12-18.

## Goals

1. Current branch against its merge base with master.
2. Current branch against the same branch on the remote.
3. Diffs between stacked branches (stacked pull requests).
4. Walking a branch commit by commit.
5. Moved code shown in VS Code's diff editor, as `git show -M --color-moved=dimmed-zebra
   --color-moved-ws=allow-indentation-change` shows it in a terminal.

Always one file at a time, side by side, picked from a list. No multi-file diff editor.

## Design

```
src/git/exec.ts        run git; a per-refresh memo so the views share answers
src/git/model.ts       branches, merge bases, changed files, commits, stack parents from history
src/git/hunks.ts       `git diff --unified=0` parsed into deleted / added runs
src/git/github.ts      open pull requests from `gh pr list`
src/git/worktrees.ts   a repository's worktrees from `git worktree list`
src/git/rewrite.ts     an edit of a commit's file: amend / fixup with the later commits replayed
                       (plumbing only, all or nothing), or merged into the file on disk
src/edit.ts            what a save of the right side of a diff of commits does, and asks
src/stack.ts           orders a stack from parent links (pull requests win over history)
src/fileTree.ts        changed files as a compacted folder tree
src/moves/detect.ts    move detection (from context-menu-editor, plus per-line matches)
src/moves/annotate.ts  moves → what each side of each file shows
src/moves/service.ts   moves per comparison, cached
src/review/store.ts    what is reviewed, per repository and branch, in a Memento
src/review/state.ts    patch ids; a branch's commits as reviewed / folded / amended; blame
src/review/controller.ts  what the review commands do to the store
src/scm.ts             follows the repository selected in the Source Control view
--- everything above has no vscode import and is unit-tested ---
src/views/nodes.ts     tree nodes, lazy children, Next/Previous File and Commit (also no vscode)
src/views/roots.ts     the top level of each view (also no vscode)
src/views/graph.ts     the commits as the webviews draw them (also no vscode)
src/views/graphView.ts the two webview views (media/graph.js): Commits (the stack's graph) and Review
src/views/provider.ts  TreeDataProvider, status badges
src/views/repositories.ts  the Repositories view: repositories and worktrees to pick from
src/content.ts         the `betterdiff:` file system: a file at a commit (writable on the right of a diff), an empty side, a moved block
src/diffOpener.ts      opens diffs; knows which of ours is in front; go to / compare a move
src/moves/decorator.ts editor decorations for moved code
src/review/decorator.ts  dims the lines reviewed commits wrote
src/repo.ts            repository and worktree discovery; watches HEAD, refs and .git/worktrees
src/extension.ts       wiring and commands
```

Decisions:

- **Commit walking renders, it doesn't check out.** Both sides are `git show` documents, so
  walking never touches the working tree or needs it clean.
- **A comparison is (base commit, head commit or working tree).** Branch, upstream, stack layer
  and single commit are all that, so files, moves and navigation are written once.
- **Upstream is a two-dot diff** (remote tip ↔ local): after a rebase it shows the net difference
  a force-push would make, which a three-dot diff wouldn't.
- **A rebased branch gets a third comparison, against a replay.** When the branch and its upstream
  have diverged and fork from the base branch at different commits, the base is the tree of
  `git merge-tree --write-tree --merge-base=<old fork> <new fork> <upstream>`: a tree, not a
  commit, which `git diff` and `git show` take all the same. It is one three-way merge, not the
  rebase commit by commit, so its conflicts approximate the ones the rebase met. Only the base
  branch counts: a branch rebased onto a moved stack parent doesn't get the row yet.
- **Stack layers diff from the merge base with the parent**, so a layer shows only its own
  changes even when its parent has moved on; that case is flagged `behind parent`.
- **Moves use decorations, not the diff editor's move arrows.** The arrows need a diff the
  renderer computes itself; feeding it ours takes the workbench injection context-menu-editor
  does (its docs/CROSS-FILE-MOVES.md). Decorations are stable API and give the dimmed-zebra
  reading: moved lines recede, edits inside a moved block keep their diff color.
- **Review state is three separate things**: commits reviewed, files viewed, and the review base.
  None moves another, but for one rule: a commit's checkbox and its files' agree (all files viewed
  is reviewed, and the reverse; unmarking either unmarks the other). The base
  moves only when asked (Fold, Set Review Base Here), so nothing leaves the branch comparison as
  the side effect of a checkbox.
- **Reviewed is kept by patch id** (our own: the changed lines without whitespace, hashed), so it
  survives a rebase. The base is kept by SHA and by patch id, and found again by the latter.
- **A base that was never set follows the stack**: for a stacked branch it is the merge base with
  the branch below (the same one its Stack layer diffs from), worked out on every refresh and not
  stored. Reset stores the merge base with the base branch as a choice of its own, so it doesn't
  spring back to the branch below.
- **Viewed is kept with a fingerprint** of the file's diff in that comparison; a commit's files
  need none. Moving the review base changes the diff of the files the folded commits touched, so
  only those are unviewed.
- **Reviewed lines come from `git blame base..head`** (right side) and from
  `git blame --reverse` (left side: the commit after the last one a line was in deleted it, the
  branch taken to be a line of commits).
- **An amended commit is compared as text**: the reviewed commit's SHA is kept, and its message and
  patch (without blob ids and line numbers, which a rebase alone changes) are diffed against the
  commit's as it is. Nothing to show once git has pruned the old commit.
- **Two activity bar containers, by job.** Stack (the stack's map, This Branch, the graph,
  repositories) says where a branch is and what a push would do; Review (one webview) is the
  review of the branch checked out: a header (what, from where, how far, Continue) over one list,
  by commit or by file. Before, one review was spread over three views that had to be kept in
  agreement on screen (a count here, a filter row there, a line across the graph).
- **The review's list by file is still the comparison `branch/base`**, though no tree shows it: its
  id is what viewed files are kept under, so reviews from before the split are still there. This
  Branch has its own (`branch/all`), which the review start doesn't move.
- **Nodes are rebuilt on every refresh and found again by id** (`stack/<branch>/file:<path>`), so
  an open diff keeps its place in the list across refreshes.

## Done (0.0.1)

- Branch, Stack and Commits views; tree and list layouts; status badges and +/− counts.
- Working tree as the right side (editable), toggled from the This Branch view (then the Branch view).
- Next / Previous File and Commit, with keybindings and editor title buttons.
- Stack from `gh` pull requests plus history; open a layer's pull request.
- Moved code: dimming, labels, hover links, block compare, moved-line counts in the list.
- Unit tests (mocha) and integration tests (@vscode/test-cli).
- Breadcrumbs on the sides of a diff that are not on disk, as on a file on disk.
- Language features on those sides: semantic highlighting, hovers and Go to Definition passed on
  from the file on disk when it is the same, or from a copy; the file on disk itself as a side
  that can't be edited.

## Next

- **GitHub's stacked pull requests feature.** The stack is read from pull request base branches,
  which is what any stacking tool produces. If `gh stack` (or the API) exposes the stack as its
  own object, read that first: it would also cover stacks whose lower pull requests already
  merged.
- **Check out while walking** (opt-in): `git switch --detach <sha>` per step so the right side is
  the real file with language features, and a "Return to <branch>" command. Refuse on a dirty
  tree.
- **Compare any two refs**, and pin comparisons in the Stack container.
- **Review, after the split**: notes on lines and commits (comment threads), handed on when a
  review is finished (as a prompt for an agent, or a review on the pull request through `gh`);
  the review of a branch that isn't checked out in the Review view (today its files are ticked
  under its row of the Stack view); files that only moved as a group to tick at once; pull
  request checks and review state on the Stack view's rows, and a Restack action there.
- **Review, next**: the diverged case (rebased or amended and not pushed) as a second lane in the
  graph; review state that travels with the repository (git notes or a ref) instead of the workspace.
- **Moves in diffs other extensions open** (the built-in Git extension's and GitLens's `git:`
  URIs carry the ref and path).
- **Moves follow edits** in a working-tree diff before the file is saved (today they refresh on
  save).
- **Move arrows** across files, by porting context-menu-editor's synthesized left document; only
  with its live mode.
- Multi-root: the views show one repository or worktree at a time (the Repositories view);
  submodules aren't discovered, and worktrees aren't compared with each other.
- Selecting a repository here can't select it in the Source Control view: VS Code has no API for
  it (`SourceControl.selected` is read-only, and no command takes a repository). Following goes
  one way, from there to here.
- Encoding: file contents are read as UTF-8.
- CI workflow, icon, Marketplace metadata.
