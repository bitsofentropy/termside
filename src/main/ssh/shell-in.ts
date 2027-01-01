import { hasControls, shellQuote } from '../../shared/shell'

/**
 * Starts the login shell of the user in $1, or in the home folder if that is not possible anymore.
 * Not every shell knows -l (old versions of dash do not), so the less common ones are tried first,
 * without the profile of the user.
 */
const SCRIPT = [
  'cd -- "$1" 2>/dev/null',
  '[ -n "$SHELL" ] || SHELL=/bin/sh',
  'case $SHELL in */bash|*/zsh|*/fish|*/ksh|*/ash|*/tcsh|*/csh) exec "$SHELL" -l;; esac',
  'HOME=/nonexistent "$SHELL" -l -c : </dev/null >/dev/null 2>&1 && exec "$SHELL" -l',
  'exec "$SHELL"',
].join('; ')

/** The command that opens a shell in a folder, for any login shell. The path comes from the server. */
export const shellInCommand = (dir: string): string | undefined =>
  dir.startsWith('/') && !hasControls(dir)
    ? `exec /bin/sh -c ${shellQuote(SCRIPT)} sh ${shellQuote(dir)}`
    : undefined
