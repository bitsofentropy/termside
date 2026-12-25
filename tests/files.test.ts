import { beforeEach, expect, test, vi } from 'vitest'
import type { IpcResult } from '../src/shared/ipc'

/** The time and the names of the only folder on the simulated server. */
let folder = { mtime: 0, names: [] as string[] }

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
vi.stubGlobal('window', {
  termside: {
    call: async (channel: string, _id: string, path: string): Promise<IpcResult<unknown>> => {
      if (channel === 'fs:mtimes') return { ok: true, value: [folder.mtime] }
      const entries = folder.names.map((name) => ({ name, path: `${path}/${name}` }))
      return { ok: true, value: { path, mtime: folder.mtime, entries } }
    },
  },
})
// It has to be loaded before the files, as in the app.
await import('../src/renderer/src/lib/store')
const { getTree, navigate, pollChanges } = await import('../src/renderer/src/lib/files')

beforeEach(() => {
  folder = { mtime: 1000, names: ['old'] }
})

const shown = (id: string) => getTree(id).listings['/work']?.entries.map((entry) => entry.name)

test('shows changes on the server', async () => {
  await navigate('first', '/work')
  await pollChanges('first')
  folder = { mtime: 1005, names: ['old', 'new'] }
  await pollChanges('first')
  expect(shown('first')).toEqual(['old', 'new'])
})

test('shows a change in the same second in which the folder was opened', async () => {
  await navigate('second', '/work')
  folder = { mtime: 1000, names: ['old', 'new'] }
  await pollChanges('second')
  expect(shown('second')).toEqual(['old', 'new'])
})
