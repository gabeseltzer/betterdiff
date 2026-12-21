> AI disclaimer: this document was written by an AI assistant (Claude) and has not been reviewed by a human.

# Three-pane diff: parent → commit as viewed → commit now

Researched 2026-12-21 against microsoft/vscode `main` at commit `5752945b` (source links below are
relative to `https://github.com/microsoft/vscode/blob/5752945b2d8eb4caadb1b01aa3dfd02858643701/`,
written as `vscode:<path>`), the `@types/vscode` 1.146 in `node_modules`, and the public docs.
Nothing here was run in an extension host: every "experiment" below is still to do.

Each claim is tagged **[V]** verified (the source or doc was read, and is cited), **[I]** inferred
from what was read, or **[?]** could not verify.

## Short answer

**Partly.** There is no API, stable or proposed, for a diff editor with three columns, and none is
planned. A view that is first class in every respect asked for cannot be built by an extension.

The closest thing that exists is the workbench's own **merge editor**, which the extension already
opens with `_open.mergeEditor` (`src/diffOpener.ts` `merge`, `src/edit.ts`). Its panes are real code
editors, it aligns three of them with view zones and scrolls them pixel for pixel, it lives in a tab
and survives a reload. Given `input1 = parent`, `base = commit as viewed`, `input2 = commit now` it
diffs exactly the two adjacent pairs of the chain. What it costs: the command is internal, a fourth
(result) pane cannot be hidden in the layout that puts the base in the middle, the two outer panes
are always read-only, the layout is the user's own stored preference, and the merge chrome
(checkboxes, "conflicts", "Merging: …" title, a question on close) comes along.

Everything else trades one criterion for another:

- two built-in diff editors side by side are fully stable and fully first class each, but are not
  aligned with each other and show four columns, not three;
- three plain editors with a diff painted by the extension can be aligned only by padding the
  documents themselves with blank lines;
- a webview with Monaco gives full control of the layout and loses nearly everything "first class".

