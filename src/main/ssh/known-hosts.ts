import { createHash } from 'node:crypto'
import { JsonFile } from '../store'

interface KnownHost {
  type: string
  key: string
}

export type HostKeyCheck =
  | { state: 'trusted' }
  | { state: 'unknown' | 'changed'; type: string; fingerprint: string; previous?: string }

export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

/** The key blob starts with its length-prefixed algorithm name. */
export function keyType(key: Buffer): string {
  return key.subarray(4, 4 + key.readUInt32BE(0)).toString('ascii')
}

export class KnownHosts {
  private readonly file: JsonFile<Record<string, KnownHost>>

  constructor(path: string) {
    this.file = new JsonFile(path, {})
  }

  check(host: string, port: number, key: Buffer): HostKeyCheck {
    const known = this.file.value[`[${host}]:${port}`]
    if (known?.key === key.toString('base64')) return { state: 'trusted' }
    return {
      state: known ? 'changed' : 'unknown',
      type: keyType(key),
      fingerprint: fingerprint(key),
      previous: known && fingerprint(Buffer.from(known.key, 'base64')),
    }
  }

  trust(host: string, port: number, key: Buffer): void {
    this.file.value[`[${host}]:${port}`] = { type: keyType(key), key: key.toString('base64') }
    this.file.save()
  }
}
