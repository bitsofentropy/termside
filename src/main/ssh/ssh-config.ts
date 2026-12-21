import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** What the configuration depends on besides the file itself. */
export interface ConfigEnv {
  home: string
  username: string
}

export interface ResolvedHost {
  host: string
  port: number
  username: string
  identityFiles: string[]
  /** In the order in which the connection passes them. */
  proxyJump: string[]
  proxyCommand?: string
  localForwards: string[][]
  remoteForwards: string[][]
  dynamicForwards: string[]
}

type Node = { key: string; args: string[] } | { key: 'include'; children: Node[] }

const MAX_DEPTH = 16

/** Splits at spaces, keeps quoted parts together and drops a comment at the end. */
function splitArgs(text: string): string[] {
  const args: string[] = []
  for (const [, quoted, plain] of text.matchAll(/"([^"]*)"|(\S+)/g)) {
    if (plain?.startsWith('#')) break
    args.push(quoted ?? plain ?? '')
  }
  return args
}

function parseLines(text: string, env: ConfigEnv, depth: number): Node[] {
  const nodes: Node[] = []
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*([a-z]\w*)(?:\s*=\s*|\s+)(.*)$/i.exec(line)
    if (!match?.[1]) continue
    const key = match[1].toLowerCase()
    const args = splitArgs(match[2] ?? '')
    if (key !== 'include') nodes.push({ key, args })
    else if (depth < MAX_DEPTH) {
      const children = args
        .flatMap((pattern) => includeFiles(pattern, env))
        .map((path) => readNodes(path, env, depth + 1))
      // Each file starts in the block of the Include line, so they must stay separate.
      nodes.push(...children.map((c): Node => ({ key: 'include', children: c })))
    }
  }
  return nodes
}

function includeFiles(pattern: string, { home }: ConfigEnv): string[] {
  const expanded = pattern.replace(/^~(?=[/\\])/, home)
  const absolute = /^([/\\]|[a-z]:)/i.test(expanded) ? expanded : join(home, '.ssh', expanded)
  return globSync(absolute.replaceAll('\\', '/')).toSorted()
}

function readNodes(path: string, env: ConfigEnv, depth: number): Node[] {
  try {
    return parseLines(readFileSync(path, 'utf8'), env, depth)
  } catch (error) {
    if (depth === 0) throw error
    return [] // OpenSSH ignores unreadable includes, too
  }
}

function matchesPattern(pattern: string, value: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
  return new RegExp(`^${source}$`, 'i').test(value)
}

/** At least one pattern has to match and none of the negated ones. */
function matchesList(patterns: string[], value: string): boolean {
  let matched = false
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      if (matchesPattern(pattern.slice(1), value)) return false
    } else matched ||= matchesPattern(pattern, value)
  }
  return matched
}

export class SshConfig {
  private constructor(
    private readonly nodes: Node[],
    private readonly env: ConfigEnv,
  ) {}

  static read(path: string, env: ConfigEnv): SshConfig {
    return new SshConfig(readNodes(path, env, 0), env)
  }

  static parse(text: string, env: ConfigEnv): SshConfig {
    return new SshConfig(parseLines(text, env, 0), env)
  }

  /** All hosts that are listed by name, so not those that only match a wildcard. */
  aliases(): string[] {
    const found = new Set<string>()
    const walk = (nodes: Node[]) => {
      for (const node of nodes) {
        if ('children' in node) walk(node.children)
        else if (node.key === 'host') {
          for (const name of node.args) if (!/[*?!]/.test(name)) found.add(name)
        }
      }
    }
    walk(this.nodes)
    return [...found]
  }

  /** Whether there are Match blocks with conditions that are not evaluated here. */
  hasUnsupportedMatch(nodes = this.nodes): boolean {
    return nodes.some((node) =>
      'children' in node
        ? this.hasUnsupportedMatch(node.children)
        : node.key === 'match' && this.matchBlock(node.args, '', '') === undefined,
    )
  }

  /** `undefined` means that a condition is not supported. */
  private matchBlock(args: string[], alias: string, host: string): boolean | undefined {
    let result = true
    for (let i = 0; i < args.length; i++) {
      const word = args[i] ?? ''
      const negated = word.startsWith('!')
      const name = word.slice(negated ? 1 : 0).toLowerCase()
      if (name === 'all') continue
      const subject = { host, originalhost: alias, localuser: this.env.username }[name]
      if (subject === undefined) return undefined
      if (matchesList((args[++i] ?? '').split(','), subject) === negated) result = false
    }
    return result
  }

  resolve(alias: string): ResolvedHost {
    // As in OpenSSH, the first value wins, except for options that can be repeated.
    const single = new Map<string, string[]>()
    const repeated: Record<string, string[][]> = {
      identityfile: [],
      localforward: [],
      remoteforward: [],
      dynamicforward: [],
    }
    const hostName = () =>
      (single.get('hostname')?.[0] ?? alias).replace(/%[h%]/g, (x) => (x === '%h' ? alias : '%'))

    const walk = (nodes: Node[], parent: boolean) => {
      let active = parent
      for (const node of nodes) {
        if ('children' in node) walk(node.children, active)
        else if (node.key === 'host') active = parent && matchesList(node.args, alias)
        else if (node.key === 'match') active = parent && !!this.matchBlock(node.args, alias, hostName())
        else if (!active || node.args.length === 0) continue
        else if (repeated[node.key]) repeated[node.key]?.push(node.args)
        // ProxyJump and ProxyCommand exclude each other. Whichever comes first counts.
        else if (node.key === 'proxyjump' || node.key === 'proxycommand') {
          if (!single.has('proxyjump') && !single.has('proxycommand')) single.set(node.key, node.args)
        } else if (!single.has(node.key)) single.set(node.key, node.args)
      }
    }
    walk(this.nodes, true)

    const host = hostName()
    const username = single.get('user')?.[0] ?? this.env.username
    const command = single.get('proxycommand')?.join(' ')
    const jump = single.get('proxyjump')?.[0]
    // The way to do it before ProxyJump existed
    const viaSsh =
      command &&
      /^(?:\S*\/)?ssh(?:\.exe)?\s+(?:-q\s+)?(?:-W\s+\[?%h\]?:%p\s+(\S+)|(\S+)\s+-W\s+\[?%h\]?:%p)$/.exec(
        command,
      )
    const jumps = viaSsh ? (viaSsh[1] ?? viaSsh[2]) : jump

    const tokens: Record<string, string> = {
      '%%': '%',
      '%d': this.env.home,
      '%h': host,
      '%n': alias,
      '%r': username,
      '%u': this.env.username,
    }
    return {
      host,
      port: Number(single.get('port')?.[0] ?? 22),
      username,
      identityFiles: (repeated.identityfile ?? [])
        .map(([path = '']) => path)
        .filter((path) => path.toLowerCase() !== 'none')
        .map((path) =>
          path.replace(/^~(?=[/\\])/, this.env.home).replace(/%[%dhnru]/g, (token) => tokens[token] ?? token),
        ),
      proxyJump: jumps && jumps.toLowerCase() !== 'none' ? jumps.split(',').filter(Boolean) : [],
      proxyCommand: viaSsh || command?.toLowerCase() === 'none' ? undefined : command,
      localForwards: repeated.localforward ?? [],
      remoteForwards: repeated.remoteforward ?? [],
      dynamicForwards: (repeated.dynamicforward ?? []).map(([listen = '']) => listen),
    }
  }
}
