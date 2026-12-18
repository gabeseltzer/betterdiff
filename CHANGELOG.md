# Change Log

## Unreleased

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- Saving an edit into a commit you are partway through reviewing (**Amend the commit**) keeps the
  files you had marked viewed in it viewed: only the files the amend changed are unticked. Before,
  this held only for a commit that was reviewed in full.
- The row of a file is selected again when its diff comes back to the front: coming back to a
  diff's tab from another file, or opening the Better Diff side bar with the diff in front,
  selects the file in the view it was opened from (and opens its commit in the Commits view).

## 0.1.9

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- `changed since reviewed` opens what the amend changed as the files themselves, in one
  multi-file diff editor, in place of the two commits' patches side by side: the commit as it was
  reviewed, carried onto the commit's new parent, beside the commit as it is. A rebase in between
  is left out, and the message comes first when it changed too. (Where git can't carry it, before
  2.40, it is the patches as before.)
- An amended commit keeps viewed the files the amend left as they were reviewed, so only the ones
  it changed are unticked; an amend that changed none of the commit's files leaves it reviewed.

## 0.1.8

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- The Commits view leaves out a branch of the stack that wasn't restacked after a rebase (one
  above the branch checked out that doesn't contain it, or one below that it isn't on) instead of
  drawing it as a second history with the rebased commits twice, and says so above the graph:
  `<branch> needs restacking`.

## 0.1.7

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- A file's checkbox under a branch of the Stack view goes with that branch's commits, as the
  Branch view's comparison does with the commits above the review base: viewed there is viewed in
  every one of the branch's commits that changed the file, a file viewed in every one of them is
  viewed there, and unticking either unticks the other. So a file ticked in one of the Branch,
  Stack and Commits views is ticked in the others where they show the same commits.
- Moving the review base (set, fold, reset) works the Branch view's viewed files out again from
  the commits now above it, and **Mark Reviewed and Set Review Base Here** reaches the commit's
  branch in the Stack view.
- Viewing every file of a commit of another branch of the stack no longer records it as reviewed
  on the branch checked out, where it could make a commit with the same subject say
  `changed since reviewed`.

## 0.1.6

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- A commit's context menu in the Commits view starts an interactive rebase from it, in a terminal.
  `betterdiff.rebase.start` says where from: before the commit (the default; the commit is in the
  todo list) or at it (the rebase is onto the commit). `betterdiff.rebase.autosquash` adds
  `--autosquash`.
- The "Set base here" button of a commit in the Commits view has a context menu of its own that
  hides it, by setting `betterdiff.review.baseAction` to `menu`.
- The tooltip of a repository or worktree in the Repositories view has, under its path, the full
  name of the branch checked out (a narrow panel cuts the row's short).

## 0.1.5

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- Refreshing the views starts git far fewer times: the refs are listed once, the stack is worked
  out from one listing of the commits above the base branch, and a comparison's files and line
  counts come from one command.
- Language features in a file at a commit: semantic highlighting, hovers and Go to Definition
  (also Type Definition, Declaration, Implementations) are asked of a file on disk with the same
  text and shown in the diff. That file is the one in the working tree when it is the same as at
  the commit, or else a copy of the commit's file kept in the extension's storage, about which a
  language server knows less. `betterdiff.languageFeatures.enabled` turns it off;
  `betterdiff.languageFeatures.highlightOnly` lists the languages whose extension answers hovers
  and definitions there itself (TypeScript and JavaScript to start with).
- A side of a diff of commits that is the same as the file on disk is shown as the file on disk,
  with all its language's extension does there, until the file changes. Not the right side while
  it can be edited. `betterdiff.languageFeatures.fileOnDisk` turns it off.

## 0.1.4

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- The right side of a diff of commits can be edited. Saving asks where the edit goes: the file on
  disk (merged with what changed there since the commit; a conflict opens in the merge editor), a
  fixup commit at the tip (nothing is rewritten) or right above the commit, or the commit itself,
  with the commits after it replayed on top. In the diff of a whole branch, the commit that wrote
  the lines you changed is offered. Rewriting commits a remote already has is pointed out, and
  uncommitted changes stay. `betterdiff.edit.saveTo` picks one without asking;
  `betterdiff.edit.enabled` turns editing off.
- A branch stacked on another starts its Branch view comparison (the review base) at the tip of
  the branch below, not at the merge base of the whole stack. A review base already set on the
  branch is kept; Reset Review Base to Merge Base brings the whole stack in, and stays, until
  Reset Review Base to the Branch Below.

## 0.1.3

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- A file viewed in every commit above the review base that changed it is viewed in the Branch
  view's comparison with the base, and unticking it in one of those commits unticks it there.
  Marking a commit reviewed or not does the same for its files.
- Worktrees: a Repositories view lists the workspace's repositories and their worktrees (linked
  by an absolute or a relative path); click one to show it in the three views. The one selected
  in the Source Control view is followed. A branch's review is shared by a repository's worktrees.

## 0.1.2

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- Breadcrumbs (path, symbol at the cursor, a picker on each folder) on the sides of a diff that are
  not on disk: the Commits and Stack views, the upstream comparison, and the Branch view with
  uncommitted changes off. A folder lists what was in it at that commit.
- The two sides of a diff each have their own symbols in the Outline and Go to Symbol; before, both
  could show the symbols of one side.

## 0.1.1

- A file ticked or unticked in the Branch view's comparison with the base is ticked or unticked in
  each commit above the review base that changed it.

## 0.1.0

- Reviewing: a checkbox per commit (reviewed) and per file (viewed), a review base the Branch
  view's comparison starts from, reviewed lines dimmed, Previous / Next Commit That Changed This
  File, and the remote branch named in the graph.
- Reviewed commits' deleted lines dimmed on the left; a commit and its files' checkboxes agree;
  "changed since reviewed" opens what an amend changed.

## 0.0.1

- Branch, Stack and Commits views; side-by-side diffs one file at a time.
- Moved code dimmed in the diff editor.
- The Commits view is a commit graph of the whole stack, with each stacked branch named at its tip.
- Checkout Branch on the branches of the Stack view and of the graph.