The cheapest thing that answers the original complaint ("which lines belong to the commit at all")
is not a third pane: it is decorations on today's two-pane *since viewed* diff that mark the lines
the commit itself changed. See [Recommendation](#recommendation).

## Comparison

| Criterion | 1 Built-in diff | 2 Merge editor | 3 Two diff editors | 4 Three editors, painted diff | 5 Webview + Monaco |
|---|---|---|---|---|---|
| Three panes of one file | no (two) | yes (plus a result pane, or the result as the middle) | four columns, or 1 inline + 2 | yes | yes |
| Panes are real editors (hover, definition, semantic colors, find, minimap, theme, keys, vim) | yes | yes [I], no folding or code lens [V] | yes | yes | no: each bridged by hand or lost |
| Diff highlighting between neighbours | yes | yes, as merge "changes"/"conflicts" | yes, per editor | painted by the extension, no char-level unless computed | yes (Monaco's, two at a time) or own |
| Scrolling in step, hunks aligned | yes | yes, view zones [V] | no alignment across the two editors; pixel-delta lock or line-granular sync | only with padded documents | yes, own code |
| Right pane editable | yes | no: inputs forced read-only [V]; only the result is editable | yes | yes (not with padding) | own save path |
| `setDecorations` from the extension | yes | yes [I] | yes | yes | no |
| A tab that survives reload | yes | yes [V] | yes (two tabs; the layout is restored by the workbench) | yes | with a serializer or custom editor |
| Commands, `when`, editor/title buttons | yes | yes for the workbench's own keys; `mergeEditor/*` menus are proposed API [V] | yes | yes | `activeWebviewPanelId` / `activeCustomEditorId` only |
| Stability | stable | internal command, no API promise | stable | stable | stable API, large own code |
| Effort | n/a | days | days | 1–2 weeks | weeks to months |

## 1. The built-in diff editor and its API

- **[V]** `vscode.diff` takes `left`, `right`, `title`, options: two resources.
  `vscode:src/vs/workbench/api/common/extHostApiCommands.ts` (`'vscode.diff', '_workbench.diff'`);
  docs: <https://code.visualstudio.com/api/references/commands>. No command on that page mentions
  merge or a three-way compare.
- **[V]** `vscode.changes` takes a title and a list of `[label uri, original?, modified?]` triples:
  many two-way diffs in one scrolling editor, not an N-way diff (same file, `'vscode.changes'`).
- **[V]** `TabInputTextDiff` has `original` and `modified` only (`vscode:src/vscode-dts/vscode.d.ts`).
  `TabInputTextMerge` (`base`, `input1`, `input2`, `result`) is **still a proposal**
  (`vscode:src/vscode-dts/vscode.proposed.tabInputTextMerge.d.ts`, issue
  [#153213](https://github.com/microsoft/vscode/issues/153213), open, no milestone), and is not in
  `@types/vscode` 1.146. A merge editor's `tab.input` is therefore `unknown` to a stable extension
  [I]. `TabInputTextMultiDiff` is also a proposal (`…proposed.tabInputMultiDiff.d.ts`,
  [#206411](https://github.com/microsoft/vscode/issues/206411)).
- **[V]** The proposals that touch diffing (all 195 file names in `vscode:src/vscode-dts/` were
  listed; these are the ones with diff, merge, editor, inset or scroll in the name) and what they are:
  - `documentDiff`: `workspace.getTextDiff(original, modified, options)` — the diff editor's own
    algorithm, line and character level and moves, as data. Useful to approaches 3 and 4; proposed.
  - `textEditorDiffInformation`: `TextEditor.diffInformation` — the changes an editor shows.
  - `diffCommand`: `commands.registerDiffInformationCommand`.
  - `customEditorDiffs`: a custom editor may render a diff of **two** documents, in one webview or
    one per side. Two-way.
  - `structuralDiff`: classifies the changes of a two-way diff.
  - `editorInsets`: `window.createWebviewTextEditorInset(editor, line, height)` — see approach 3.
  - `contribDiffEditorGutterToolBarMenus`, `contribMergeEditorMenus`,
    `contribMultiDiffEditorMenus`, `scmMultiDiffEditor`: menus and SCM hooks.

  None is an N-way or three-column diff.
- **[V]** Upstream position. [#201472](https://github.com/microsoft/vscode/issues/201472) asked for a
  3-way option on `vscode.diff`; closed as a duplicate, with the merge editor's author (hediet):
  "Our merge editor works with a base, with 2 files we cannot figure out what got added/deleted, so
  it is unlikely we are going to implement this." [#105937](https://github.com/microsoft/vscode/issues/105937)
  (compare three ways with the base commit) was closed into
  [#5770](https://github.com/microsoft/vscode/issues/5770), which became the merge editor (July 2022).
  [#158495](https://github.com/microsoft/vscode/issues/158495) (no three-way diff in the conflict
  view) was closed as a duplicate of the request to show the base, which the merge editor now does.
- **[?]** A title search of the tracker for other three-pane compare requests was cut short by
  GitHub's search rate limit; only the issues above were read.

Hypothesis "there is no stable API for a 3-pane diff": **confirmed**, and there is no proposed one.

## 2. The merge editor

### The command

- **[V]** `_open.mergeEditor` is `OpenMergeEditor` in
  `vscode:src/vs/workbench/contrib/mergeEditor/browser/commands/commands.ts`. Its one argument is
  validated by `IRelaxedOpenArgs.validate` as
  `{ base: Uri|string, input1: Input, input2: Input, output: Uri|string }` where `Input` is a
  `Uri`, a string, or `{ uri, title?, description?, detail? }`. It opens with `preserveFocus: true`
  and takes no view column or other option. Hypothesis about the shape: **confirmed**.
- **[V]** The Git extension calls it twice in `vscode:extensions/git/src/commands.ts`: in the
  conflict path (`const options = { base: mergeUris.base, input1: …, input2: …, output: uri }`) and
  in `git.openWorktreeMergeEditor`.
- **[V]** It is not API. hediet: "Currently, the merge editor cannot really be used from extensions"
  ([#168859](https://github.com/microsoft/vscode/issues/168859)); the request for a public API,
  [#252521](https://github.com/microsoft/vscode/issues/252521), is open on the Backlog with no
  maintainer reply. The leading underscore marks the command as internal by convention; other
  extensions do rely on it (GitLens, the GitHub Pull Requests extension, several `jj` extensions —
  see [Prior art](#prior-art)), which is some protection against it vanishing, not a promise.

### What it shows

- **[V]** Four editors: input 1, input 2, base (optional), result. Two layouts
  (`applyLayout` in `…/mergeEditor/browser/view/mergeEditor.ts`):
  - **mixed**: `input1 | [base] | input2` in a row above the result; the base is in the middle of
    the row when "Show Base Center" is on, or on a row of its own on top with "Show Base Top". The
    result always takes a row (`size: 62`); there is no branch of the code without it.
  - **columns**: `input1 | result | input2` in a row, with the base optionally on a row above.
- **[V]** What is diffed: each input against the base (`modifiedBaseRange.getInputDiffs(n)`, painted
  in `…/view/editors/inputCodeEditorView.ts`), and the result against the base. Never input 1
  against input 2.
- **[V]** Alignment and scrolling are the real thing: view zones are added to the result in the
  columns layout and to the base in mixed with the base in the centre (`shouldAlignResult`,
  `shouldAlignBase` in `mergeEditor.ts`), and `…/view/scrollSynchronizer.ts` sets `scrollTop`
  directly on the locked panes and maps the others.
- **[V]** Each pane is a `CodeEditorWidget` created with every registered editor contribution
  except folding and code lens (`getEditorContributions` in `…/view/editors/codeEditorView.ts`).
  **[I]** So hover, go to definition, find, semantic colors, the theme and keybindings work as in
  any editor, and the language forwarding the extension already does for its documents applies.
  **[I]** The extension host is told of every code editor that is not a "simple widget" and whose
  model is synchronized (`_updateState` in `vscode:src/vs/workbench/api/browser/mainThreadDocumentsAndEditors.ts`),
  so the panes should be in `window.visibleTextEditors` and take `setDecorations`.
  *Experiment:* open the existing `merge` path and log `visibleTextEditors`; call `setDecorations`
  on an input pane; hover a symbol in one.
- **[V]** Inputs are forced read-only (`readOnly: true` on both input views in `mergeEditor.ts`).
  Only the result can be edited.
- **[V]** It is a tab that survives a reload: `MergeEditorSerializer` stores the four URIs and
  labels (`…/mergeEditor/browser/mergeEditorSerializer.ts`). The tab title is "Merging: {name}"
  (`getName` in `mergeEditorInput.ts`); the command takes no title.
- **[V]** Context keys exist for `when` clauses: `isMergeEditor`, `isMergeResultEditor`,
  `mergeEditorLayout`, `mergeEditorShowBase`, `mergeEditorShowBaseAtTop`, `mergeEditorBaseUri`,
  `mergeEditorResultUri` (`…/mergeEditor/common/mergeEditor.ts`). An extension can use them in
  `editor/title` `when` clauses and keybindings but cannot read their values [I]. The merge editor's
  own menus (`mergeEditor/*`) are proposed API (`…proposed.contribMergeEditorMenus.d.ts`).

### The constraints

- **[V]** Layout is the user's, not the editor's: one value stored per profile under
  `mergeEditor/layout` (`MergeEditorLayoutStore`). It is changed by `merge.mixedLayout`,
  `merge.columnLayout` (these *set*), and `merge.showBase`, `merge.showBaseTop`,
  `merge.showBaseCenter` (these *toggle*), all acting on the active merge editor. An extension can
  set the kind but can only toggle the base, blind, and whatever it sets stays for the user's real
  merges. Default: mixed, base hidden.
- **[V]** The result must be a text *file* model unless `mergeEditor.useWorkingCopy` is on:
  `WorkspaceMergeEditorModeFactory.createInputModel` looks the result up in
  `textFileService.files.models` and throws `BugIndicatingError` if it is not there, then calls
  `save()` on it, and resets it to an automatic merge if a line starts with a conflict marker.
  **[I]** A URI of the extension's own scheme qualifies, since that scheme is a
  `FileSystemProvider` (`src/extension.ts`); a `TextDocumentContentProvider` URI would not.
  **[I]** `save()` on a model that is not dirty does nothing.
  With `mergeEditor.useWorkingCopy` (read in `mergeEditorInput.ts`, not in the registered settings)
  the result is a temporary `merge-result:` model that always starts as an automatic merge.
- **[V]** Closing asks. `shouldConfirmClose()` of the workspace model is `return true`; when the
  result is not dirty but there are unhandled conflicts, it asks "Do you want to close the merge
  editor for …?" with a "Do not ask me again" box stored per profile (`mergeEditorInputModel.ts`).
  **[?]** Whether ranges changed on one side only count as unhandled *conflicts* for that question
  was not traced; the experiment below shows it.
- **[V]** Unresolved, non-conflicting changes are painted in full; ones already "handled" are
  skipped unless "Show Non-Conflicting Changes" is on (`inputCodeEditorView.ts`,
  `baseCodeEditorView.ts`). A range is handled when the result took an input there
  (`mergeEditorModel.ts`, "Recompute State From Result").

### Making it show the chain

Because both diffs are against the base, the chain needs **the commit as viewed as the base**:
`input1 = parent`, `base = old`, `input2 = new`. Input 1 then shows parent ↔ old (the commit as it
was viewed, the direction reversed: additions read as deletions) and input 2 shows old ↔ new (what
changed since). Regions where both the commit and the amendment touched the same lines come out as
"conflicts". Two ways to lay it out, neither verified by running:

- **A. columns, result = old.** `output` = a second URI of our scheme with the old text (not the
  same URI as the base: one model in two roles is untested). Row: `parent | old | new`, no fourth
  pane, aligned. The result equals the base, so every range is unhandled and is painted. The middle
  pane is the "result", editable unless our file system says the file is read-only. Needs the
  user's layout set to columns with the base hidden.
- **B. mixed, base in the centre, result = the file on disk.** Row `parent | old | new` over a
  result pane showing the working tree file, which is editable — the nearest thing to "right pane
  editable". Needs the base toggled to the centre, and a file on disk to be the result.

What stays wrong either way: reversed sense in the left pane, accept checkboxes in the gutters, the
"Merging:" title, the question on close, the user's layout preference changed, and an internal
command. No `diffEditor.*` commands (`workbench.action.compareEditor.nextChange`), but the merge
editor's own navigation (`merge.goToNextUnhandledConflict`) exists.

## 3. Two built-in diff editors in adjacent groups

Fully stable: `vscode.diff` twice with `viewColumn`, `parent ↔ old` on the left and `old ↔ new` on
the right. `zawys/vscode-as-git-mergetool` did exactly this (three diff editors in a grid via
`vscode.setEditorLayout`); see [Prior art](#prior-art) for what it had to work around.

- **Columns.** Two side-by-side diffs are four text columns, with *old* shown twice. To get three:
  the diff editor renders inline when narrower than `diffEditor.renderSideBySideInlineBreakpoint`
  (default 900) while `diffEditor.useInlineViewWhenSpaceIsLimited` is on (default true) **[V]**
  (`vscode:src/vs/editor/common/config/diffEditor.ts`, `editorConfigurationSchema.ts`). So a narrow
  left group shows `parent → old` inline and a wide right group shows `old ↔ new` side by side —
  by width only. There is no per-editor switch: `toggle.diff.renderSideBySide` and
  `diffEditor.setViewMode.*` write the `diffEditor.renderSideBySide` *setting* **[V]**
  (`vscode:src/vs/workbench/browser/parts/editor/diffEditorCommandsService.ts`).
- **Linking the scroll.** What an extension has: `window.onDidChangeTextEditorVisibleRanges`,
  `TextEditor.visibleRanges` (whole lines, vertical only), and `TextEditor.revealRange` with four
  reveal types (`Default`, `InCenter`, `InCenterIfOutsideViewport`, `AtTop`) **[V]** (`vscode.d.ts`).
  No scroll offset in pixels, no horizontal position. Sync is therefore a line at a time, after the
  fact, and needs guards against its own echoes.
- **Built-in lock.** `workbench.action.toggleLockedScrolling` ("Toggle Locked Scrolling Across
  Editors") and `workbench.action.holdLockedScrolling` exist **[V]**
  (`vscode:src/vs/workbench/contrib/scrollLocking/browser/scrollLocking.ts`). It moves every visible
  pane by the same pixel delta from where each was when locking started, and diff editors take part
  (`TextDiffEditor` extends `AbstractTextEditor`, which implements `IEditorPaneWithScrolling`)
  **[V]**. It is a global toggle with a status bar entry; an extension can run the command but not
  ask whether it is on **[I]**. Being a constant offset, it drifts as soon as the two editors have
  hunks of different heights. **[?]** The release it shipped in: not in the 1.86 or 1.87 notes.
- **Alignment gaps.** Hypothesis "extensions cannot add view zones": **confirmed for stable API**.
  `vscode.d.ts` has no view zone and no line height in `DecorationRenderOptions`; `before`/`after`
  attachments have `width`, `height` and `margin` of the attachment only **[V]**. **[I]** An
  attachment's height does not make its line taller (*experiment:* an `after` with
  `height: '60px'`). The one thing that does insert vertical space is the **proposed**
  `editorInsets` API (a webview of a given height after a line;
  [#85682](https://github.com/microsoft/vscode/issues/85682), open since 2019, "no plans to
  finalise" per jrieken in 2020). Proposed API "should not be used in published extensions" and is
  enabled with `--enable-proposed-api` or `argv.json`; the docs say Insiders only
  (<https://code.visualstudio.com/api/advanced-topics/using-proposed-api>). Since this extension is
  installed from a VSIX that is not out of the question, but **[?]** whether stable 1.151 honors the
  flag for an installed VSIX was not checked, and an empty webview per gap is heavy.
- **First class:** everything inside each editor, including editing the right side, revert arrows,
  navigation, accessibility, tab restore. **Not:** one unit (two tabs, two titles, closing one
  leaves the other), no alignment across the two, the layout of the user's editor groups is changed.

## 4. Three plain editors and a diff painted by the extension

Three groups, one document each, the diff computed by git (as `src/git/hunks.ts` does) or the
proposed `workspace.getTextDiff`, painted with `setDecorations` as the moves already are
(`src/review/decorator.ts`).

- **Alignment.** Nothing in the API adds space (above). Folding only hides. What does work, because
  the extension writes the documents: **pad them**. Serve three variants of the texts with blank
  filler lines so that corresponding lines have the same line number; then all three have the same
  height and the built-in pixel lock, or a trivial same-line sync, keeps them exactly aligned
  **[I]**. Costs: line numbers are wrong (turn them off via `TextEditor.options.lineNumbers` and
  draw the real ones as `before` attachments), word wrap must be off or equal, hovers and
  definitions must be mapped through the padding in `LanguageForwarder`, blank lines inside
  multi-line strings change what a grammar sees, and a padded pane cannot be the editable one.
- **Lost against the real diff editor:** revert arrows, `compareEditor.nextChange`, the accessible
  diff viewer, collapsed unchanged regions, moved-block display, character-level highlighting
  unless computed, the overview ruler's diff marks unless drawn with `overviewRulerColor`.
- **First class:** each pane is a plain editor, so all language features, vim, find, decorations.

## 5. A webview with Monaco

`CustomTextEditorProvider` or a `WebviewPanel` holding three Monaco editors: full control of layout,
alignment (Monaco has view zones) and scrolling.

- **[V]** A webview is an iframe in its own context: "scripts in a webview do not have access to
  the VS Code API", only message passing; the guide says to use them "sparingly"
  (<https://code.visualstudio.com/api/extension-guides/webview>). Hypothesis "webview Monaco cannot
  use extension-host language providers directly": **confirmed**.
- **Bridging.** Each feature can be asked of a real `TextDocument` and passed over: the commands
  `vscode.executeHoverProvider`, `vscode.executeDefinitionProvider`,
  `vscode.provideDocumentSemanticTokens` (+ `…Legend`), `vscode.executeDocumentSymbolProvider`,
  `vscode.executeDocumentHighlights`, `vscode.executeCompletionItemProvider` are documented **[V]**
  (<https://code.visualstudio.com/api/references/commands>), and `languages.getDiagnostics` is
  stable API. `LanguageForwarder` already does the asking half. **[?]** The Monaco half
  (`monaco.languages.register*Provider`) is from memory, not read this session.
- **Theme and grammar.** The webview gets `--vscode-*` color variables and the editor font **[V]**,
  but not token colors: "Access theme's colors programmatically"
  ([#32813](https://github.com/microsoft/vscode/issues/32813)) is still open. TextMate coloring
  means shipping `vscode-textmate` + oniguruma (or shiki) and finding and reading the active
  theme's and each grammar's files out of `extensions.all` by hand **[I]**. `moshfeu/vscode-diff-merge`
  does a theme extraction and lists as a known issue that the look differs from the current theme.
- **Lost outright:** the user's keybindings and editor settings, other extensions' decorations and
  code lenses, `window.visibleTextEditors`/`setDecorations`, the workbench find widget, the Vim
  extension (it works by overriding the `type` command for real editors, `overrideCommand(context,
  'type', …)` in VSCodeVim's `extensionBase.ts` **[V]**), accessibility as tuned in the workbench.
- **Kept:** a tab, restore across reload (custom editor or `WebviewPanelSerializer`), editor/title
  buttons keyed on `activeCustomEditorId`/`activeWebviewPanelId`.
- **Prior art for the bridge:** two small projects forward completion, hover and definition from
  the host to a Monaco webview (see below). None is a diff tool. The proposals `customEditorDiffs`
  and `customTextEditorNavigation` show upstream moving toward custom editors as diff and outline
  citizens, still two-way and proposed.

## Prior art

Collected by a second agent; its tags are kept. No review tool was found that shows parent, old and
new at once.

- **Gerrit [V]:** one pair of patch sets at a time, the left selectable as `Base`. Changes that come
  from a rebase between the patch sets are "rebase edits … highlighted with different colors"
  (<https://gerrit-review.googlesource.com/Documentation/user-review-ui.html#patch-sets>); the REST
  diff marks them `due_to_rebase`
  (<https://gerrit-review.googlesource.com/Documentation/rest-api-changes.html#diff-content>).
- **Phabricator Differential [V]:** diff of diffs picked from a history table; lighter red/green
  marks "changes coming from rebase: they are part of the diff but they were not added or removed
  by the author" (`src/docs/user/userguide/differential_faq.diviner`,
  <https://github.com/phacility/phabricator>).
- **Reviewable [V]:** matches commits across a rebase, collapses "changes between the old and new
  base", marks lines that changed in the base only; two panes
  (<https://docs.reviewable.io/files.html>).
- **GitHub:** the force-push link shows "a two dot comparison between the two commits" **[V]**
  (<https://github.blog/changelog/2018-11-15-force-push-timeline-event/>), which includes what the
  base brought in **[I]**. "Changes since your last review": no official doc found **[?]**.
- **GitLab [V]:** versions per push, any two compared; two panes
  (<https://docs.gitlab.com/user/project/merge_requests/versions/>).
- **`git range-diff` [V]:** a textual diff of the two patches (<https://git-scm.com/docs/git-range-diff>).
  **Jujutsu [V]:** `jj interdiff` "works by rebasing A onto B's parent(s) … and comparing" — the
  same thing `sinceReviewed` in `src/review/state.ts` does.
  `akashagarwal7/vscode-git-range-diff` renders range-diff in a webview and opens plain
  `vscode.diff` for old vs new **[V]**.
- **Desktop tools with three panes:** Meld compares "two or three text files side-by-side" and
  diffs both outer files against the middle one (`meld/matchers/diffutil.py`) **[V]** — with
  `parent | old | new` that is this chain, and it is the same shape as the merge editor with the
  base in the centre. Araxis Merge: the same, ancestor in the centre **[V]**. KDiff3: base on the
  left **[V]**. JetBrains: "Switch to Three-Side Viewer" in the file compare **[V]**
  (<https://www.jetbrains.com/help/idea/comparing-files-and-folders.html>), pane semantics not
  documented **[?]**. Beyond Compare, Kaleidoscope, Sublime Merge: **[?]**.
- **VS Code extensions:**
  - `zawys/vscode-as-git-mergetool` (archived) **[V]**: `vscode.setEditorLayout` + one `vscode.diff`
    per group; scroll sync from `onDidChangeTextEditorVisibleRanges` through its own line map to
    `revealRange`, with decaying ignore counters against echoes, fudge constants, no horizontal
    sync, a 500 ms focus workaround, and a README note that editors "seem to be recreated … and
    then there is no reliable way to find out who the editor belongs to".
  - `moshfeu/vscode-diff-merge` **[V]**: Monaco `createDiffEditor` in a webview, two panes; README:
    "(almost) not needed anymore" since the merge editor; theme mismatch listed as a known issue.
  - `_open.mergeEditor` callers **[V]**: GitLens (`src/system/-webview/vscode/editors.ts`),
    `Christoph-D/jjx`, `brychanrobot/jj-view`, `marcellourbani/vscode_abap_remote_fs`,
    `playcanvas/vscode-extension` — all for merging into a writable output. None uses it as a
    read-only compare.
  - Monaco webview with host language features **[V]**: `Jean-Tinland/vscode-extension-wanderer`
    (`extension/src/services/languageProxy.ts`), `noelkim12/risuai-workbench`
    (`mainEditorLspBridge.ts`).
  - No Marketplace extension offering a generic three-file compare was found **[I]** (one search).

## 7. Upstream

- A three-column compare editor: declined in effect (#201472, #155327 closed as out of scope).
- A merge editor API: asked for since 2022 (#153213, proposal labelled, no milestone) and again in
  2025 (#252521, Backlog, no reply). `TabInputTextMerge` has been a proposal the whole time.
- A contribution would have to be a "compare" mode of the merge editor (no result, no accept
  actions, a title) plus an open option for the layout. The code is close to it — the layouts and
  alignment exist — but nothing read suggests the maintainers want it, and an extension could not
  use it before it were both merged and made API. A fork is not worth considering for one view.

## Recommendation

Ranked by what they give for what they cost.

1. **Keep two panes; mark the commit's own lines.** In today's *since viewed* diff (`showSince`),
   paint on both sides the lines the commit itself changed against its parent (git already gives
   them: `parent..base` on the left, `parent..commit` on the right), with a gutter mark and
   overview ruler color, and a hover or `after` note where the commit deleted lines. Stable API,
   the decorator exists, every first-class property of the diff editor is kept, the right side
   stays editable. It does not show the parent's text. *Experiment:* one decoration type on the
   left pane from `git diff -U0 parent base`; half a day.
2. **The merge editor as a three-pane compare**, as an opt-in view beside 1, the way
   `conflicts.openIn` already offers it. Try layout A (columns, result = old) first: it is the only
   route to three aligned real editors. *Experiment* (an hour, the plumbing is in `merge`): call
   `_open.mergeEditor` with `{ base: old, input1: parent, input2: new, output: old′ }`, run
   `merge.columnLayout`, and note: is it painted as expected; what the title, the conflict counter
   and the close question say; whether the middle pane is read-only; whether `save()` on open
   reaches our file system; `visibleTextEditors` and `setDecorations`; hover in each pane; what a
   reload restores. Then the same for layout B with `merge.showBaseCenter`. Decide on what is seen.
   Standing risk: an internal command, and the user's merge layout preference is changed.
3. **Two diff editors, narrow inline + wide side by side**, if 2 turns out unusable: stable, real,
   editable, unaligned. *Experiment:* `vscode.setEditorLayout` with a 1:2 split, `vscode.diff` into
   each column, `workbench.action.toggleLockedScrolling`; look at how far it drifts on a real
   amended commit.

Not recommended: padded plain editors (4) unless 2 and 3 both fail — it is the only stable way to
exact alignment but distorts the documents; the Monaco webview (5), which is the most work for the
least "first class".

## Open questions

- Does layout A paint a result that equals the base the way the reading of the source predicts, and
  do one-sided changes count toward the close question? (experiment 2)
- Are merge editor panes in `window.visibleTextEditors`, and do `setDecorations` and the forwarded
  hovers work there? (experiment 2; inferred yes)
- Can the base and the result be the same URI?
- Does stable VS Code honor `enable-proposed-api` in `argv.json` for an installed VSIX? It decides
  whether `documentDiff`, `tabInputTextMerge` and `editorInsets` are usable in practice.
- Which release added locked scrolling, and so whether `^1.100.0` has it (not found in the 1.86 or
  1.87 notes; the source is there today).
- Does an `after` attachment with a height make a line taller? (inferred no)
- Whether other three-pane compare requests exist in the tracker beyond those read (search was
  rate-limited), and the GitHub "changes since last review" behaviour after a rebase.
