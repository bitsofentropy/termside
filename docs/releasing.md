# Releasing

Installed apps only tell about releases, and only install them, if a security key signed the list of
checksums. GitHub never sees the private keys. So a stolen GitHub account is not enough to spread another
program as an update.

## Set up the security keys (once)

You need two security keys with FIDO2 and Ed25519, such as YubiKeys with firmware 5.2.3 or newer. The second
one is the backup: keep it in another place.

1. Install the tools. The OpenSSH of macOS does not support security keys.

   ```bash
   brew install openssh gh ykman
   ```

2. Set a PIN on each device, if it has none yet:

   ```bash
   ykman fido access change-pin
   ```

3. Create a key on each device. Plug in only the one that you are using.

   ```bash
   $(brew --prefix openssh)/bin/ssh-keygen -t ed25519-sk -O resident -O verify-required -O application=ssh:termside -C main -f ~/.ssh/termside-release
   ```

   ```bash
   $(brew --prefix openssh)/bin/ssh-keygen -t ed25519-sk -O resident -O verify-required -O application=ssh:termside -C backup -f ~/.ssh/termside-release-backup
   ```

4. Add the content of both `.pub` files to `src/main/update-keys.ts`. They are not secret.

The files without `.pub` only point to the device and are useless without it. If they are lost,
`ssh-keygen -K` reads them from the device again.

## Release

1. Set the version in `package.json` and add it to `CHANGELOG.md`.
2. Push the tag `v<version>`. The workflow builds and tests the installers and creates a draft.
3. Sign the draft. This checks that GitHub Actions built the files from the commit of the tag, shows the
   changes since the last release, and asks for the PIN and a touch.

   ```bash
   npm run sign -- v1.2.3
   ```

   With the backup key:

   ```bash
   npm run sign -- v1.2.3 ~/.ssh/termside-release-backup
   ```

4. Publish the draft on GitHub. **Never publish it unsigned:** installed apps ignore such a release, and with
   immutable releases the signature cannot be added later.

## Lost or replaced keys

Apps trust the keys that were part of their own version. To replace a key, change `src/main/update-keys.ts`
and sign that release with the remaining old key. Then everyone who installs it trusts the new one. Users who
skip that version need to update by hand, unless later releases are also signed with a key that they know.

If both keys are lost, nobody can update by themselves anymore, and users have to install a new version by hand.
