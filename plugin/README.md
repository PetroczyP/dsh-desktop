# @onetest/dsh-desktop-pane

Chat-side support for [dsh-desktop](https://github.com/onetest-ai/dsh-desktop).

That app runs the DeepSeek Harness Web UI beside columns of its own — a file tree, a browser, and an editor. **Add to Chat** in the tree's context menu hands a file or folder to the harness page; this plugin is the half that puts its path in the message box.

## What it does

Two things, neither of them visible. It contributes no UI: the desktop app draws its own controls on its own rail, and a second set of buttons in the harness's sidebar was two places to toggle one thing.

**Tells that app which project you are working in.** The harness's session list knows which session is open and what directory it works in; this reports that directory whenever it changes, so the desktop app's file tree follows you between workspaces. Nothing on disk moves when you switch to an existing session, so without this the app has nothing to notice.

**Puts a path in the message box.** `Add to Chat` in the tree's context menu hands over a file or folder; this appends its path to what you are typing.

Outside the desktop app it does nothing at all — the bridge it listens to is something that app's preload puts on the page, and it is absent everywhere else.

## How it works

Both halves read things the harness has changed between releases, so each knows more than one shape of them and the same build serves whichever harness the app is pointed at.

**The message box.** Since harness 0.3 it is a rich-text editor — a `contenteditable` element the harness marks `data-composer-input`. The editor keeps its own document and redraws the element from it, so text set on the DOM never reaches the draft; the path is inserted as typing instead (`insertText`, which the editor receives as a `beforeinput` event and turns into an edit of its own, undoable like any other). In harness 0.2 and earlier the box is a React-controlled `<textarea>`, written through the prototype's setter with an `input` event dispatched. Either way the box is found by the harness's own marker or by role, never by class name: the harness's class names are generated and change between builds.

**The open session.** Since harness 0.3 the session list is a catalog only, and the open session is the one its conversation view is holding — the row that lists `mainView` under `retainedBy`. Earlier harnesses named it outright, as the list's `current`.

## Install

Nothing to do: the plugin ships inside the desktop app. `npm run build` there builds this directory and puts the result in the package, and the app copies it into `$DSH_HOME` at launch — the same place a registry install would land, so the harness loads it like any other plugin. It is not published to a registry, and `"private": true` keeps it that way; a fix here reaches users with the app that needs it.

## Development

```sh
npm install
npm test            # unit tests, in jsdom
npm run typecheck
npm run build       # lib/index.js and lib/client.js
```

The unit tests run against stand-ins for the harness page. What breaks this plugin is the real page changing, which they cannot see — the app's packaged smoke test (`npm run test:smoke`, in the repository root) drives both halves inside a real harness and is the test to run after a harness update.

## What it is not

It does not read your files, reach any panel's contents, or talk to the agent. It receives one path at a time, and only when you ask for it.
