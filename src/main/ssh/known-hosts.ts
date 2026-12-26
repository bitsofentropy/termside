import { createHash } from 'node:crypto'
import { JsonFile } from '../store'

interface KnownHost {
  type: string
  key: string
}

export type HostKeyCheck =
  | { state: 'trusted' }
  | { state: 'unknown' | 'changed'; type: string; fingerprint: string; previous?: string }

/** The usual notation for certificates, as shown by browsers and Windows. */
function certificateFingerprint(certificate: Buffer): string {
  const hex = createHash('sha256').update(certificate).digest('hex').toUpperCase()
  return `SHA-256 ${hex.match(/../g)?.join(':')}`
}

const CERTIFICATE = 'X.509'

const describe = ({ type, key }: KnownHost) => {
  const data = Buffer.from(key, 'base64')
  return type === CERTIFICATE ? certificateFingerprint(data) : fingerprint(data)
}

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

  private entry(key: Buffer, certificate: boolean): KnownHost {
    return { type: certificate ? CERTIFICATE : keyType(key), key: key.toString('base64') }
  }

  /** Servers for remote desktops have a certificate instead of an SSH key. */
  check(host: string, port: number, key: Buffer, certificate = false): HostKeyCheck {
    const known = this.file.value[`[${host}]:${port}`]
    const offered = this.entry(key, certificate)
    if (known?.key === offered.key) return { state: 'trusted' }
    return {
      state: known ? 'changed' : 'unknown',
      type: offered.type,
      fingerprint: describe(offered),
      previous: known && describe(known),
    }
  }

  trust(host: string, port: number, key: Buffer, certificate = false): void {
    this.file.value[`[${host}]:${port}`] = this.entry(key, certificate)
    this.file.save()
  }
}
