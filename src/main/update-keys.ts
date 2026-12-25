/**
 * The public keys of the security keys that may sign releases, see docs/releasing.md. Installed apps only
 * trust the keys of their own version. So a new key has to be part of a release that an old key signed.
 */
export const UPDATE_KEYS: readonly string[] = []
