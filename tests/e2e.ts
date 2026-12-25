/**
 * Drives the built app against a temporary OpenSSH server.
 *
 *   npm run test:e2e            (on Linux without a display: xvfb-run -a npm run test:e2e)
 *   SHOTS=<folder>              additionally saves screenshots
 *   APP=<path>                  tests a packaged executable instead of the build in out/
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import electronPath from 'electron'
import { _electron, type Page } from 'playwright-core'
import ssh2 from 'ssh2'
import { TestKey } from './security-key.ts'
import { freePort, startSshd } from './sshd.ts'

const server = await startSshd()
const work = realpathSync(mkdtempSync(join(server.dir, 'work-')))
mkdirSync(join(work, 'project', 'config'), { recursive: true })
writeFileSync(join(work, 'project', 'app.yaml'), 'server:\n  port: 8080\n  host: example.org\n')
writeFileSync(join(work, 'project', 'config', 'nested.txt'), 'nested')
const outside = join(work, 'from-desktop.txt')
writeFileSync(outside, 'dropped')

const home = join(server.dir, 'home')
mkdirSync(join(home, '.ssh'), { recursive: true })
writeFileSync(
  join(home, '.ssh', 'config'),
  `Host inner
  HostName localhost
  ProxyJump entry
Host entry inner
  HostName 127.0.0.1
  Port ${server.port}
  User ${server.username}
  IdentityFile ${server.keyPath}
Host legacy
  ProxyCommand nc %h %p
`,
)

// Stands in for GitHub
const signer = new TestKey()
const sums = `${'0'.repeat(64)}  Termside-99.0.0-linux-amd64.deb\n`
let signature = new TestKey().sign(sums)
const releases = createServer((request, response) => {
  if (request.url === '/SHA256SUMS.txt') response.end(sums)
  else if (request.url === '/SHA256SUMS.txt.sig') response.end(signature)
  else response.end(JSON.stringify({ tag_name: 'v99.0.0' }))
}).listen(0, '127.0.0.1')
await once(releases, 'listening')
let updateUrl = ''

const launch = (flags: string[] = []) =>
  _electron.launch({
    executablePath: process.env.APP ?? (electronPath as unknown as string),
    args: [
      ...(process.env.APP ? [] : ['.']),
      '--lang=en-US',
      ...flags,
      // Chromium's sandbox works neither as root nor on GitHub's Ubuntu runners.
      ...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []),
    ],
    env: {
      ...process.env,
      HOME: home,
      TERMSIDE_DATA_DIR: join(server.dir, 'data'),
      TERMSIDE_UPDATE_URL: updateUrl,
      TERMSIDE_UPDATE_KEYS: signer.line,
    } as Record<string, string>,
  })

const step = (name: string) => console.log(`✓ ${name}`)
let shots = 0
const shot = async (page: Page, name: string) => {
  if (process.env.SHOTS) {
    await page.screenshot({
      path: join(process.env.SHOTS, `${String(++shots).padStart(2, '0')}-${name}.png`),
    })
  }
}
const eventually = async (check: () => boolean | Promise<boolean>, what: string) => {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.fail(`Timed out: ${what}`)
}

const problems: string[] = []
const openWindow = async () => {
  const page = await app.firstWindow()
  page.setDefaultTimeout(10_000)
  page.on('pageerror', (error) => problems.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  return page
}
let app = await launch()
let page = await openWindow()

try {
  const row = (name: string) => page.locator('.row', { has: page.getByText(name, { exact: true }) })
  const path = () => page.locator('.path-input').inputValue()
  // Messages in the corner have a button to close them, too.
  const dialog = page.locator('dialog.modal')

  await page.getByRole('heading', { name: 'Your servers, side by side.' }).waitFor()
  await shot(page, 'welcome')

  // Create a connection
  await page.locator('.card.add', { hasText: 'New connection' }).click()
  await page.locator('input[name=host]').fill('127.0.0.1')
  await page.locator('input[name=port]').fill(String(server.port))
  await page.locator('input[name=username]').fill(server.username)
  await page.getByRole('button', { name: 'Private key' }).click()
  await page.locator('input[name=privateKeyPath]').fill(server.keyPath)
  await page.locator('input[name=name]').fill('web-01')
  await page.locator('input[name=group]').fill('Production')
  await shot(page, 'new-connection')
  await page.getByRole('button', { name: 'Save & connect' }).click()

  // Unknown host key
  await page.getByText('Unknown server').waitFor()
  await shot(page, 'host-key')
  await page.getByRole('button', { name: 'Trust & connect' }).click()
  await page.locator('.dot.connected').first().waitFor()
  step('connects after the host key was accepted')

  // The file tree follows the shell
  await eventually(async () => (await path()) !== '', 'initial folder')
  await page.locator('.terminal-host').click()
  await page.keyboard.type(`cd ${work}/project\n`)
  await eventually(async () => (await path()) === `${work}/project`, 'the tree follows cd')
  await row('app.yaml').waitFor()
  step('file tree follows the terminal')

  await page.keyboard.type('touch created-in-shell\n')
  await row('created-in-shell').waitFor()
  step('changes on the server show up by themselves')

  await page.locator('.sparkline').waitFor()
  await page.locator('.meter', { hasText: 'RAM' }).waitFor()
  assert.match((await page.locator('.meter', { hasText: 'CPU' }).textContent()) ?? '', /CPU\d+ %/)
  assert.match((await page.locator('.network').textContent()) ?? '', /^[\d.]+ \w+\/s[\d.]+ \w+\/s$/)
  step('CPU, RAM and network are shown')

  // Edit a file
  await row('app.yaml').dblclick()
  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('debug: true')
  await page.locator('.tab-close.dirty').waitFor()
  await shot(page, 'editor')
  await page.keyboard.press('Control+s')
  await page.locator('.tab-close.dirty').waitFor({ state: 'detached' })
  assert.equal(
    readFileSync(join(work, 'project', 'app.yaml'), 'utf8'),
    'server:\n  port: 8080\n  host: example.org\ndebug: true',
  )
  step('edits and saves a file')

  await page.keyboard.type('# mine')
  writeFileSync(join(work, 'project', 'app.yaml'), 'someone: else\n')
  await page.keyboard.press('Control+s')
  await page.getByText('The file was changed on the server').waitFor()
  assert.equal(readFileSync(join(work, 'project', 'app.yaml'), 'utf8'), 'someone: else\n')
  await page.keyboard.press('Control+Shift+W')
  await page.getByRole('button', { name: 'Discard' }).click()
  await page.locator('.editor-panel').waitFor({ state: 'detached' })
  step('does not overwrite changes of others and asks before discarding')

  // Drop files from the desktop onto a folder
  const target = await row('config').boundingBox()
  assert(target)
  const cdp = await page.context().newCDPSession(page)
  const position = { x: target.x + 60, y: target.y + 10 }
  const data = { items: [], files: [outside], dragOperationsMask: 1 }
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
    await cdp.send('Input.dispatchDragEvent', { type, ...position, data })
    if (type === 'dragOver') {
      await page.locator('.row.drop').waitFor()
      await shot(page, 'drop')
    }
  }
  const uploaded = join(work, 'project', 'config', 'from-desktop.txt')
  await eventually(
    () => existsSync(uploaded) && readFileSync(uploaded, 'utf8') === 'dropped',
    'upload by drop',
  )
  step('uploads files that are dropped onto a folder')

  // Drag a folder out. The native part is replaced because it needs a real desktop.
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents
    if (contents) {
      contents.startDrag = (item) => {
        ;(globalThis as Record<string, unknown>).dragged = item.files
      }
    }
  })
  const source = await row('config').boundingBox()
  assert(source)
  await page.mouse.move(source.x + 60, source.y + 10)
  await page.mouse.down()
  await page.mouse.move(source.x + 160, source.y + 60, { steps: 5 })
  let files: string[] = []
  await eventually(async () => {
    files = (await app.evaluate(() => (globalThis as Record<string, unknown>).dragged as string[])) ?? []
    return files.length > 0
  }, 'drag out')
  await page.mouse.up()
  assert.equal(readFileSync(join(files[0] as string, 'nested.txt'), 'utf8'), 'nested')
  step('prepares files that are dragged out of the window')

  // Dropping them in another folder of the same server moves them
  mkdirSync(join(work, 'project', 'archive'))
  await row('archive').waitFor()
  const archive = await row('archive').boundingBox()
  assert(archive)
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
    const point = { x: archive.x + 60, y: archive.y + 10 }
    await cdp.send('Input.dispatchDragEvent', { type, ...point, data: { ...data, files } })
  }
  await eventually(() => existsSync(join(work, 'project', 'archive', 'config', 'nested.txt')), 'move by drop')
  assert(!existsSync(join(work, 'project', 'config')))
  step('moves files inside of a server by drag and drop')

  // Split view
  await page.locator('.terminal-host').first().click()
  await page.keyboard.press('Control+Shift+D')
  await eventually(async () => (await page.locator('.dot.connected').count()) >= 3, 'second connection')
  const [left, right] = await Promise.all(
    [0, 1].map((i) => page.locator('.terminal-host').nth(i).boundingBox()),
  )
  assert(left && right && Math.abs(left.x - right.x) > 200, 'terminals are next to each other')
  await page.keyboard.type('cd /etc && ls --color\n')
  await eventually(async () => (await path()) === '/etc', 'the tree belongs to the second terminal')
  await shot(page, 'split')
  await page.locator('.terminal-host').first().click()
  await eventually(async () => (await path()) === `${work}/project`, 'the tree switches with the terminal')
  step('shows two connections side by side')

  // Port forwarding
  const web = createServer((_request, response) => response.end('hello from the server')).listen(
    0,
    '127.0.0.1',
  )
  await once(web, 'listening')
  const webPort = (web.address() as { port: number }).port
  const localPort = await freePort()
  await page.getByRole('button', { name: 'Port forwarding' }).click()
  await page.locator('input[name=bindPort]').fill(String(localPort))
  await page.locator('input[name=targetPort]').fill(String(webPort))
  await page.locator('input[name=forwardName]').fill('Website')
  await page.getByRole('button', { name: 'Add' }).click()
  await page.locator('.forward', { hasText: 'Active' }).waitFor()
  const url = `http://127.0.0.1:${localPort}/`
  assert.equal(await (await fetch(url, { headers: { connection: 'close' } })).text(), 'hello from the server')
  await page.locator('input[name=bindPort]').fill(String(webPort))
  await page.locator('input[name=targetPort]').fill('80')
  await page.getByRole('button', { name: 'Add' }).click()
  await page.getByText('The port is already in use.').waitFor()
  await shot(page, 'forwards')
  await page.locator('.forward', { hasText: 'in use' }).getByTitle('Delete').click()
  await page.getByRole('switch').click()
  await page.locator('.forward', { hasText: 'Active' }).waitFor({ state: 'detached' })
  await assert.rejects(fetch(url))
  await page.getByRole('switch').click()
  await page.locator('.forward', { hasText: 'Active' }).waitFor()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  step('forwards ports')

  // End of a session and reconnect
  await page.keyboard.type('exit\n')
  await page.getByText('Session ended').waitFor()
  await shot(page, 'closed')
  await page.keyboard.press('Enter')
  await page.locator('.terminal-closed').waitFor({ state: 'detached' })
  await eventually(async () => (await page.locator('.tab .dot.connected').count()) === 2, 'reconnected')
  assert.equal(await (await fetch(url, { headers: { connection: 'close' } })).text(), 'hello from the server')
  web.close()
  step('reconnects with Enter and keeps the ports forwarded')

  // Import of an SSH configuration
  await page.getByRole('tab', { name: 'Connections' }).click()
  await page.getByTitle('Import from SSH config').click()
  const item = (name: string) => page.locator('.import-host', { has: page.getByText(name, { exact: true }) })
  await item('entry').getByText('Already saved').waitFor()
  assert(await item('inner').getByRole('checkbox').isChecked())
  assert(!(await item('legacy').getByRole('checkbox').isChecked()), 'ProxyCommand is not suggested')
  await page.locator('input[name=importGroup]').fill('Imported')
  await shot(page, 'import')
  await page.getByRole('button', { name: 'Import (1)' }).click()
  const tabs = await page.locator('.tab').count()
  await page.locator('.connection', { hasText: 'inner' }).dblclick()
  await page.getByRole('button', { name: 'Trust & connect' }).click()
  await eventually(
    async () => (await page.locator('.tab .dot.connected').count()) === tabs + 1,
    'connection through the imported jump host',
  )
  step('imports hosts and connects through their jump host')

  // Settings
  await page.getByTitle('Settings').click()
  await page.getByRole('button', { name: 'Light' }).click()
  await page.getByRole('button', { name: 'Deutsch' }).click()
  await page.getByText('Einstellungen').waitFor()
  await shot(page, 'settings')
  await dialog.getByRole('button', { name: 'Schließen', exact: true }).click()
  await shot(page, 'light')
  step('switches theme and language')

  // Restart: three connections in two groups, and an editor in front of a terminal
  const dots = (status: string) => page.locator(`.tab .dot.${status}`).count()
  await page.locator('.tab').first().click()
  await page.getByRole('tab', { name: 'Dateien' }).click()
  await page.locator('.path-input').fill(join(work, 'project'))
  await page.locator('.path-input').press('Enter')
  await row('app.yaml').dblclick()
  await page.locator('.cm-content').waitFor()
  const before = await page.locator('.tab-title').allTextContents()
  const groups = await page.locator('.dv-groupview').count()
  await app.close()

  app = await launch()
  page = await openWindow()
  await page.locator('.cm-content').waitFor()
  assert.deepEqual(await page.locator('.tab-title').allTextContents(), before)
  assert.equal(await page.locator('.dv-groupview').count(), groups)
  // The editor needs the connection of the terminal behind it.
  await eventually(async () => (await dots('connected')) === 2, 'visible tabs are connected')
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(await dots('idle'), 1, 'a hidden tab waits')
  await shot(page, 'restored')
  await page.locator('.tab', { has: page.locator('.dot.idle') }).click()
  await eventually(async () => (await dots('connected')) === 3, 'a tab connects when it is opened')
  step('restores tabs, splits and editors after a restart')

  // Without its terminal, an editor has to connect by itself.
  await page.locator('.tab').first().hover()
  await page.locator('.tab').first().locator('.tab-close').click()
  await eventually(async () => (await page.locator('.tab').count()) === before.length - 1, 'closed terminal')
  await page.locator('.tab', { hasText: 'app.yaml' }).click()
  // The tab bar needs a moment, and quitting within it is faster than any user.
  await page.locator('.dv-active-tab', { hasText: 'app.yaml' }).waitFor()
  // The last change must not get lost if the window is too busy to save while the app quits.
  await page.evaluate(() => {
    setTimeout(() => {
      const end = performance.now() + 2000
      while (performance.now() < end);
    }, 0)
  })
  await app.close()
  app = await launch()
  page = await openWindow()
  await page.locator('.cm-content').waitFor()
  await page.locator('.row').first().waitFor() // the file tree uses the same connection
  step('restores an editor without a terminal')

  await page.getByTitle('Einstellungen').click()
  await page.getByLabel('Tabs beim Start wiederherstellen').uncheck()
  await app.close()
  app = await launch()
  page = await openWindow()
  await page.locator('.welcome').waitFor()
  assert.equal(await page.locator('.tab').count(), 0)
  step('starts empty if tabs are not restored')

  // Another connection in a new tab
  await page.locator('.connection', { hasText: 'web-01' }).dblclick()
  await page.locator('.tab .dot.connected').waitFor()
  await page.getByTitle(/^Neuer Tab/).click({ button: 'right' })
  await shot(page, 'new-tab-menu')
  await page.getByRole('menuitem', { name: 'Lokales Terminal' }).click()
  await eventually(async () => (await dots('connected')) === 2, 'local terminal next to a server')
  await page.locator('.tab.active, .dv-active-tab', { hasText: 'Lokales Terminal' }).first().waitFor()
  await page.getByTitle(/^Neuer Tab/).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'web-01' }).click()
  await eventually(async () => (await dots('connected')) === 3, 'server next to a local terminal')
  step('opens another connection from the menu of the button for tabs')

  // The file tree stays where the user went
  const follow = page.getByTitle('Dem Terminal folgen')
  assert.equal(await follow.getAttribute('aria-pressed'), 'true')
  await page.locator('.terminal-host').last().click()
  await page.keyboard.type(`cd ${work}\n`)
  await eventually(async () => (await path()) === work, 'the tree follows cd again')
  await row('project').locator('.chevron').click()
  await row('archive').waitFor()
  assert.equal(await follow.getAttribute('aria-pressed'), 'true', 'expanding keeps following')
  await row('archive').dblclick()
  await eventually(async () => (await path()) === `${work}/project/archive`, 'opened folder')
  assert.equal(await follow.getAttribute('aria-pressed'), 'false')
  await page.locator('.terminal-host').last().click()
  await page.keyboard.type('cd /usr\n')
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(await path(), `${work}/project/archive`)
  await follow.click()
  await eventually(async () => (await path()) === '/usr', 'follows after a click')
  await page.setViewportSize({ width: 760, height: 480 })
  await shot(page, 'small')
  const transfers = await page.getByTitle('Übertragungen').boundingBox()
  assert.ok(transfers && transfers.x + transfers.width <= 760, 'the status bar fits into a small window')
  await page.setViewportSize({ width: 1280, height: 860 })
  step('stops following the terminal when a folder is opened')
  while ((await page.locator('.tab').count()) > 0) {
    const count = await page.locator('.tab').count()
    await page.locator('.tab').first().hover()
    await page.locator('.tab').first().locator('.tab-close').click()
    await eventually(async () => (await page.locator('.tab').count()) < count, 'closed tab')
  }

  // Local terminal
  await page.locator('.welcome').getByRole('button', { name: 'Lokales Terminal' }).click()
  await page.locator('.tab .dot.connected').waitFor()
  await page.locator('.status-server').getByText(hostname()).waitFor()
  assert.equal(await page.locator('.status-button.forwards').count(), 0)
  await page.keyboard.type(`cd ${join(work, 'project')} && echo local > made-locally`)
  await page.keyboard.press('Enter')
  await row('made-locally').dblclick()
  await page.locator('.cm-content', { hasText: 'local' }).waitFor()
  const editorBackground = () =>
    page.locator('.cm-editor').evaluate((element) => getComputedStyle(element).backgroundColor)
  assert.equal(await editorBackground(), 'rgb(255, 255, 255)')
  await page.keyboard.press('Control+End')
  await page.keyboard.type('edited')
  await page.keyboard.press('Control+s')
  const made = join(work, 'project', 'made-locally')
  await eventually(() => readFileSync(made, 'utf8') === 'local\nedited', 'saved local file')
  await page.keyboard.press('Control+Shift+L')
  await eventually(async () => (await dots('connected')) === 2, 'second local terminal')
  await page.locator('.meter', { hasText: 'RAM' }).waitFor()
  await shot(page, 'local')

  // Neither names nor pasted texts may run commands
  await page.keyboard.type(`cd ${join(work, 'project')}\n`)
  await eventually(async () => (await path()) === join(work, 'project'), 'folder of the second terminal')
  await page.keyboard.type("printf '\\033]7;file://h/%%03touch%%20from-output%%0d\\007'; echo do''ne\n")
  await page.locator('.xterm-rows', { hasText: 'done' }).last().waitFor()
  assert.equal(await path(), join(work, 'project'), 'ignores a folder with control characters')
  mkdirSync(join(work, 'project', 'x\x03touch from-name\r'))
  await page.locator('.row', { hasText: 'touch from-name' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Im Terminal öffnen' }).click()
  await page.getByText('Der Name enthält Steuerzeichen').waitFor()
  await page.locator('.terminal-host:visible').last().click()
  const pasted = `echo pasted\x1b[201~; touch ${join(work, 'project', 'from-paste')}\r`
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), pasted)
  await page.keyboard.press('Control+Shift+V')
  await page.locator('.xterm-rows', { hasText: 'echo pasted' }).last().waitFor()
  await page.keyboard.press('Control+C')
  // Only at a new prompt, bash treats pasted text separately again.
  await new Promise((r) => setTimeout(r, 1000))
  // The other way to paste, which xterm.js handles by itself
  await page.evaluate(
    (text) => {
      const clipboardData = new DataTransfer()
      clipboardData.setData('text/plain', text)
      const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      document.activeElement?.dispatchEvent(event)
    },
    pasted.replace('from-paste', 'from-event'),
  )
  await page.locator('.xterm-rows', { hasText: 'from-event' }).last().waitFor()
  await page.keyboard.press('Control+C')
  await new Promise((r) => setTimeout(r, 500))
  for (const name of ['from-output', 'from-name', 'from-paste', 'from-event']) {
    assert(!existsSync(join(work, 'project', name)), `${name} must not run`)
  }
  step('runs no commands from names or pasted texts')
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await page.locator('.terminal-closed').waitFor()
  step('opens local terminals with files and editor')

  // The size belongs to all terminals and the editor
  const sizes = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.xterm-rows, .cm-editor')].map((x) => getComputedStyle(x).fontSize),
    )
  const allSizes = async (size: string) => {
    const now = await sizes()
    return now.length > 0 && now.every((x) => x === size)
  }
  for (const key of ['Control++', 'Control+=', 'Control+-', 'Control++']) await page.keyboard.press(key)
  await eventually(() => allSizes('15px'), 'larger text')
  await shot(page, 'larger-text')
  for (let i = 0; i < 20; i++) await page.keyboard.press('Control+-')
  await eventually(() => allSizes('9px'), 'smallest text')
  for (let i = 0; i < 4; i++) await page.keyboard.press('Control++')
  await eventually(() => allSizes('13px'), 'normal text')
  step('changes the text size')
  await page.getByRole('tab', { name: 'Verbindungen' }).click()
  await page.locator('.connection.local').waitFor()
  await shot(page, 'local-list')

  // Skins
  const settings = page.locator('dialog.modal')
  const variable = (name: string) =>
    page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
  const newSkin = async () => {
    await page.getByTitle('Einstellungen').click()
    await settings.getByRole('button', { name: 'Neuer Skin' }).click()
    await settings.getByLabel('Flächen').fill('#1d2b1f')
  }
  await newSkin()
  await eventually(async () => (await variable('--panel')) === '#1d2b1f', 'preview of the skin')
  await settings.getByRole('button', { name: 'Abbrechen' }).click()
  await settings.getByRole('button', { name: 'Schließen', exact: true }).click()
  assert.equal(await variable('--panel'), '#ffffff', 'cancelling restores the theme')
  await newSkin()
  await settings.getByLabel('Name', { exact: true }).fill('Wald')
  for (const [label, color] of [
    ['Hintergrund', '#142016'],
    ['Dialoge', '#26382a'],
    ['Text', '#e4eee0'],
    ['Akzent', '#8fd66f'],
  ] as const) {
    await settings.getByLabel(label).first().fill(color)
  }
  await settings.getByLabel('Hintergrund').last().fill('#101a12')
  await settings.getByLabel('Text').last().fill('#d8ead2')
  assert.equal(await editorBackground(), 'rgb(16, 26, 18)', 'the editor looks like the terminal')
  await settings.getByLabel('Schriftart für Terminal und Editor').fill('Liberation Mono')
  await shot(page, 'skin')
  await settings.getByRole('button', { name: 'Speichern' }).click()
  await settings.getByRole('button', { name: 'Wald', pressed: true }).waitFor()
  await shot(page, 'skin-settings')
  await settings.getByRole('button', { name: 'Schließen', exact: true }).click()
  await page.reload()
  await eventually(async () => (await variable('--panel')) === '#1d2b1f', 'skin after a restart')
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
  assert.match(await variable('--mono'), /^"Liberation Mono"/)
  await shot(page, 'skin-used')
  await page.getByTitle('Einstellungen').click()
  await settings.getByTitle('Skin bearbeiten').click()
  const exported = join(work, 'skin.json')
  // Replaces the dialog of the system that asks for the place
  await app.evaluate(({ session }, path) => {
    session.defaultSession.once('will-download', (_event, item) => item.setSavePath(path))
  }, exported)
  await settings.getByTitle('Als Datei exportieren').click()
  await eventually(() => existsSync(exported) && readFileSync(exported, 'utf8').includes('Wald'), 'export')
  await settings.getByTitle('Löschen').click()
  await settings.getByRole('button', { name: 'Löschen' }).click()
  await settings.getByRole('button', { name: 'Neuer Skin' }).waitFor()
  assert.equal(await settings.locator('.skin').count(), 0)
  const file = settings.locator('input[type=file]')
  await file.setInputFiles(join(work, 'project', 'app.yaml'))
  await page.getByText('ist kein Skin von Termside').waitFor()
  await file.setInputFiles(exported)
  await eventually(async () => (await variable('--panel')) === '#1d2b1f', 'preview of the imported skin')
  await settings.getByRole('button', { name: 'Speichern' }).click()
  await settings.getByRole('button', { name: 'Wald', pressed: true }).waitFor()
  await shot(page, 'skin-imported')
  await settings.getByRole('button', { name: 'Hell' }).click()
  await settings.getByRole('button', { name: 'Schließen', exact: true }).click()
  step('creates, exports, deletes and imports a skin')

  assert.deepEqual(problems, [], 'no errors in the console')
  step('no errors in the console')

  // New versions
  updateUrl = `http://127.0.0.1:${(releases.address() as { port: number }).port}`
  await app.close()
  app = await launch()
  page = await openWindow()
  const update = page.locator('.toast.update')
  await page.locator('.welcome').waitFor()
  await new Promise((r) => setTimeout(r, 1000))
  assert.equal(await update.count(), 0, 'ignores a release that someone else signed')
  signature = signer.sign(sums)
  await page.reload()
  const updateSettings = page.locator('dialog.modal')
  await update.getByText('Termside 99.0.0 ist verfügbar.').waitFor()
  await shot(page, 'update')
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => {
      Object.assign(globalThis, { opened: url })
    }
  })
  await update.getByText('Herunterladen').click()
  const opened = () => app.evaluate(() => (globalThis as { opened?: string }).opened)
  await eventually(async () => (await opened())?.endsWith('/releases/tag/v99.0.0') ?? false, 'release page')
  await update.getByTitle('Schließen').click()
  await update.waitFor({ state: 'detached' })
  await page.reload()
  await page.getByTitle('Einstellungen').click()
  // Still offered here, but the message does not come back.
  await updateSettings.getByText('Termside 99.0.0 ist verfügbar.').waitFor()
  await shot(page, 'update-settings')
  assert.equal(await update.count(), 0)
  await updateSettings.getByLabel('Beim Start nach neuen Versionen suchen').uncheck()
  let asked = false
  releases.on('request', () => {
    asked = true
  })
  await page.reload()
  await page.locator('.welcome').waitFor()
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(asked, false, 'does not ask if this is turned off')
  step('tells about new versions')

  // A server that pretends to need the passphrase of a key, with a text that would fill the window
  let answers: string[] = []
  const fake = new ssh2.Server(
    { hostKeys: [ssh2.utils.generateKeyPairSync('ed25519').private] },
    (client) => {
      client.on('error', () => {})
      client.on('authentication', (auth) => {
        if (auth.method !== 'keyboard-interactive') return auth.reject(['keyboard-interactive'])
        auth.prompt(
          [{ prompt: 'Passphrase', echo: false }],
          '~/.ssh/id_ed25519',
          'Text\n'.repeat(99),
          (all) => {
            answers = all
            client.end()
          },
        )
      })
    },
  )
  fake.listen(0, '127.0.0.1')
  await once(fake, 'listening')
  const { port: fakePort } = fake.address() as { port: number }
  await page.locator('.quick-connect input').fill(`tester@127.0.0.1:${fakePort}`)
  await page.keyboard.press('Enter')
  await page.locator('dialog.modal button.primary').click() // trusts the host key
  const question = page.locator('dialog.modal', { has: page.locator('.from-server') })
  await question.getByRole('heading', { name: 'tester@127.0.0.1' }).waitFor()
  const hint = question.getByText('Deine Antwort geht an ihn.')
  const inView = await hint.evaluate(async (element) => {
    const entry = await new Promise<IntersectionObserverEntry>((resolve) =>
      new IntersectionObserver(([first]) => first && resolve(first)).observe(element),
    )
    return entry.intersectionRatio === 1
  })
  assert(inView, 'the hint stays visible above a long text')
  await shot(page, 'server-question')
  await page.keyboard.type('answer')
  await page.keyboard.press('Enter')
  await eventually(() => answers[0] === 'answer', 'answer arrives at the server')
  fake.close()
  step('marks questions of a server')
  updateUrl = ''

  // With a graphics card, xterm.js adds layers that must not cover the messages above the terminal.
  // Only this part simulates one, because that is slow.
  await app.close()
  app = await launch(['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'])
  page = await openWindow()
  await page.locator('.welcome').getByRole('button', { name: 'Lokales Terminal' }).click()
  await page.locator('.tab .dot.connected').waitFor()
  await page.locator('.terminal-host canvas.xterm-link-layer').waitFor({ state: 'attached' })
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await page.locator('.terminal-closed button').click()
  await page.locator('.terminal-closed').waitFor({ state: 'detached' })
  await page.locator('.tab .dot.connected').waitFor()
  step('reconnects with a click on the button')
} catch (error) {
  await shot(page, 'failure')
  console.error('Console output:', problems)
  throw error
} finally {
  await app.close()
  releases.close()
  server.stop()
}
