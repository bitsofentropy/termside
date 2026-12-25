/**
 * Signs the draft of a release with a security key, see docs/releasing.md.
 *
 *   npm run sign -- v1.2.3 [path of the key]
 *
 * Needs `gh` (signed in) and an OpenSSH that supports security keys. SSH_KEYGEN=<path> selects another one.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseChecksums, SIGNATURE_NAMESPACE, verifySignature } from '../src/main/signature.ts'

const REPOSITORY = 'bitsofentropy/termside'
const SUMS = 'SHA256SUMS.txt'

process.on('uncaughtException', (error) => {
  console.error(`✗ ${error.message}`)
  process.exit(1)
})

const [tag = '', key = join(homedir(), '.ssh', 'termside-release')] = process.argv.slice(2)

const fail = (message: string): never => {
  throw new Error(message)
}
const ok = (message: string) => console.log(`✓ ${message}`)
const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 1e8 }).trim()

/** The one of macOS does not support security keys, but the one of Homebrew does. */
const sshKeygen =
  process.env.SSH_KEYGEN ??
  ['/opt/homebrew/opt/openssh/bin/ssh-keygen', '/usr/local/opt/openssh/bin/ssh-keygen'].find(existsSync) ??
  'ssh-keygen'

/** The keys that the apps of a version trust. */
const keysOf = (ref: string): string[] => {
  const file = 'src/main/update-keys.ts'
  if (!run('git', 'ls-tree', '--name-only', ref, file)) return []
  return run('git', 'show', `${ref}:${file}`).match(/sk-ssh-ed25519@openssh\.com [A-Za-z0-9+/=]+/g) ?? []
}

if (!/^v\d+\.\d+\.\d+$/.test(tag)) fail('Usage: npm run sign -- v1.2.3 [path of the key]')
if (!existsSync(key)) fail(`There is no key at ${key}`)

// 1. The source. Git refuses to replace a tag that exists here and was moved on GitHub.
run('git', 'fetch', 'origin', 'main', `refs/tags/${tag}:refs/tags/${tag}`)
const commit = run('git', 'rev-parse', `${tag}^{commit}`)
const { version } = JSON.parse(run('git', 'show', `${commit}:package.json`)) as { version: string }
if (tag !== `v${version}`) fail(`The tag contains version ${version}`)
const previous = run('git', 'describe', '--tags', '--abbrev=0', '--match', 'v*', `${commit}^`)
console.log(`\nChanges from ${previous} to ${tag} (${commit}):\n`)
console.log(run('git', 'log', '--format=  %h %an: %s', `${previous}..${commit}`), '\n')

const dir = mkdtempSync(join(tmpdir(), 'termside-sign-'))
try {
  // 2. The files
  const { isDraft } = JSON.parse(run('gh', 'release', 'view', tag, '-R', REPOSITORY, '--json', 'isDraft'))
  if (!isDraft) fail('The release is already published')
  run('gh', 'release', 'download', tag, '-R', REPOSITORY, '-D', dir)
  const files = readdirSync(dir).filter((name) => name !== SUMS && name !== `${SUMS}.sig`)
  const sums = readFileSync(join(dir, SUMS))
  const checksums = parseChecksums(sums.toString())
  if (files.length === 0 || files.length !== checksums.size) fail(`${SUMS} does not list exactly the files`)
  for (const name of files) {
    const actual = createHash('sha256')
      .update(readFileSync(join(dir, name)))
      .digest('hex')
    if (!name.startsWith(`Termside-${version}-`)) fail(`${name} does not belong to this version`)
    if (checksums.get(name) !== actual) fail(`The checksum of ${name} is wrong`)
  }
  ok(`${files.length} files have the right checksums`)

  // 3. Their origin: the workflow of this repository built them from exactly this commit.
  const origin = ['--signer-workflow', `${REPOSITORY}/.github/workflows/release.yml`]
  for (const name of files) {
    const source = ['--source-digest', commit, '--source-ref', `refs/tags/${tag}`]
    run('gh', 'attestation', 'verify', join(dir, name), '-R', REPOSITORY, ...origin, ...source)
  }
  ok('GitHub Actions built them from this commit')

  // 4. The signature
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await prompt.question(`\nAre these your changes? Type ${tag} to sign: `)
  prompt.close()
  if (answer.trim() !== tag) fail('Not signed')
  rmSync(join(dir, `${SUMS}.sig`), { force: true })
  execFileSync(sshKeygen, ['-Y', 'sign', '-f', key, '-n', SIGNATURE_NAMESPACE, join(dir, SUMS)], {
    stdio: 'inherit',
  })
  const signature = readFileSync(join(dir, `${SUMS}.sig`), 'utf8')
  verifySignature(sums, signature, keysOf(commit))
  // Versions before the first signed one trust no keys and do not check anything.
  const installed = keysOf(previous)
  if (installed.length) verifySignature(sums, signature, installed)
  ok(`Apps of ${installed.length ? `${previous} and ` : ''}${tag} accept the signature`)

  run('gh', 'release', 'upload', tag, join(dir, `${SUMS}.sig`), '-R', REPOSITORY, '--clobber')
  ok('The signature is part of the draft. You can publish it now.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
