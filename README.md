<p align="center"><img src="build/icon.png" width="112" alt="" /></p>

<h1 align="center">Termside</h1>

<p align="center">A modern, open-source SSH workspace for Windows, macOS and Linux.<br />
Terminals, files, an editor and live server stats, side by side.</p>

![Termside with an editor and a terminal next to each other](docs/workspace.png)

Termside is an alternative to all-in-one SSH tools such as MobaXterm. It runs on every desktop
platform, and nothing has to be installed on your servers.

> [!NOTE]
> Termside is young. It works, but expect rough edges, and please report them.

## Features

- **Tabs and splits** – open as many connections as you like and drag tabs to any edge to see
  them next to each other.
- **Files that follow your shell** – the sidebar always shows the directory your terminal is in
  and updates when something changes on the server.
- **Built-in editor** – double-click a config file, edit it, press <kbd>Ctrl</kbd>+<kbd>S</kbd>.
  With syntax highlighting, a warning if somebody else changed the file, and `sudo` for files
  that belong to root.
- **Drag and drop** – drop files and folders into the tree or a terminal to upload them, drag them
  out to download them, or drag them to another folder to move them.
- **Port forwarding** – local, remote and SOCKS5, started automatically with the connection.
- **Live server stats** – CPU, RAM, disk, network and uptime of the active server in the status bar.
- **Restored workspace** – tabs, splits and open files come back after a restart. Hidden tabs connect
  when you open them.
- **Local terminals** – a shell on your own computer, with the same file tree, editor and stats.
- **Remote desktops** – RDP and VNC in the same tabs and splits, also through an SSH jump host. With RDP,
  you can copy and paste texts, pictures and files in both directions, with VNC texts.
- **Import** – takes over the hosts of your `~/.ssh/config`, including jump hosts and port forwards.
- **Connections** – groups, colors, search, quick connect, passwords, private keys, SSH agent,
  two-factor prompts and jump hosts.
- **New versions** – Termside tells you at startup when there is one. On Windows and macOS it installs it
  with two clicks.
- **Dark and light theme**, and your own skins with other colors and fonts, which can be shared as files. English and German.

![Saved connections](docs/connections.png)

## Install

