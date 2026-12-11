# Change Log

## Unreleased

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
