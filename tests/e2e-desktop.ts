/**
 * Drives the built app against a small VNC server and, if FreeRDP is installed, a real RDP server.
 * See e2e.ts for the options.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electronPath from 'electron'
import { _electron, type Page } from 'playwright-core'
import { hasRdpServer, startRdp } from './rdp-server.ts'
import { startVnc } from './vnc-server.ts'

const data = mkdtempSync(join(tmpdir(), 'termside-desktop-'))
const vnc = await startVnc({ password: 'secret' })
const rdp = hasRdpServer ? await startRdp() : undefined

const launch = () =>
  _electron.launch({
    executablePath: process.env.APP ?? (electronPath as unknown as string),
    args: [
      ...(process.env.APP ? [] : ['.']),
      '--lang=en-US',
      ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []),
    ],
    env: { ...process.env, TERMSIDE_DATA_DIR: data, TERMSIDE_UPDATE_URL: '' } as Record<string, string>,
  })

const step = (name: string) => console.log(`✓ ${name}`)
const shot = async (name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `desktop-${name}.png`) })
}
const eventually = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail(`Timed out: ${what}`)
}

const problems: string[] = []
const openWindow = async (): Promise<Page> => {
  const window = await app.firstWindow()
  window.setDefaultTimeout(10_000)
  window.on('pageerror', (error) => problems.push(String(error)))
  window.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  return window
}
let app = await launch()
let page = await openWindow()

const canvas = () => page.locator('.desktop-host:visible canvas')
/** The color of a pixel, given in parts of the width and the height. */
const pixel = (x: number, y: number) =>
  canvas().evaluate(
    (element, [px, py]) => {
      const { width, height } = element as HTMLCanvasElement
      const context = (element as HTMLCanvasElement).getContext('2d')
      return width ? [...(context?.getImageData(width * px, height * py, 1, 1).data ?? [])] : []
    },
    [x, y] as [number, number],
  )
const writeClipboard = (text: string) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text)
const readClipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())

try {
  // VNC
  await page.locator('.card.add', { hasText: 'New connection' }).click()
  await page.getByRole('button', { name: 'VNC' }).click()
  assert.equal(await page.locator('input[name=port]').inputValue(), '5900')
  assert.equal(await page.locator('input[name=username]').inputValue(), '')
  await page.locator('input[name=host]').fill('127.0.0.1')
  await page.locator('input[name=port]').fill(String(vnc.port))
  await page.locator('input[name=name]').fill('screen')
  await shot('new-vnc')
  await writeClipboard('from here')
  await page.getByRole('button', { name: 'Save & connect' }).click()
  await page.locator('dialog input[type=password]').fill('wrong')
  await page.keyboard.press('Enter')
  await eventually(() => vnc.logins.length === 2, 'another attempt')
  await page.locator('dialog input[type=password]').fill('secret')
  await page.keyboard.press('Enter')
  await page.locator('.tab .dot.connected').waitFor()
  await eventually(async () => (await pixel(0.5, 0.5)).join() === '255,128,0,255', 'the orange screen')
  await shot('vnc')
  step('shows a VNC desktop after a wrong and the right password')

  await canvas().click()
  await page.keyboard.type('a')
  await eventually(() => vnc.events.includes('key 97 0'), 'a key')
  assert(
    vnc.events.some((e) => /^mouse 1[56]\d (9\d|10\d) 1$/.test(e)),
    `a click in the middle: ${vnc.events}`,
  )
  assert(vnc.events.includes('text from here'), 'offers the clipboard')
  vnc.sendText('from there')
  await eventually(async () => (await readClipboard()) === 'from there', 'receives the clipboard')
  await page.getByRole('button', { name: 'Ctrl+Alt+Del' }).click()
  await eventually(() => vnc.events.includes('key 65535 1'), 'Ctrl+Alt+Del')
  assert.equal(await page.locator('.status-button.forwards').count(), 0)
  step('sends the keyboard, the mouse and the clipboard')

  vnc.drop()
  await page.getByText('The connection was closed').waitFor()
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await page.locator('dialog input[type=password]').fill('secret')
  await page.keyboard.press('Enter')
  await eventually(async () => (await pixel(0.5, 0.5)).join() === '255,128,0,255', 'the screen again')
  step('reconnects')

  await page.locator('.quick-connect input').fill(`vnc://127.0.0.1:${vnc.port}`)
  await page.keyboard.press('Enter')
  await page.locator('dialog input[type=password]').fill('secret')
  await page.keyboard.press('Enter')
  await eventually(async () => (await page.locator('.tab .dot.connected').count()) === 2, 'quick connect')
  assert.equal(await page.locator('.tab-title', { hasText: 'screen' }).count(), 2, 'uses the saved one')
  await page.keyboard.press('Control+Shift+W')
  await eventually(async () => (await page.locator('.tab').count()) === 1, 'the app keeps its shortcuts')
  step('connects to an address')

  // SSH connections cannot run through a remote desktop.
  await page.keyboard.press('Control+Shift+N')
  assert.deepEqual(await page.locator('dialog select').last().locator('option').allTextContents(), ['None'])
  await page.keyboard.press('Escape')

  // RDP
  if (rdp) {
    await page.keyboard.press('Control+Shift+N')
    await page.getByRole('button', { name: 'RDP' }).click()
    await page.locator('input[name=host]').fill('127.0.0.1')
    await page.locator('input[name=port]').fill(String(rdp.port))
    await page.locator('input[name=username]').fill(rdp.username)
    await page.locator('dialog select').first().selectOption('en-US')
    await page.locator('input[name=name]').fill('windows')
    await shot('new-rdp')
    await page.getByRole('button', { name: 'Save & connect' }).click()
    await page.locator('dialog input[type=password]').fill(rdp.password)
    await page.keyboard.press('Enter')
    await page.getByText('Unknown server').waitFor()
    await shot('certificate')
    await page.getByRole('button', { name: 'Trust & connect' }).click()
    await eventually(async () => (await page.locator('.tab .dot.connected').count()) === 2, 'RDP connection')
    await eventually(async () => (await pixel(0.3, 0.3)).join() === '255,255,255,255', 'the terminal')
    step('shows an RDP desktop, also with a certificate like those of Windows')

    await canvas().click({ position: { x: 200, y: 200 } })
    // RDP sends keys instead of characters, so Shift has to be pressed.
    await page.keyboard.type('echo typed ')
    await page.keyboard.press('Shift+Period')
    await page.keyboard.press('Shift+KeyO')
    await page.keyboard.type('ut; ls')
    await page.keyboard.press('Enter')
    await eventually(() => existsSync(join(rdp.dir, 'Out')), 'typed command')
    await new Promise((r) => setTimeout(r, 500))
    await shot('rdp')
    step('types into an RDP desktop')
  }

  // Restored tabs
  await app.close()
  app = await launch()
  page = await openWindow()
  await page.locator('dialog input[type=password]').waitFor()
  assert.equal(await page.locator('.tab').count(), rdp ? 2 : 1)
  await page.keyboard.press('Escape')
  await page.locator('.terminal-closed').waitFor()
  step('restores the tabs and asks for the password again')

  assert.deepEqual(problems, [])
  step('no errors in the console')
} catch (error) {
  await shot('failure')
  console.error('Console output:', problems, vnc.events.slice(-20))
  throw error
} finally {
  await app.close()
  vnc.stop()
  rdp?.stop()
  rmSync(data, { recursive: true, force: true })
}