Download the file for your system from the
[latest release](https://github.com/bitsofentropy/termside/releases/latest):

| System | File |
| --- | --- |
| Windows 10 and 11 | `…-win-setup.exe`, or `…-win-x64.exe` to run it without installation |
| macOS, Apple silicon | `…-mac-arm64.dmg` |
| macOS, Intel | `…-mac-x64.dmg` |
| Debian, Ubuntu | `…-linux-amd64.deb` |
| Other Linux distributions | `…-linux-x86_64.AppImage` |

The installers are not signed with a paid certificate, so your system warns you the first time:

- **Windows:** choose _More info_ → _Run anyway_.
- **macOS:** open Termside once, then choose _Open Anyway_ in _System Settings → Privacy & Security_.

Later versions can be installed from within the app on Windows and macOS. On Linux, with the portable
`…-win-x64.exe`, or if your account may not replace the app, Termside links to the download.

`SHA256SUMS.txt` in every release lets you check your download.

### From source

You need [Node.js](https://nodejs.org) 22.18 or newer. Linux also needs a C++ compiler, `make` and
Python for the local terminals:

```bash
git clone https://github.com/bitsofentropy/termside.git
cd termside
npm install
npx install-electron
npm run dev
```

`npm run pack` builds the installers for your platform in `dist/`.

## Shortcuts

Plain <kbd>Ctrl</kbd> shortcuts belong to your shell. On macOS, use <kbd>⌘</kbd> instead of
<kbd>Ctrl</kbd>+<kbd>Shift</kbd>, and also for the text size.

| Shortcut | Action |
| --- | --- |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> | New connection |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> | Local terminal |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> | New tab on the same server |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> / <kbd>E</kbd> | Split right / down |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>W</kbd> | Close tab |
| <kbd>Ctrl</kbd>+<kbd>Tab</kbd> | Next tab |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> / <kbd>V</kbd> | Copy / paste |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> | Find in terminal |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> | Toggle sidebar |
| <kbd>Ctrl</kbd>+<kbd>+</kbd> / <kbd>-</kbd> | Larger / smaller text in terminals and editor |

## Good to know

- **Server stats and directory tracking** read `/proc` and therefore need Linux on the server. On
  other systems the sidebar follows shells that report their directory (OSC 7).
- **After `sudo -i` or `su`** the sidebar stays where it was, because your user may not see where
  the root shell is. Shells that send OSC 7 are followed there, too.
- **Forwarded ports** can only be reached from the same machine unless you listen on another address
  than `127.0.0.1`. With several tabs on one server, one of them holds the ports and the next one
  takes over when it is closed.
- **Restored tabs** are new connections. Running programs and the previous output do not come back, use
  `tmux` or `screen` on the server for that.
- **Local terminals** start your default shell. On Windows, choose between PowerShell, the Command
  Prompt and your WSL distributions, and set the default one in the settings. PowerShell and the
  Command Prompt report their folder through the prompt. The file tree does not follow them to network
  paths such as `\\server\share`, or if you replace the prompt by hand.
- **Administrator rights on Windows:** Windows asks for permission for every such tab. Only the shell
  gets these rights. The file tree and the editor keep those of your account.
- **WSL** tabs work like a connection to a server: files, permissions, links and usage are those of the
  distribution.
- **RDP** adapts the resolution to the tab if the server supports it, otherwise the picture is shrunk. Servers
  without Network Level Authentication, such as xrdp, show their own login. Keys are sent by their position, so
  choose your keyboard in the connection if characters are mixed up. Sound, drives and printers are not
  supported, and neither are RD gateways and Kerberos.
- **VNC** supports servers without a password, with a VNC password, with TLS and a certificate (VeNCrypt), and
  macOS with the user of the Mac. Most servers encrypt only the password: use a jump host in networks that you
  do not trust.
- **The clipboard** is shared with a remote desktop while it has the focus, so its server can read what you
  copied, including files. Files that you copy on an RDP server are downloaded at once up to 50 MB, and after a
  click if they are larger. They stay in a temporary folder until you quit Termside. xrdp does not
  accept folders and pictures from your computer.
- **Importing `~/.ssh/config`** copies the hosts once, later changes are not followed. `Include`,
  wildcards and `Match host` work as in OpenSSH. `ProxyCommand` is not supported, except for the
  common `ssh -W %h:%p jumphost`.
- **Dragging out large files:** the operating system needs the finished file. If the download takes
  longer than you hold the button, Termside tells you when to drag again.

## Security

- Passwords and passphrases are encrypted with the key storage of your system (Keychain, DPAPI,
  Secret Service). If there is none, they are not stored at all.
- Host keys, and the certificates of remote desktops, are checked on every connection. Termside warns you if
  one changes. Windows renews its own certificate about every six months, which causes this warning, too.
- Termside connects to your servers and nowhere else, with one exception: at startup it asks GitHub
  for the latest version, which you can turn off in the settings. There is no telemetry.
- Updates are only downloaded when you ask for them, and only installed if they match the checksum that
  GitHub reports for the release.

## Roadmap

Ideas for the next versions. Contributions are welcome!

- Typing into several terminals at once
- Signed builds

## Development

```bash
npm run dev        # start with hot reload
npm run lint       # check code style (npm run format fixes it)
npm run typecheck
npm test           # unit tests, plus integration tests if OpenSSH's sshd is installed (Linux)
npm run test:e2e   # drives the real app against a temporary SSH server (Linux)
```

[CLAUDE.md](CLAUDE.md) describes the architecture, for humans as well as for coding agents.

## License

[MIT](LICENSE)
