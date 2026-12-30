/**
 * Checks that a packaged app works on this system: it starts, opens a local terminal and
 * connects to a server. Unlike e2e.ts it needs no sshd, so it runs on every platform.
 *
 *   APP=<path of the executable> npm run test:smoke
 *   SHOTS=<folder>              additionally saves screenshots
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type Page } from 'playwright-core'
import ssh2 from 'ssh2'

const executablePath = process.env.APP
assert(executablePath, 'Set APP to the executable of the packaged app')
const dir = mkdtempSync(join(tmpdir(), 'termside-smoke-'))

// A minimal server with a shell that only listens
let received = ''
const { private: hostKey } = ssh2.utils.generateKeyPairSync('ed25519')
const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
  client.on('error', () => {})
  client.on('authentication', (auth) => {
    if (auth.method === 'password' && auth.password === 'correct') auth.accept()
    else auth.reject(['password'])
  })
  client.on('session', (accept) => {
    const session = accept()
    session.on('pty', (acceptPty) => acceptPty?.())
    session.on('shell', (acceptShell) => {
      const shell = acceptShell()
      shell.write('Welcome to the test server\r\n$ ')
      shell.on('data', (data: Buffer) => {
        received += data.toString()
        shell.write(data)
      })
    })
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const { port } = server.address() as { port: number }

const app = await _electron.launch({
  executablePath,
  args: ['--lang=en-US', ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : [])],
  env: { ...process.env, TERMSIDE_DATA_DIR: join(dir, 'data'), TERMSIDE_UPDATE_URL: '' } as Record<
    string,
    string
  >,
})

const step = (name: string) => console.log(`✓ ${name}`)
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: join(process.env.SHOTS, `${process.platform}-${name}.png`) })
}
const eventually = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail(`Timed out: ${what}`)
}

const page = await app.firstWindow()
const problems: string[] = []
page.on('pageerror', (error) => problems.push(String(error)))
try {
  page.setDefaultTimeout(20_000)
  const connected = () => page.locator('.tab .dot.connected').count()

  await page.locator('.welcome').waitFor()
  await shot(page, 'welcome')
  step(`starts on ${process.platform} ${process.arch}`)

  await page.locator('.welcome').getByRole('button', { name: 'Local terminal' }).click()
  await eventually(async () => (await connected()) === 1, 'local terminal')
  const marker = join(dir, 'marker')
  await page.keyboard.type(`echo ok > '${marker}'`)
  await page.keyboard.press('Enter')
  await eventually(() => existsSync(marker), 'command in the local terminal')
  await page.locator('.row').first().waitFor()
  mkdirSync(join(dir, 'a folder'))
  await page.keyboard.type(`cd '${join(dir, 'a folder')}'`)
  await page.keyboard.press('Enter')
  const path = () => page.locator('.path-input').inputValue()
  await eventually(async () => (await path()).endsWith('/a folder'), 'file tree follows the shell')
  await page.locator('.meter', { hasText: 'RAM' }).waitFor()
  await shot(page, 'local')
  step('runs commands in a local terminal and shows its folder and stats')

  let tabs = 1
  if (process.platform === 'win32') {
    /** Opens a shell from the menu and expects that the file tree follows it. */
    const openShell = async (name: string, command: string, folder: string) => {
      await page.getByRole('tab', { name: 'Connections' }).click()
      await page.locator('.sidebar').getByTitle('Choose a shell').click()
      await shot(page, 'shells')
      await page.getByRole('menuitem', { name, exact: true }).click()
      tabs++
      await eventually(async () => (await connected()) === tabs, name)
      await page.locator('.row').first().waitFor()
      await page.keyboard.type(command)
      await page.keyboard.press('Enter')
      await eventually(async () => (await path()) === folder, `file tree follows ${name}`)
      await page.locator('.meter', { hasText: 'RAM' }).waitFor()
      await shot(page, name.replace(/\W+/g, '-').toLowerCase())
      step(`opens ${name}`)
    }
    const windows = 'C:/Windows'
    await openShell('Command Prompt', 'cd /d C:\\Windows', windows)
    // The runners of GitHub grant administrator rights without asking.
    if (process.env.CI) {
      await openShell('Command Prompt (Administrator)', 'cd /d C:\\Windows', windows)
      await openShell('Windows PowerShell (Administrator)', 'cd C:\\Windows', windows)
    }
    const distro = process.env.WSL_DISTRO
    if (distro) await openShell(`${distro} (WSL)`, 'cd /etc', '/etc')
  }

  await page.locator('.quick-connect input').fill(`tester@127.0.0.1:${port}`)
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Trust & connect' }).click()
  await page.locator('dialog input[type=password]').fill('correct')
  await page.keyboard.press('Enter')
  await eventually(async () => (await connected()) === tabs + 1, 'SSH connection')
  await page.keyboard.type('hello')
  await eventually(() => received.includes('hello'), 'input arrives at the server')
  await shot(page, 'ssh')
  step('connects to a server with a password')

  await page.getByTitle('Settings').click()
  await page.getByRole('button', { name: 'Open source licenses' }).click()
  const licenses = page.locator('.licenses')
  const names = ['electron', 'react', 'ssh2', ...(process.platform === 'win32' ? ['winpty', 'conpty'] : [])]
  for (const name of names) await licenses.getByText(name, { exact: true }).waitFor()
  assert.equal(await licenses.getByText('does not include the text').count(), 0, 'texts of all licenses')
  await shot(page, 'licenses')
  await app.evaluate(({ shell }) => {
    shell.openPath = async (path) => {
      Object.assign(globalThis, { opened: path })
      return ''
    }
  })
  await page.getByRole('button', { name: 'Show these licenses' }).click()
  const opened = () => app.evaluate(() => (globalThis as { opened?: string }).opened)
  await eventually(async () => existsSync((await opened()) ?? ''), 'licenses of Chromium')
  step('lists the licenses')

  assert.deepEqual(problems, [], 'no errors in the window')
} catch (error) {
  await shot(page, 'failure').catch(() => {})
  console.error('Errors in the window:', problems)
  throw error
} finally {
  await app.close()
  server.close()
}
process.exit(0) // connections of the server may still be open
