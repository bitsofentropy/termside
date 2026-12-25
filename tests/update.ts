/**
 * Installs the packaged app, lets it update itself, and checks that the new version was started.
 * Needs the installers of `npm run pack`. They play the role of the next version, too.
 *
 *   npm run test:update         (Windows and macOS)
 *   SHOTS=<folder>              additionally saves screenshots
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'
import { TestKey } from './security-key.ts'

const windows = process.platform === 'win32'
assert(windows || process.platform === 'darwin', 'Only Windows and macOS install updates')
const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
const suffix = windows ? 'win-setup.exe' : `mac-${process.arch}.zip`
const installer = join('dist', `Termside-${version}-${suffix}`)
// The native variant also replaces short names such as RUNNER~1, which would not match later.
const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'termside-update-test-')))
const step = (name: string) => console.log(`✓ ${name}`)

// Install
const apps = join(dir, 'Apps')
mkdirSync(apps)
const target = join(apps, windows ? 'Termside' : 'Termside.app')
if (windows) execFileSync(installer, ['/S', '/currentuser', `/D=${target}`], { stdio: 'inherit' })
else execFileSync('ditto', ['-x', '-k', installer, apps])
const executable = join(target, windows ? 'Termside.exe' : 'Contents/MacOS/Termside')
// A file that shows whether the app was replaced
const marker = join(target, windows ? 'LICENSES.chromium.html' : 'Contents/Resources/icon.icns')
const size = statSync(marker).size
writeFileSync(marker, 'old')
step(`installs ${installer}`)

const content = readFileSync(installer)
const name = `Termside-99.0.0-${suffix}`
const sums = `${createHash('sha256').update(content).digest('hex')}  ${name}\n`
const key = new TestKey()
const server = createServer((request, response) => {
  if (request.url === `/${name}`) response.end(content)
  else if (request.url === '/SHA256SUMS.txt') response.end(sums)
  else if (request.url === '/SHA256SUMS.txt.sig') response.end(key.sign(sums))
  else response.end(JSON.stringify({ tag_name: 'v99.0.0', assets: [{ name, size: content.length }] }))
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const { port } = server.address() as { port: number }

/** The processes of the installed app. */
const running = (): number[] => {
  try {
    const output = windows
      ? execFileSync('powershell.exe', [
          '-NoProfile',
          '-Command',
          `Get-Process Termside -ErrorAction SilentlyContinue | ? Path -eq '${executable}' | % Id`,
        ])
      : execFileSync('pgrep', ['-f', executable])
    return output.toString().split(/\s+/).filter(Boolean).map(Number)
  } catch {
    return [] // pgrep fails if there are none
  }
}
const eventually = async (check: () => boolean, what: string) => {
  const end = Date.now() + 120_000
  while (Date.now() < end) {
    if (check()) return
    await new Promise((r) => setTimeout(r, 500))
  }
  assert.fail(`Timed out: ${what}`)
}

const app = await _electron.launch({
  executablePath: executable,
  args: ['--lang=en-US'],
  env: {
    ...process.env,
    TERMSIDE_DATA_DIR: join(dir, 'data'),
    TERMSIDE_UPDATE_URL: `http://127.0.0.1:${port}/latest`,
    TERMSIDE_UPDATE_KEYS: key.line,
  } as Record<string, string>,
})
const page = await app.firstWindow()
const shot = async (label: string) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: join(process.env.SHOTS, `${process.platform}-${label}.png`) })
}
try {
  const update = page.locator('.toast.update')
  await update.getByText('Termside 99.0.0 is available.').waitFor()
  await shot('update')
  await update.getByRole('button', { name: 'Install' }).click()
  await update.getByRole('button', { name: 'Restart now' }).waitFor({ timeout: 120_000 })
  await shot('update-ready')
  step('downloads and checks the update')
  const before = running()
  assert(before.length > 0)
  const closed = app.waitForEvent('close', { timeout: 60_000 })
  await update.getByRole('button', { name: 'Restart now' }).click()
  await closed
  await eventually(() => statSync(marker, { throwIfNoEntry: false })?.size === size, 'the app is replaced')
  step('replaces the app')
  await eventually(() => running().some((pid) => !before.includes(pid)), 'the new version starts')
  step('starts the new version')
  if (!windows) {
    await eventually(() => readdirSync(apps).length === 1, 'nothing is left over')
    execFileSync('codesign', ['--verify', '--deep', '--strict', target])
    step('leaves nothing behind')
  }
} catch (error) {
  await shot('update-failure').catch(() => {})
  if (windows) {
    const command = 'Get-Process Termside*, explorer -ErrorAction SilentlyContinue | Format-List Id, Path'
    console.error(execFileSync('powershell.exe', ['-NoProfile', '-Command', command]).toString())
  }
  throw error
} finally {
  await app.close().catch(() => {})
  server.close()
  for (const pid of running()) {
    try {
      process.kill(pid)
    } catch {
      // It ended together with another one.
    }
  }
}
process.exit(0)
