# Better Diff

Two sidebars for the git diffs you look at all day, opened one file at a time in VS Code's
side-by-side diff editor: **Stack**, to see what each branch of a stack changes, and **Review**, to
read a branch commit by commit or file by file and tick off what you have seen.

> [!NOTE]
> This is a vibe-coded project. The code is AI-sloppy. If you're not comfortable with that, then you should look for another extension.

## Stack

The first icon in the activity bar: where the branch is, and what state it is in. Nothing is ticked
off here but the files of the stack's other branches.

**Stack**: a map of the stacked branches the current branch is part of, top first, each with its
pull request, `needs restack` when the branch below it has moved on, and how many of its commits
are viewed. The branch checked out is a row and no more (`checked out`): its files are under This
Branch. Any other branch opens to its own changes against the branch below it, so it can be read
(and its files ticked) without checking it out. The stack comes from open pull requests (`gh pr
list`: a pull request's base is the branch below it) and, for branches without one, from git
history. Right-click a branch to check it out.

**This Branch**: the branch checked out, as up to four lists.

- **All changes** (`vs origin/master`): everything the branch changed since its merge base with
  the base branch. A branch stacked on another starts where that one ends instead (`vs
  branch-below`), so it shows its own changes and not the whole stack's. It is always the whole
  branch: moving the review start (below) doesn't shorten it.
  On the base branch itself it is left out: Not pushed is the same list there.
- **Not pushed** (`2 to push · 3 to pull · vs origin/my-branch`): what differs from the same
  branch on the remote.
- **Rebase check** (or **Merge check**): only after a rebase onto a newer base branch, or a merge
  of it into the branch, that isn't pushed yet. The left side is what was pushed, replayed onto
  the new fork point, so what the base branch brought in drops out and only what the rebase or
  merge changed is left. Files where the replay conflicted are marked `⚠ conflict`: their left
  side has the conflict markers, their right side how you resolved them. A click on one opens the
  merge editor: the base branch and what was pushed side by side, and below them the file on
  disk, as you resolved it. `betterdiff.conflicts.openIn` makes that the diff; either way the
  other is in the file's context menu. Needs git 2.40.
- **Uncommitted**: what is on disk and not committed, when there is any.

**Commits** (collapsed at first): a commit graph in the manner of VS Code's Source Control Graph,
showing just the stack the current branch is in: every stacked branch's commits, newest first,
down to the commit of the base branch they fork from, with each branch named at its tip (by what
its name doesn't share with the others: `retry-ui` for `feature/retry-ui`; the whole name, the
pull request, the author and the date are in the tooltip). The remote branch is a cloud on the
commit it is at: what is above it isn't pushed. Click a commit to list the files it changed, and
a file to open its diff. Right-click a branch name to check it out or open its pull request, and
a commit to copy its SHA or rebase from it. Nothing is checked out to show a diff; both sides
come from `git show`.

**Repositories**: only when there is more than one to show: the workspace's repositories and the
worktrees of each (`git worktree list`), whether linked by an absolute path or a relative one
(`worktree.useRelativePaths`), laid out like the Source Control view's own list: each worktree under its repository, with the
branch it has checked out, and the one being shown selected. Click one, or use **Select
Repository or Worktree…** on the This Branch view, and every view shows it: its branch, its files
on disk. A worktree's context menu opens it in this window or a new one, and copies its branch
name, commit hash or path. A worktree doesn't have to be in the workspace. Worktrees are not compared with each
other.

The repository or worktree you select in VS Code's own Source Control view is shown here too
(`betterdiff.followSourceControl`); VS Code lists worktrees there with `git.detectWorktrees` on.
Not the other way round: selecting one here leaves the Source Control view as it is, because VS
Code gives an extension no way to select a repository there.

Click a file to open its diff. With **Toggle Uncommitted Changes** on (the default), the right
side is the real file on disk, so you can edit it in the diff. **Open File**, on a diff's title bar
and on a file's row, opens the file as it is on disk, at the line the cursor is on.

## Review

The second icon: one view for the review of the branch checked out. Its icon counts the files left
to view.

- **The header** names the branch and its pull request, and says what the review is of: **From**
  (where it starts: at first the merge base, or for a branch stacked on another, the tip of the
  branch below) and **To** (the files on disk, or the last commit). Each opens a list to pick another from, which says what the review would then be of.
  Under them, how far the review is (`6 of 12 files · 1 of 4 commits`, and `1 changed since
  viewed`), and **Continue**, which opens the first file that isn't viewed yet.
- **Commits** lists the commits above the review start, newest at the top as `git log` has them
  (`betterdiff.review.order` turns it round). Each has a number: its place in the walk.
  A commit opens to the files it changed. The commits before the start are one row at the bottom
  (**Before the review start**), which opens to them; **Include** brings them into the review.
- **Files** lists the files the branch changed since the review start (**Branch changes**, as a
  diff's tab names it), as a folder tree or a flat list (`betterdiff.fileLayout`).
- **Hide viewed** leaves only what is left to view, in either list.

It is the same review either way: see Reviewing, below, for how commits and files agree.

## Walking

| Command | Key | |
|---|---|---|
| Next File / Previous File | `Alt+J` / `Alt+K` | Through the list the diff was opened from. In a list of commits, the last file of a commit leads to the first of the next. |
| Next Commit / Previous Commit | `Alt+Shift+J` / `Alt+Shift+K` | To the first file of the next commit. With no diff open, starts at the stack's first commit; with the Review view in sight, at the review's first commit that isn't viewed, and the walk ends where the review's commits do. |

## Reviewing

For work that is already committed (a branch an agent drafted, say): tick files and commits off
as viewed, one by one, in the Review view or in the diff itself.

- **A checkbox** marks a file or a commit viewed; it looks the same on both. A commit's is kept
  by what the commit changes, not by its SHA, so a rebase keeps it. A commit and its files go
  together: all its files viewed makes it viewed, marking it viewed marks its files,
  and unmarking either unmarks the other. A commit with only some files viewed has a dash in its
  box.
- **In the diff**, the check on the title bar (`Alt+V`) marks the file viewed and opens the next
  one; in the list by commit the last file of a commit leads to the next commit's first, and the
  review's last file is where it stops (Next File goes on, into the branch above). A diff opened
  from This Branch has no check: those lists are not ticked off. The exception is All changes
  while it is the review's own list (the review starts where the branch does). On a
  viewed file the button unmarks it. The tab says where you are (`queue.ts · 2 of 3 · Branch
  changes`), and the status bar how far the review is (`file 2 of 3 · 1 of 3 commits viewed`).
- **A commit that changed since you viewed it** (it was amended) has a dash in its box and a
  button, `1 file changed`. The files the amend left as you viewed them stay viewed; only the
  ones it changed are to be looked at again. The button opens what the amend changed, file by
  file in one multi-file diff editor: the commit as it was viewed (carried onto the commit's
  parent, so a rebase in between is left out) beside the commit as it is, while the old commit is
  still in the repository. In a file's own diff, **Show Only What Changed Since Viewed** on the
  title bar does the same for that file, where it can be ticked and edited as usual; it stays on
  from file to file until **Show the Whole Commit**.
- **Files across the lists.** Viewed in the list by file (**Branch changes**) is viewed in every commit above the review
  start that changed the file, and unticking it there unticks it in them. The other way, a file
  viewed in every one of those commits is viewed in Branch changes (unless it has uncommitted
  changes there), and unticking it in one of them unticks it there. A branch of the Stack view
  goes the same two ways with that branch's commits, so the lists agree. A file stays
  viewed until what its diff shows changes.
- **The review start** is where Branch changes starts; at first, the merge base, or for a branch
  stacked on another, the tip of the branch below (and it follows that branch as it changes). The
  commits before it are out of the review: listed under **Before the review start**, with no
  checkbox. **From**, in the Review view's header, lists where it can go: the branch below, the
  merge base (on a stacked branch, that brings in the whole stack below), past the viewed commits
  right above it, or after any commit of the branch. A commit's context menu has **Start Review
  After This Commit** too. Wherever you put it is kept per branch. Marking a commit viewed never
  moves it.
- **Viewed lines are dimmed.** In a comparison's diff, the lines on the right that viewed commits
  wrote recede, and so do the lines on the left that they deleted, wherever in the branch those
  commits are (`git blame`, forward and in reverse, says who did what).

| Command | Key | |
|---|---|---|
| Mark File Viewed and Open Next | `Alt+V` | The file of the diff in front. |
| Previous / Next Commit That Changed This File | `Alt+H` / `Alt+L` | The same file, one commit on. Forward from the newest returns to Branch changes. Commits below the review start are passed over. |
| Toggle Commit Viewed | `Alt+R` | The commit of the diff in front. |
| Continue Review | | The first file that isn't viewed yet, in the list the Review view shows. |
| Review From… (Set Review Start) | | Where the review starts: the same list as **From**. |
| Review To… (Working Tree or Last Commit) | | Where it ends: the same list as **To**. |
| Mark Viewed and Start Review After This Commit | `Alt+Shift+R` | |

A commit's SHA is in its tooltip; **Copy Commit SHA** in its context menu copies it.

What is viewed is kept in the workspace's state, per repository and branch: it is yours, on this
machine. A repository's worktrees share it, so a branch's review follows the branch to whichever
worktree has it checked out.

## Editing a commit's file

The right side of a diff of commits (a commit's file, a branch of the Stack view, any list of the
branch with uncommitted changes off) is the file as it is at a commit, and it can be edited. Saving it asks where the edit
goes:

- **The working tree**: the edit is merged into the file on disk, over the commit's file as the
  common ancestor, so what changed there since that commit stays. Where the two conflict, the
  file gets conflict markers and opens in the merge editor.
- **A fixup commit at the tip**: a `fixup! …` commit on top of what is checked out, with the edit
  carried there. No commit is rewritten, so nothing needs a force push; `git rebase --autosquash`
  folds it in later.
- **A fixup commit right above the commit**: the same commit right after the one it fixes, with
  the commits after it replayed on top.
- **Amend the commit**: the edit goes into the commit, and the commits after it are replayed on
  top. A commit you were partway through reviewing keeps its viewed files viewed, apart from the
  ones the amend changed.

Which commit: the one open in the diff. In the diff of a whole branch that is its tip, whichever
commit a line is from, so there the commit that wrote the lines you changed is offered first
(when it is one commit; the tip is offered too). A choice that rewrites commits a remote already
has says so.

To commit, the commit has to be in the history of what is checked out, with no merge commit
after it. The new commits are written before anything moves: when the edit conflicts with a
commit on the way, nothing changes and the save fails with the reason. Then the branch, the index
and the working tree move together, and the diff moves on to the commit that has the edit.
Uncommitted changes stay: those to the edited file are merged over the edit, and only when they
conflict with it (or are staged) does the save fail. Other branches that pointed into the
rewritten commits move along when `rebase.updateRefs` is on, as they do in a rebase.

`betterdiff.edit.saveTo` picks one without asking (auto save needs that: it doesn't ask), and
`betterdiff.edit.enabled` turns editing off. The left side is always read-only.

## Rebasing interactively

A commit's context menu, in the Commits view or the Review view, starts `git rebase --interactive` from it, in a
terminal: the todo list opens in git's own editor (`sequence.editor`, `core.editor`), and a
conflict is resolved there or in the Source Control view, as in any rebase. The commit has to be
in the history of what is checked out, with no merge, rebase, cherry-pick or revert under way.

`betterdiff.rebase.start` says where from, and the menu's entry is named after it:

- `beforeCommit` (**Rebase Interactively from Before This Commit**): the commit is the first line
  of the todo list, so it can be reworded, edited, squashed or dropped with the ones after it.
- `atCommit` (**Rebase Interactively onto This Commit**): the commit is what the rebase is onto
  and stays as it is; the todo list has only the commits after it, as with `git rebase -i <commit>`.

`betterdiff.rebase.autosquash` adds `--autosquash`, which moves `fixup!` and `squash!` commits (a
save to a fixup commit makes those) to the commits they are for. Off, git's own `rebase.autoSquash`
decides.

## Language features in a commit's file

A language's extension mostly works on files on disk. A file as it is at a commit is not one, so
on its own it gets the colors of its grammar and little else: no semantic highlighting, no hovers,
no Go to Definition. Two things bring those back.

**The file on disk, where it is the same.** A side of a diff of commits whose file is the same on
disk as at the commit is shown as the file on disk, which has everything its language's extension
does for a file of the workspace (diagnostics, references, completions). The tab is still named
for the two commits. Once the file on disk changes (an edit saved, a checkout), the diff opens the
commit's file there again, since it is a diff of the commit. This never applies to the right side
while it can be edited, where a save is asked where it goes (above): with
`betterdiff.edit.enabled` off, the right side is the file on disk itself, and a save goes to the
disk. `betterdiff.languageFeatures.fileOnDisk` turns it off.

**Passed on, for the rest.** For a commit's document, semantic highlighting, hovers and Go to
Definition (also Type Definition, Declaration and Implementations) are asked of a file on disk
with the same text, and the answers shown in the diff:

- the file in the working tree, when it is the same as at the commit (compared as git stores
  them, so line endings a checkout converts don't count). This is the usual case for the right
  side of a commit nothing has changed since, and the answers are as good as in the file itself;
- or else a copy of the commit's file, kept in a folder of the extension's storage under the path
  it has in the repository. The copy is alone there: the files beside it in the repository are
  not, nor is the project's configuration above it, so what it imports or includes from them may
  not be found, and the highlighting can be partial. While the right side is being edited, the
  copy has the text in the editor.

A definition in the file itself stays in the diff; one in another file opens that file as it is on
disk now, which may not be how it was at the commit. Nothing is passed on for a block of moved
code or the empty side of an added or deleted file.

What to know:

- A copy is a file a language's extension has open, so what that extension reports about it (an
  import it can't find, say) may show in the Problems view under the copy's path, until the copy
  is closed a few minutes after the diff. The copies are deleted when the extension starts and
  stops.
- A language server that is still starting has no highlighting yet: it is asked again a few
  times over the next half minute. Highlighting it refines later on its own (once it has read the
  whole project, say) shows the next time the diff is asked for it, e.g. when it is opened again.
- Some languages' extensions already answer hovers and Go to Definition in a commit's file
  (TypeScript and JavaScript do, from the file alone). For those in
  `betterdiff.languageFeatures.highlightOnly` only the highlighting is passed on, so nothing
  shows twice; add a language there when you see its hovers doubled.
- An extension with a setting to serve documents that are not files on disk may do better than a
  copy can, and works in the built-in Git diffs too. An extension that only reports problems (a
  linter, a type checker) has nothing to pass on.

`betterdiff.languageFeatures.enabled` turns the passing on off.

## Moved code

Like `git diff --color-moved=dimmed-zebra --color-moved-ws=allow-indentation-change`, in the diff
editor: lines that only moved from one file to another (re-indented or not) are dimmed, in two
alternating colors, so what really changed stands out. Moves within a file are left to VS Code's
own move detection (`diffEditor.experimental.showMoves`). A line edited on the way keeps its
normal diff color. The first line of each block says where it went or came from; hover a block to
**go to the other side** or **compare the two blocks**. Files in the list show how many of their
lines only moved (`⇄ 12 moved`).

Colors: `betterdiff.movedBackground`, `betterdiff.movedAlternateBackground`,
`betterdiff.movedLabelForeground` under `workbench.colorCustomizations`.

## Settings

| Setting | Default | |
|---|---|---|
| `betterdiff.baseBranch` | detect | Branch to compare with. Detection: the remote's default branch, then `origin/master`, `origin/main`, `master`, `main`. |
| `betterdiff.followSourceControl` | `true` | Show the repository or worktree selected alone in the Source Control view. |
| `betterdiff.includeWorkingTree` | `true` | Compare with the files on disk instead of the last commit. |
| `betterdiff.fileLayout` | `tree` | `tree` or `list`. |
| `betterdiff.commits.order` | `oldestFirst` | The order Next / Previous Commit walk in, and the Review view numbers the commits in. The graph is always newest first. |
| `betterdiff.review.order` | `newestFirst` | The order of the Review view's list of commits: `newestFirst`, as git log has it, or `oldestFirst`. |
| `betterdiff.conflicts.openIn` | `mergeEditor` | `mergeEditor` or `diff`: what a click opens on a `⚠ conflict` file of a rebased branch. |
| `betterdiff.stack.useGitHubCli` | `true` | Build the stack from open pull requests. |
| `betterdiff.review.dimViewed` | `true` | Dim the lines viewed commits wrote. |
| `betterdiff.edit.enabled` | `true` | The right side of a diff of commits can be edited. |
| `betterdiff.edit.saveTo` | `ask` | `ask`, `workingTree`, `fixupTip`, `fixup` or `amend`: where a save of an edited file of a commit goes. |
| `betterdiff.rebase.start` | `beforeCommit` | `beforeCommit` or `atCommit`: where the interactive rebase of a commit's context menu starts. |
| `betterdiff.rebase.autosquash` | `false` | Start that rebase with `--autosquash`. |
| `betterdiff.languageFeatures.enabled` | `true` | Semantic highlighting, hovers and Go to Definition in a commit's file, passed on from a file on disk with the same text. |
| `betterdiff.languageFeatures.highlightOnly` | TypeScript, JavaScript | Languages that only get the highlighting passed on: their extension answers the rest itself. |
| `betterdiff.languageFeatures.fileOnDisk` | `true` | Show the file on disk as a side of a diff of commits when it is the same as at the commit (not the right side while it can be edited). |
| `betterdiff.moves.enabled` | `true` | |
| `betterdiff.moves.minLines` / `minCharacters` / `bridgeLines` | 3 / 20 / 2 | What counts as a moved block. |

## Development

```
npm install
npm test                  # unit tests (mocha), against throwaway git repositories
npm run test:integration  # in a real VS Code, downloaded to .vscode-test/ on first run
npm run lint
```

Launch configurations: **Run Extension**, **Run Extension (pick a folder to open)**,
**Debug Unit Tests**, **Debug Integration Tests**.

`docs/PLAN.md` has the design and what's next.

## License

Copyright (C) 2026 Gabriel Seltzer

This program is free software: you can redistribute it and/or modify it under the terms of the GNU
General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. It comes with no warranty; see [LICENSE](LICENSE).
