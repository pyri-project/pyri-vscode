# PyRI for VS Code

A VS Code extension that brings the PyRI WebUI into VS Code: one shared PyRI runtime runs in the VS Code extension
host, procedures open in VS Code's editors, lists become native side-bar trees, and the other PyRI panels show in
editor tabs. The PyRI panels themselves (Python + Vue components, including plugins) run unchanged.

Status: working prototype, tested end to end in VS Code against the PyRI services and the mini training simulator.
No `.vsix` package yet; the extension runs from this folder.

## Features

- A PyRI activity-bar container with native **Procedures**, **User Modules**, **Globals**, **Devices** and
  **Panels** trees. Procedures has New, Run, Copy, Rename, Delete and Stop All, and lists the user modules'
  procedures too (Run, and Open goes to their `def`); User Modules has New, Copy, Rename and Delete; Globals has Edit
  Value, Rename, Import and Export; Devices shows status icons and state flags, updated every second.
- **PyRI procedures open in a normal text editor** (`pyri:/procedures/<name>.py`), with Run and Stop All in the
  editor title. Saving writes to the variable storage. Sandbox functions get completion, hover and signature help.
- **Blockly procedures open in a VS Code Blockly editor** (`pyri:/procedures/<name>.blockly`, a custom text editor
  with PyRI's blocks and toolbox from the server). Dirty state, Save, Revert and Undo are VS Code's own; Run saves
  first. The stored Blockly JSON is the same as the WebUI's.
- **User modules open as Python files** (`pyri:/user_modules/<name>.py`). A user module is a Python file in the
  variable storage (device `user_module`, tag `user_module:python`) that the sandbox loads for each run: unrestricted
  Python, with `@sandbox_function` and `@procedure` functions (`from pyri.user_module import ...`), importing the
  other modules with `from pyri_user_modules import other`. Its `@procedure` functions run as `module.name` (Run in
  the Procedures tree, or Run in the module's editor title, which saves the modules first). Names are lowercase
  letters, digits and `_`, starting with a letter and not ending with `_`. VS Code is the only editor of user modules;
  the WebUI lists and runs their procedures.
- **User module load errors are Problems**: the sandbox's `getf_user_module_diagnostics` (a module that fails to
  load, or a name conflict) shows on the module's file, on the line of its traceback frame
  (`File "<user_module name>", line N`), refreshed after every change to a module or procedure.
- **Pylance for user modules**: the extension writes Python stubs to its global storage (`python-stubs/`:
  `pyri/user_module/__init__.pyi`, the API from the server's pyri-common, and `pyri_user_modules/<name>.py` for each
  module). With Pylance installed and the setting `pyri.pylance` turned on (it is off by default: the
  extension changes no VS Code settings unless asked), it adds that folder to
  `python.analysis.extraPaths` and sets `python.analysis.supportAllPythonDocuments` (Pylance analyzes only `file:`
  documents otherwise), in the workspace settings, or the user settings without a workspace.
- **Globals open as JSON in a normal editor** (`pyri:/globals/<name>.json`). Saving sets the value (string and
  numeric types).
- **Image globals open in an image editor** (`pyri:/globals/<name>.png` or `.jpg`, a custom editor running
  pyri-vision's TOAST UI Image Editor in the webview): crop, flip, rotate, resize, draw, shapes, icons, text, masks
  and filters. Ctrl+S saves the image back to the global (PNG or JPEG, as the URI says; the data header is kept),
  Save As writes a file, and Revert and hot exit work as for other editors (undo is the editor's own toolbar
  undo, not VS Code's). Edit on an image global in the
  Globals tree opens it, and so do pyri-vision's edit and new image dialogs in the mirrored panels. The tree shows
  an image as its size and format, not its bytes.
- **Globals import and export files**: Export from the Globals title bar (all globals) or a global's or bundle's
  menu (the selected ones; select several with Ctrl/Shift), Import from the title bar. Formats come from the
  variable storage's format plugins: Robot Raconteur JSON (numbers as JSON, or exact as `$b64value`), txt and csv
  (these ask for the type), and any a plugin adds. Import checks the file first, asks for the name (one global) and
  whether to replace globals that exist, and shows what it will do before it changes anything. Files from other
  Robot Raconteur programs import too: plain JSON asks for the type, a map of values asks whether to make one global
  per entry, and a file without PyRI's details asks for the documentation, tags, persistence and protection. The WebUI Globals
  panel's Import and Export buttons work too, through VS Code's file dialogs.
- **Changes made anywhere show up**: the Procedures and Globals trees, and open procedure and global editors, follow
  changes made in the WebUI, by scripts or procedures, or by another VS Code. An open editor without unsaved edits
  reloads; one with unsaved edits refuses to save over the newer version (VS Code's "file is newer" conflict).
- **Renaming** a procedure or global (from the tree, or as a file) keeps it the same variable (the variable storage's
  `rename_variable`), and open editors follow it. Copying or renaming a procedure renames its function too, since the
  sandbox runs the function named after the procedure.
- **Where procedures run**: while any procedure runs in the sandbox (started from VS Code, the WebUI, the program or
  elsewhere), the open procedure and user module editors highlight the running line or block and the calling lines,
  the status bar shows where it is, and an error's line becomes a Problem.
- **The PyRI debugger** (debug type `pyri`, **PyRI: Attach Debugger**): VS Code's debugger attached to the sandbox, for
  procedures, stored user modules and Blockly procedures (right-click a block: Add Breakpoint). Breakpoints, Step
  Over, Into and Out, Pause, the call stack, variables (Blockly frames by their Blockly names), and the Uncaught and
  Raised Exceptions filters. Breakpoints apply only while it is attached; pausing never holds robot motion. Needs a
  sandbox on Python 3.12+. See pyri-core's `doc/procedure_debugging.md`, which also shows how to debug plugins with
  the Python debugger (debugpy) at the same time.
- Procedure output goes to the **PyRI Output channel**, with a notification when a run completes. The status bar
  shows the connection and has a Stop All button.
- The other PyRI panels (Welcome, Jogging, Main program, Cameras, camera viewers, and the Devices, Procedures,
  Globals and Output panels for comparison) open as **editor tabs** showing the PyRI components themselves: jogging,
  the program editor and the plugins' panels work as in the browser. Dialogs show in the tab they were opened from.
  No panel tabs open at startup: open one from the Panels tree or **PyRI: Show Panel**.
- **Camera viewers** show the live camera, in one of two modes (setting `pyri.cameraView`): `mjpeg` (default) or
  `pixijs` (PyRI's own PixiJS image view).
- The panels follow VS Code's **font size and color theme** (dark, light or high contrast).

Settings: `pyri.serverUrl` (default `http://localhost:8000/`, a pyri-webui-server), `pyri.cameraView`
(`mjpeg` or `pixijs`; takes effect when the window reloads) and `pyri.pylance` (see above).

## How it works

- **One shared runtime** (`runtime/pyri_runtime.mjs`): Pyodide, plus Vue 2, BootstrapVue and bootstrap-table running
  in a jsdom window, in the extension host. It does the job of pyri-webui-server's page and `webui_bootstrap.js`:
  it gets `/config` and the browser wheels from the server and starts the WebUI. Every tab and native view uses this
  one runtime and its Robot Raconteur connections.
- **The WebUI for VS Code** (`runtime/python/pyri_vscode_host/webui_browser.py`): `VSCodeWebUIBrowser`, a subclass
  of `pyri.webui_browser.PyriWebUIBrowser` (in pyri-core's pyri-webui-browser) that overrides only its overridable
  methods:
  - `create_js_loader`: a JavaScript loader for jsdom (`js_loader.py`): scripts are fetched and run with
    `window.eval`, stylesheets are collected for the tabs, and Golden Layout's ES module is skipped
  - `register_layout_component`: the layout (`layout.py`), a Vue component with Golden Layout's API that puts each
    panel in its own element, and tells the extension about panels added and selected
  - `open_procedure`: procedures open in VS Code's editors instead of the WebUI's editor panels
  - `hide_loading_screen`, `show_error` and `install_page_guards`: no loading screen, errors go to VS Code (Output
    channel, notification and status bar), and there's no page to leave

  The runtime also provides `window.PyriImageView` (`runtime/image_view.mjs`), so the vision plugin's camera viewer
  doesn't load PixiJS (there's no WebGL in jsdom).
- **Server-side DOM rendering** (`runtime/dom_mirror.mjs`, `media/mirror_client.js`): a webview tab mirrors one
  panel's DOM: a snapshot, then incremental changes from a MutationObserver (form state is polled every 250 ms,
  because Vue sets it as properties). Clicks, pointer, input, key and focus events in the tab are replayed on the
  jsdom node. Dialogs and toasts that PyRI adds to `<body>` are mirrored into the tab last interacted with. A hidden
  tab costs nothing: its mirror is rebuilt from a snapshot when it is shown again. The stylesheets are inlined into
  the tabs (`runtime/stylesheets.mjs`), with fonts and images as data URIs.
- **Native UI** (`extension/extension.cjs`): the trees, the `pyri:` file system, commands, status bar, Output channel
  and the sandbox-function language features call `runtime/python/pyri_vscode_host/bridge.py`, a small Python API
  over the running core's service clients (procedures, globals, device states, run and stop, output).
- **Following changes**: `bridge.watch_variable_changes` follows the variable storage's `getf_variable_changes`
  generator (procedures, user modules and globals) and passes the changes to the extension, which refreshes the trees and fires
  the `pyri:` file system's change events. A file's mtime is its variable's `updated_on` (read with
  `getf_variable`, together with the value), so VS Code reloads and detects save conflicts as for files on disk.
  With a variable storage that has no change notifications, the trees poll every 5 seconds instead.
- **Blockly editor** (`extension/blockly_editor.cjs`, `media/blockly_editor.js`): a parallel JavaScript version of
  the WebUI's Blockly editor, with Blockly running in the webview. The WebUI's Blockly panel can't be mirrored: its
  workspace is an `<iframe>` that the Python component drives directly.
- **Image editor** (`extension/image_editor.cjs`, `media/image_editor.js`): tui-image-editor needs a real canvas,
  which jsdom doesn't have, so it runs in the webview rather than in the shared runtime. Its scripts, styles and icon
  sprites come from the WebUI server's `/deps` and are inlined in the webview's HTML. pyri-vision's dialogs open it
  through the `open_image_editor` hook of the core.
- **Camera views**: in `mjpeg` mode, the image view is an `<img>` that streams from a small MJPEG server in the
  extension host (`runtime/mjpeg_server.mjs`, 127.0.0.1); the mirror carries the `<img>` to the tab. In `pixijs`
  mode, the tab runs PyRI's own `pyri_image_view.js` and PixiJS on a placeholder element (`media/image_islands.js`),
  and frames are sent to the tab as webview messages. The tab's content security policy allows `'unsafe-eval'` in
  this mode only (PixiJS generates shader code with `new Function`).
- **Look** (`media/vscode_panel.css`, loaded only in the tabs): the root font size is VS Code's (Bootstrap 4 and
  PyRI's templates size everything in rem), and Bootstrap's colors map to VS Code's theme variables.

## Development

The extension is plain CommonJS and ES modules, with no build step. Its dependencies (`jsdom`, `pyodide`, `ws`) are
in `package.json`; run `npm install` in a node container. Python code in `runtime/python` and `test` is checked by
the same pre-commit hooks as the other PyRI repositories (`pre-commit install` once in the clone).

The tests use a PyRI stack in podman with no network: the mini training simulator (headless), `pyri-core` with all
the services, and `pyri-webui-server` on port 8000. They need the PyRI repositories of `pyri.repos` (in pyri-core)
next to this repository, as in a development workspace.

1. Build the pyri-integration-tests browser image and the WebUI static data directory from the workspace's sources
   (again after changing a browser package): `../pyri-integration-tests/podman/run_tests.sh --browser`
2. `podman/stack.sh start`: the stack in the pod `pyri-vscode-stack` (`stop` and `logs` also work).
3. Tests, each in a container in the pod:
   - `podman/run_vscode_test.sh`: VS Code (stable, under Xvfb) with the extension, running `test/vscode/suite.cjs`
     (each check prints `ok` or `FAIL`). Screenshots and logs go to `/tmp/pyri-vscode-test` (`OUT`). `CAMERA_VIEW=pixijs` tests the other
     camera mode, and `THEME="Default Light Modern"` another color theme. With `DEBUGPY_SANDBOX=1` for both
     `stack.sh start` and this, the stack's sandbox runs under debugpy with the plugin in `test/debugpy_plugin`, and
     the suite also tests VS Code's Python debugger (ms-python.debugpy, in the test image) on it, next to the PyRI
     debugger.
   - `podman/node.sh node test/headless_core.mjs`, `test/bridge.mjs`, `test/camera_mjpeg.mjs`: the runtime, the
     bridge API and the MJPEG stream, in Node without VS Code.
   - `podman/run_mirror_test.sh`: the DOM mirror in Chromium with Playwright, without VS Code.

CI (`.github/workflows/ci.yml`) runs the pre-commit hooks and these tests on pull requests, pushes to main and every
night, with the PyRI repositories' branch of the same name if they have one, otherwise master.

To try it in a desktop VS Code: start a PyRI server on localhost:8000, either your own PyRI or the test stack with
its ports published on 127.0.0.1 (`PUBLISH=1 podman/stack.sh start`), then run
`code --extensionDevelopmentPath=$PWD --user-data-dir=/tmp/pyri-vscode-local`. If VS Code exits at startup with
EMFILE in its logs, raise `fs.inotify.max_user_instances`.

`tools/make_icons.py` makes the icons from the PyRI logo in pyri-webui-server.

## Limits

- All panels share one jsdom viewport size (the active tab's), so a panel in a narrow tab lays out as if it were in
  the active one.
- The MJPEG server listens on 127.0.0.1 in the extension host. Remote VS Code setups (SSH, containers) would need a
  forwarded port; the `pixijs` mode doesn't have that problem.
- VS Code's undo in the Blockly editor reloads the whole workspace (the scroll position is lost). Blockly's own undo
  also works inside the editor, with a separate history.
- Sandbox functions use the extension's own completion, hover and signature help (the list is reloaded after a user
  module changes). Pylance analyzes `pyri:` documents only with `python.analysis.supportAllPythonDocuments` (set by
  `pyri.pylance`); it then also analyzes procedures, where it doesn't know the sandbox functions (undefined names).
  The Pylance part is not covered by the podman tests (no Pylance there).
- In the podman tests, VS Code's window renderer sometimes crashes (code 133) during the "edit, save, reopen" check,
  about 1 run in 4. It's a native crash inside VS Code under Xvfb; rerunning passes.

The prototype's step-by-step findings are in the git history of this repository.
