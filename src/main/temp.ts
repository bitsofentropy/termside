import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const created: string[] = []

/**
 * Creates a temporary folder that only this user can open. Its name is random, because on Linux all
 * users share the parent folder, and somebody else could create a known name first.
 */
export function createTempFolder(): string {
  const path = mkdtempSync(join(tmpdir(), 'termside-'))
  created.push(path)
  return path
}

export function removeTempFolders(): void {
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true })
}
