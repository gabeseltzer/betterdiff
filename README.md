# Better Diff

A sidebar for the git diffs you look at all day, opened one file at a time in VS Code's
side-by-side diff editor.

> [!NOTE]
> This is a vibe-coded project. The code is AI-sloppy. If you're not comfortable with that, then you should look for another extension.

## Views

**Branch**

- `my-branch ↔ origin/master`: everything the branch changed since its merge base with the base
  branch. A branch stacked on another starts where that one ends instead (`my-branch ↔
  branch-below`), so it shows its own changes and not the whole stack's; see the review base
  under Reviewing to start it anywhere else.
- `my-branch ↔ origin/my-branch`: what differs from the same branch on the remote, with how many
  commits there are to push and to pull.
- `my-branch ↔ origin/my-branch rebased` (or `… with origin/master merged`): only after a rebase
  onto a newer base branch, or a merge of it into the branch, that isn't pushed yet. The left
  side is what was pushed, replayed onto the new fork point, so what the base branch brought in
  drops out and only what the rebase or merge changed is left. Files where the replay conflicted are marked
  `⚠ conflict`: their left side has the conflict markers, their right side how you resolved them.
  A click on one opens the merge editor: the base branch and what was pushed side by side, and
  below them the file on disk, as you resolved it. `betterdiff.conflicts.openIn` makes that the
  diff; either way the other is in the file's context menu. Needs git 2.40.

**Stack**: the stacked branches the current branch is part of, top first. Each one expands to its
own changes against the branch below it, and to its commits. The stack comes from open pull
requests (`gh pr list`: a pull request's base is the branch below it) and, for branches without
one, from git history. A branch whose parent has moved on is marked `behind parent`. Right-click a
branch to check it out.

**Commits**: a commit graph in the manner of VS Code's Source Control Graph, showing just the stack
the current branch is in: every stacked branch's commits, newest first, down to the commit of the
base branch they fork from, with each branch named at its tip. Click a commit to list the files it
changed, and a file to open its diff. Right-click a branch name to check it out or open its pull
request, and a commit to copy its SHA. Nothing is checked out to show a diff; both sides come from
`git show`.

**Repositories**: only when there is more than one to show: the workspace's repositories and the
worktrees of each (`git worktree list`), whether linked by an absolute path or a relative one
(`worktree.useRelativePaths`), laid out like the Source Control view's own list: each worktree under its repository, with the
branch it has checked out, and the one being shown selected. Click one, or use **Select
Repository or Worktree…** on the Branch view, and all three views show it: its branch, its files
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

## Walking

| Command | Key | |
|---|---|---|
| Next File / Previous File | `Alt+J` / `Alt+K` | Through the list the diff was opened from. In Commits, the last file of a commit leads to the first of the next. |
| Next Commit / Previous Commit | `Alt+Shift+J` / `Alt+Shift+K` | To the first file of the next commit. With no diff open, starts at the stack's first commit. |

## Reviewing

For work that is already committed (a branch an agent drafted, say): tick commits off one by one,
and tick files off in the branch as a whole, independently.

- **A commit's checkbox** (Commits view) marks it reviewed. It is kept by what the commit changes,
  not by its SHA, so a rebase keeps it. A commit that was reviewed and then amended says
  `changed since reviewed`: click that to see the commit as it was reviewed beside the commit as
  it is (while the old commit is still in the repository).
- **A file's checkbox** marks it viewed, in the Branch and Stack views and under a commit in the
  Commits view. Viewed in the Branch view's comparison with the base is viewed in every commit above the
  review base that changed the file, and unticking it there unticks it in them. The other way, a file
  viewed in every one of those commits is viewed in that comparison (unless it has uncommitted
  changes there), and unticking it in one of them unticks it there. A file
  stays viewed until what its diff shows changes. A commit and its files go together: all its files viewed makes it reviewed, marking it
  reviewed marks its files viewed, and unmarking either unmarks the other.
- **The review base** is the line across the graph where the Branch view's comparison with the
  base branch starts; at first, the merge base, or for a branch stacked on another, the tip of
  the branch below (and it follows that branch as it changes). When reviewed commits sit right above it, the line
  offers **Fold n reviewed**: they leave the comparison. **Set Review Base Here** (on the commit
  under the pointer, or in its context menu) puts the line anywhere, reviewed or not;
  **Reset Review Base to Merge Base** puts it at the merge base with the base branch: on a
  stacked branch, that brings in the whole stack below. Wherever you put it is kept per branch,
  so it is there again when you come back to the branch. **Reset Review Base to the Branch
  Below** (the line's and the Branch view comparison's context menu, on a stacked branch) has it
  follow the branch below again. Marking a commit reviewed never moves it.
- **Reviewed lines are dimmed.** In a comparison's diff, the lines on the right that reviewed
  commits wrote recede, and so do the lines on the left that they deleted, wherever in the branch
  those commits are (`git blame`, forward and in reverse, says who did what).
- **The Branch view follows the open commit.** While a commit is open in the Commits view, the
  comparison with the base lists only the files that commit changed, or dims the others.
- The remote branch is named on the commit it is at: what is above it isn't pushed.

| Command | Key | |
|---|---|---|
| Previous / Next Commit That Changed This File | `Alt+H` / `Alt+L` | The same file, one commit on. Forward from the newest returns to the branch comparison. Commits folded into the review base are passed over. |
| Toggle Commit Reviewed | `Alt+R` | The commit of the diff in front. |
| Mark Reviewed and Set Review Base Here | `Alt+Shift+R` | |

A commit's SHA is in its tooltip; **Copy Commit SHA** in its context menu copies it.

What is reviewed is kept in the workspace's state, per repository and branch: it is yours, on this
machine. A repository's worktrees share it, so a branch's review follows the branch to whichever
worktree has it checked out.

## Editing a commit's file

The right side of a diff of commits (the Commits and Stack views, the Branch view with uncommitted
changes off) is the file as it is at a commit, and it can be edited. Saving it asks where the edit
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
  top.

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
| `betterdiff.commits.order` | `oldestFirst` | The order Next / Previous Commit walk in. The graph is always newest first. |
| `betterdiff.conflicts.openIn` | `mergeEditor` | `mergeEditor` or `diff`: what a click opens on a `⚠ conflict` file of a rebased branch. |
| `betterdiff.stack.useGitHubCli` | `true` | Build the stack from open pull requests. |
| `betterdiff.review.baseAction` | `label` | `label`, `icon` or `menu`: how a commit offers Set Review Base Here when the pointer is on it. |
| `betterdiff.review.scopeFiles` | `filter` | `filter`, `dim` or `off`: what the Branch view does with the files the open commit didn't change. |
| `betterdiff.review.dimReviewed` | `true` | Dim the lines reviewed commits wrote. |
| `betterdiff.edit.enabled` | `true` | The right side of a diff of commits can be edited. |
| `betterdiff.edit.saveTo` | `ask` | `ask`, `workingTree`, `fixupTip`, `fixup` or `amend`: where a save of an edited file of a commit goes. |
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
