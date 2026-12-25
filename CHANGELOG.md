# Changelog

## Unreleased

- Releases are signed with a security key that is not on GitHub. From this version on, Termside ignores
  updates without a valid signature.
- Questions that a server asks during the login are marked as such and always show the user and host.
  Before, a server could imitate the dialog for the passphrase of a key.
- A saved password is only sent to the server it was saved for. If you change the host, port, user or
  jump host of a connection, Termside removes the password and asks for it again.
- Servers that ask for a one-time password no longer get the saved password instead
- The file tree shows changes that happen in the second in which a folder was opened

## 0.2.1

This version fixes security problems. Please update.

- Paths and folder names with control characters could run commands with "Open in terminal". They are
  refused now.
- Pasted text can no longer end the paste by itself and run commands without Enter
- File names with backslashes are safe on servers that use fish as the login shell
- Files that are dragged out are kept in a folder that other users of the computer cannot replace
- Downloads never overwrite other files ending in `.part`, and get no more rights than on the server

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
