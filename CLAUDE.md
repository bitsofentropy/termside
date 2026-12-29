# Termside

Open-source SSH workspace for Windows, macOS and Linux: terminals in tabs and splits, a file tree
that follows the shell, an editor for remote files and server stats. It also opens remote desktops (RDP, VNC).

Stack: Electron, TypeScript, React, Zustand, xterm.js, ssh2, noVNC, IronRDP, CodeMirror 6, Dockview,
electron-vite.

## Commands

- `npm run dev` – start with hot reload (once before: `npx install-electron`)
- `npm run lint`, `npm run format`, `npm run typecheck`
- `npm test` – unit and integration tests. The latter start a real `sshd` and are skipped without
  one (Linux only; needs root or passwordless sudo). Those for RDP need `freerdp3-shadow-x11`, `winpr3-utils`,
  `xvfb` and `xterm`.
- `npm run test:e2e` – builds the app and drives it with Playwright. Without a display, use
  `xvfb-run -a`. `SHOTS=<existing folder>` saves screenshots, `APP=<path>` tests a packaged app.
- `APP=<path> npm run test:smoke` – starts a packaged app and connects to a small built-in server.
  Runs on every platform and before each release.
- `npm run test:update` – after `npm run pack` on Windows or macOS: installs the app and lets it update itself
- `npm run pack` – build installers
- Release: set the version in `package.json`, add it to `CHANGELOG.md`, push the tag `v<version>`. The
  workflow creates a draft release, which is published by hand.

## Structure

- `src/shared` – types and the IPC contract (`ipc.ts`). Start here when adding a call.
- `src/main/ssh` – everything SSH, free of Electron imports so that it can be tested in Node.js
  - `session.ts` – one connection: shell, probe, SFTP, flow control
  - `clients.ts` – the SSH connections behind a tab, jump hosts and the question whether to trust a host
  - `auth.ts` – order of authentication methods and the questions to the user
  - `probe.ts` – shell loop on the server that reports stats and the working directory
  - `remote-fs.ts` – file operations and editing, including sudo
  - `transfers.ts` – uploads and downloads with progress and cancellation
  - `forwards.ts`, `socks.ts` – port forwarding per saved connection, shared by its sessions
  - `ssh-config.ts`, `config-import.ts` – reads OpenSSH configurations and turns hosts into connections
- `src/main/desktop` – remote desktops, also free of Electron imports
  - `desktop.ts` – what RDP and VNC share: the way to the server (also through jump hosts), TLS, passwords
  - `vnc.ts` – signs in to a VNC server, then passes the messages on to noVNC in the renderer
  - `rdp.ts`, `rdp-worker.ts` – runs IronRDP (WebAssembly for browsers) in a worker thread that imitates the
    needed parts of a browser. The renderer only gets pixels and sends mouse and keys.
  - `rdp-clipboard.ts`, `clipboard-sync.ts`, `shared-files.ts` – copy and paste with RDP: when the clipboard may be
    shared, and files in both directions. The renderer only tells whether the desktop has the focus.
  - `xrdp.ts` – corrects messages of xrdp that IronRDP does not understand
- `src/main/host.ts` – what servers and this computer have in common: a terminal, files, commands
- `src/main/local` – local terminals. `shells.ts` finds the shells, `elevated.ts` runs them as
  administrator in a second process, `shell-files.ts` manages the files of WSL with commands.
  `local-files.ts` offers local files like an SFTP channel. So `remote-fs.ts` and `transfers.ts` work
  for all of them.
- `src/main/local/local-network.ts` – network speed; on Windows from one PowerShell for all local terminals
- `src/main/ipc.ts` – connects the SSH code with the renderer; prompts, drag and drop
- `src/main/store.ts` – saved connections and encrypted secrets
- `src/main/updates.ts` – finds newer releases on GitHub, and installs them on Windows and macOS. The names of
  the files in `electron-builder.yml` must stay the same, or installed apps do not find them.
- `src/main/system-clipboard.ts` – texts, pictures and files in the clipboard of this computer
- `src/main/temp.ts` – temporary folders, removed when the app quits
- `src/preload` – minimal bridge, no logic
- `src/renderer/src/lib` – state (`store.ts`, `files.ts`), actions, translations, theme
- `src/renderer/src/components` – UI

## Conventions and design decisions

- **Nothing is installed on servers**, and nothing is typed into the user's shell to track it. The
  working directory comes from `/proc` of the shell process, which is a sibling of the probe. Local
  PowerShells on Windows report it with OSC 7, see `src/main/local/powershell.ts`.
- The probe script must stay POSIX `sh` without single quotes and newlines (it is passed through
  any login shell).
- **Secrets never reach the renderer** and are never stored unencrypted. The renderer only learns
  whether a secret exists.
  This is why VNC logins are done in the main process and why RDP does not run in the renderer.
- A connection without `protocol` is an SSH connection. Remote desktops have neither a terminal nor files, so
  code about those has to check `isDesktop()`.
- Destroy a TLS socket before the socket below it, or Node.js crashes (see `closeStreams`).
- File names from the server are untrusted. Use `safeLocalName` for local paths and `shellQuote`
  for commands. Quotes are not enough for text that is typed into a terminal: refuse it if
  `hasControls` (`src/shared/shell.ts`), and use `cleanPaste` for pasted text.
- Files are saved in place on purpose, to keep owner, mode, ACLs and symlinks.
- IPC errors are returned as values with a `code`; use `call()` in the renderer, which throws them.
- A panel's session id connects terminals, editors, the file tree and the status bar. A connection
  is closed when its last panel is closed.
- The layout of the tabs is saved in the renderer (`lib/workspace.ts`). Restored sessions are `idle` and
  connect when one of their tabs becomes visible, so that a start does not ask for many passwords.
- A local terminal is a session whose profile has `local: true`. WSL has its own files, so code about
  files asks `hasLocalFiles()` instead. Paths use `/` in the whole app, also on
  Windows; only `src/main/local` converts them.
- UI texts live in `lib/i18n.ts` in English and German. Both must always be complete (type-checked).
- Colors come from the CSS variables in `styles.css`. Check changes in the dark and light theme.
  Skins of the user (`lib/skins.ts`) override these variables, and derive most of them from a few colors.
- App shortcuts use Ctrl+Shift (Cmd on macOS), because plain Ctrl belongs to the shell.
  The only exceptions are Ctrl+Tab and Ctrl with plus or minus for the text size.
- Describe Termside as an independent project, or as an alternative to other SSH tools.
