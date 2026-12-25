import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type Profile, type ProfileSecrets, type SecretsPatch, sameAccount } from '../shared/types'

/** A JSON file that is kept in memory and replaced atomically on every change. */
export class JsonFile<T> {
  value: T

  constructor(
    private readonly path: string,
    fallback: T,
  ) {
    this.value = fallback
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      return // first start
    }
    try {
      this.value = JSON.parse(text)
    } catch {
      // Keep the damaged file for manual recovery instead of overwriting it later.
      renameSync(path, `${path}.damaged-${Date.now()}`)
    }
  }

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const temp = `${this.path}.tmp`
    writeFileSync(temp, JSON.stringify(this.value, null, 2), { mode: 0o600 })
    renameSync(temp, this.path)
  }
}

/** Encrypts secrets with a key that is held by the operating system. */
export interface Vault {
  available(): boolean
  encrypt(text: string): string
  decrypt(data: string): string
}

export class ProfileStore {
  private readonly profiles: JsonFile<Profile[]>
  private readonly secrets: JsonFile<Record<string, ProfileSecrets>>

  constructor(
    dir: string,
    private readonly vault: Vault,
  ) {
    this.profiles = new JsonFile(join(dir, 'connections.json'), [])
    this.secrets = new JsonFile(join(dir, 'secrets.json'), {})
  }

  list(): Profile[] {
    return this.profiles.value.map((p) => ({
      ...p,
      hasPassword: !!this.secrets.value[p.id]?.password,
      hasPassphrase: !!this.secrets.value[p.id]?.passphrase,
    }))
  }

  get(id: string): Profile | undefined {
    return this.profiles.value.find((p) => p.id === id)
  }

  save(profile: Profile, patch: SecretsPatch): void {
    const { hasPassword: _p, hasPassphrase: _q, ...clean } = profile
    const index = this.profiles.value.findIndex((p) => p.id === clean.id)
    const before = this.profiles.value[index]
    // First, so that the old password is never stored together with the new server.
    const moved = before && !sameAccount(before, clean)
    this.patchSecrets(clean.id, moved ? { ...patch, password: patch.password ?? null } : patch)
    if (index >= 0) this.profiles.value[index] = clean
    else this.profiles.value.push(clean)
    this.profiles.save()
  }

  delete(id: string): void {
    // Without the jump host, the same address may be another computer.
    for (const p of this.profiles.value) if (p.jumpHostId === id) this.patchSecrets(p.id, { password: null })
    this.profiles.value = this.profiles.value
      .filter((p) => p.id !== id)
      .map((p) => (p.jumpHostId === id ? { ...p, jumpHostId: undefined } : p))
    this.profiles.save()
    delete this.secrets.value[id]
    this.secrets.save()
  }

  patchSecrets(id: string, patch: SecretsPatch): void {
    const current = { ...this.secrets.value[id] }
    for (const key of ['password', 'passphrase'] as const) {
      const value = patch[key]
      if (value === undefined) continue
      // Never fall back to plain text if the system offers no key storage.
      if (value && this.vault.available()) current[key] = this.vault.encrypt(value)
      else delete current[key]
    }
    this.secrets.value[id] = current
    this.secrets.save()
  }

  /** Whether a password of this profile belongs to the saved connection, which may have changed since. */
  isCurrent(profile: Profile): boolean {
    const saved = this.get(profile.id)
    return !!saved && sameAccount(saved, profile)
  }

  /** Stores a secret that turned out to be correct. */
  remember(profile: Profile, key: keyof ProfileSecrets, value: string): void {
    if (this.isCurrent(profile)) this.patchSecrets(profile.id, { [key]: value })
  }

  secret(profile: Profile, key: keyof ProfileSecrets): string | undefined {
    // A passphrase never leaves this computer, but a password is sent to the server of the profile.
    if (key === 'password' && !this.isCurrent(profile)) return undefined
    const data = this.secrets.value[profile.id]?.[key]
    if (!data) return undefined
    try {
      return this.vault.decrypt(data)
    } catch {
      return undefined // e.g. the profile was copied from another machine
    }
  }
}
