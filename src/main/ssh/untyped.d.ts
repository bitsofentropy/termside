// Modules without type definitions, as far as `security-key.ts` uses them.

declare module 'bcrypt-pbkdf' {
  const bcrypt: {
    /** Writes to `key`. Returns 0 on success. */
    pbkdf(
      pass: Uint8Array,
      passLength: number,
      salt: Uint8Array,
      saltLength: number,
      key: Uint8Array,
      keyLength: number,
      rounds: number,
    ): number
  }
  export default bcrypt
}

declare module 'ssh2/lib/protocol/utils.js' {
  const utils: { sendPacket(protocol: unknown, packet: Uint8Array): boolean }
  export default utils
}
