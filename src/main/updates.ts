import type { Update } from '../shared/types'

const REPOSITORY = 'bitsofentropy/termside'

/** Drafts and pre-releases are never the "latest" release. */
export const LATEST_RELEASE = `https://api.github.com/repos/${REPOSITORY}/releases/latest`

const parse = (version: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number)

export function isNewer(version: string, current: string): boolean {
  const a = parse(version)
  const b = parse(current)
  if (!a || !b) return false
  const i = a.findIndex((part, index) => part !== b[index])
  return i >= 0 && (a[i] ?? 0) > (b[i] ?? 0)
}

/** Asks GitHub for the latest release. Returns null if it is not newer than this version. */
export async function findUpdate(
  current: string,
  url: string,
  request: (url: string, init: RequestInit) => Promise<Response>,
): Promise<Update | null> {
  const response = await request(url, {
    headers: { accept: 'application/vnd.github+json' },
    credentials: 'omit',
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const { tag_name: tag } = (await response.json()) as { tag_name?: unknown }
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) || !isNewer(tag, current)) return null
  // Built here, so that the answer cannot make the app open any other page.
  return { version: tag.slice(1), url: `https://github.com/${REPOSITORY}/releases/tag/${tag}` }
}
