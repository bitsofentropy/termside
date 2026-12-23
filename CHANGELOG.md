# Changelog

## 0.2.0

- Termside tells you at startup when there is a new version. On Windows and macOS it can install it, on
  Linux it links to the download. You can turn this off in the settings. Version 0.1.0 cannot do this
  yet, so please install this version by hand.
- Ctrl (⌘ on macOS) with plus and minus changes the text size in terminals and the editor

## 0.1.0

The first release.

- Terminals in tabs and splits, connected to servers through SSH or running on your computer
- On Windows: PowerShell, Command Prompt (both also as administrator) and WSL distributions
- A file tree that follows the shell, with drag and drop in both directions
- An editor for remote files, with syntax highlighting, conflict detection and `sudo`
- CPU, RAM, disk, network and uptime of the active server in the status bar
- Passwords, private keys, SSH agent, two-factor prompts and jump hosts
- Local, remote and SOCKS5 port forwarding
- Import of `~/.ssh/config`
- Tabs, splits and open files come back after a restart
- Dark and light theme, own skins with colors and fonts (also as files to share), English and German

Known limits: The installers are not signed with a paid certificate, so Windows and macOS show a
warning. The [README](https://github.com/bitsofentropy/termside#install) explains how to open the
app.
