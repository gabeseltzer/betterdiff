# Change Log

## 0.1.13

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

- **Experimental: parent, as viewed and now in three columns.** For a file of a commit that
  changed since you viewed it, a button on the diff's title bar (three columns; **Show Parent, As
  Viewed and Now in Three Columns**, `betterdiff.review.threeWay`) opens the file in VS Code's
  merge editor: the commit's parent on the left, the commit as you viewed it in the middle, the
  commit as it is on the right. The lines the amend took out are red in the middle and the ones
  it put in green on the right. Nothing is merged and nothing can be saved. What is the merge
  editor's own stays: the middle is titled "Result", it frames changes as conflicts with boxes to
  accept them, and it asks before closing (its **Do not ask me again** ends that). It also sets
  the merge editor to its columns layout, which is one preference for all merges: **Mixed Layout**
  in its `...` menu puts it back.
- **Show Only What Changed Since Viewed** and the new button are there only for a file that
  itself changed since its commit was viewed. With the mode on, a file the amend left as it was
  opens as the commit's diff, not as an empty one.
- A commit that changed since it was viewed says `changed`, not `1 file changed`: the number of
  files to view again is in the tooltip.
- For working on the extension: the launch target **Run Extension (demo: commits amended after
  they were viewed)** makes a small repository (`scripts/demo-repo.mjs`) whose branch was
  rebased and amended after its commits were viewed, and opens it. `docs/THREE-PANE-DIFF.md` has
  what was found out about a three-pane diff in VS Code.

## 0.1.12

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

The sidebar is two: **Stack** and **Review**, each with its own icon in the activity bar.

- **Review** (new) is one view for the review of the branch checked out. A header names the
  branch and its pull request, says where the review starts and ends (**From**, **To**: click
  either to change it) and how far it is (`6 of 12 files · 1 of 4 commits`), and has
  **Continue**, which opens the first file not viewed yet. Under it is one list, **Commits**
  (in the order the commits are walked, numbered) or **Files**, and **Hide viewed** for either.
  The icon counts the files left to view.
- **Stack** has the Stack view, **This Branch** (was Changes) and the Commits graph. This Branch
  lists **All changes**, **Not pushed**, **Rebase check** and **Uncommitted**, with nothing to
  tick. All changes is always the whole branch: the review start no longer shortens it. The
  graph is collapsed at first and has no checkboxes.
- The review start is no longer a line across the graph with arrows. It is **From** in the
  Review view's header (and the command **Set Review Start…**): the branch below, the merge
  base, past the viewed commits, or after any commit. The commits before it are one row,
  **Before the review start**, with **Include**.
- Gone: the Changes view's `Only files of … · Show all` row and its setting
  `betterdiff.review.scopeFiles` (Commits and Files replace it), and the command **Show All
  Files (Stop Following the Open Commit)**.
- In a diff, the check on the title bar and `Alt+V` are there only for what the Review view
  lists (and for the Stack view's other branches). **Mark File Viewed and Open Next** stops at the
  review's last file instead of going on into the branch above.
- **Next Commit** with no diff open starts at the review's first commit that isn't viewed when
  the Review view is in sight; **Previous Commit** then says there is none. Both buttons moved
  from the Commits view's title bar to the Review view's. The status bar item opens the Review
  view.
- With the Review view in sight, **Next Commit** and **Previous Commit** end at the review's
  last and first commit instead of going on through the stack.
- On the base branch itself, This Branch lists **Not pushed** and not a second, identical **All
  changes**.
- `· with uncommitted` is said only when something isn't committed.
- The Review view lists the commits newest at the top, as `git log` does; the setting
  `betterdiff.review.order` (`oldestFirst`) turns it round. The numbers stay the order of the walk.
- **From** and **To** in the header each open a list. From says, for every start, what would
  then be reviewed and how many commits; To picks the working tree or the last commit (new
  command `betterdiff.review.setEnd`).
- Diffs that were open when the window is reloaded open again (the extension now starts for
  them), and are walked and ticked from as before.
- New commands: **Continue Review** (`betterdiff.review.continue`), **Set Review Start…**
  (`betterdiff.review.setStart`).

## 0.1.11

> AI disclaimer: this entry was written by an AI assistant (Claude) and has not been reviewed by a
> human.

A pass over how the views say what they show. Commands and settings are renamed with it: custom
keybindings and settings that name the old ones need the new names (below).

- **Changes** (was Branch): each comparison is named for what it is looked at for, with what it
  compares after it: **Branch changes** (`vs origin/master · 3 of 5 viewed`), **Not pushed** (`2 to
  push · 3 to pull`), **Rebase check** / **Merge check**. What narrows Branch changes is its first
  row, with what undoes it: `Only files of … · Show all` while a commit is open in the Commits
  view, `Review starts after … · Reset` when the review start was moved.
- **Stack** is a map: each branch with its pull request, `needs restack`, and how many of its
  commits are viewed. The branch checked out no longer opens to the files the Changes view
  already lists, and no branch lists its commits (the graph does).
- **Commits**: the header says how far the review is (`1 of 3 viewed · 1 changed`), with a bar
  above the graph. A row is its subject: author and date are in the tooltip, a branch is named by
  what its name doesn't share with the others, and the remote branch is a cloud. A commit with
  some files viewed, or one that changed since it was viewed, has a dash in its box; the latter
  has a button (`1 file changed`) that opens what changed.
- One word, one checkbox: files and commits are both **viewed**, with the same box. "Reviewed" and
  "folded" are gone.
- The review base is **Review starts here**: the line has arrows that move it a commit up or
  down, and **Past n viewed**. The button that appeared on every commit under the pointer is
  gone, with its setting; commits below the line are dimmed and have no checkbox.
- In a diff: a check on the title bar (`Alt+V`) marks the file viewed and opens the next one (the
  filled one unmarks it); the tab says `file · 2 of 3 · list`; the status bar says where the diff
  is in its list and how far the review is. For a file of a commit that changed since it was
  viewed, **Show Only What Changed Since Viewed** puts the commit as it was viewed on the left.
- Next / Previous Commit have arrows for icons, not the debugger's steps.

Renamed commands: `review.toggleReviewed` → `review.toggleViewed`, `review.setBase` →
`review.startAfter`, `review.reviewAndSetBase` → `review.viewAndStartAfter`, `review.fold` →
`review.skipViewed`, `review.resetBase` → `review.resetStart`, `review.followStack` →
`review.startAtBranchBelow`, `review.showAmended` → `review.showChanged` (all under
`betterdiff.`). Renamed setting: `betterdiff.review.dimReviewed` → `betterdiff.review.dimViewed`.
Removed: `betterdiff.review.baseAction` and **Hide the "Set Base Here" Button**.

## 0.1.10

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
