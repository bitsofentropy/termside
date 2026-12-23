import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, Menu, shell } from 'electron'
import { dragDirectory, registerIpc } from './ipc'
import { elevatedPipe, runElevatedShell } from './local/elevated'

const isMac = process.platform === 'darwin'
const dragDir = dragDirectory()
const pipe = elevatedPipe(process.argv)

// Lets tests and portable installations use their own data folder.
if (pipe) app.setPath('userData', join(dragDir, 'elevated'))
else if (process.env.TERMSIDE_DATA_DIR) app.setPath('userData', process.env.TERMSIDE_DATA_DIR)

function createWindow(): void {
  let dirtyCount = 0
  let quitting = false
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 760,
    minHeight: 480,
    show: false,
    backgroundColor: '#0f1117',
    titleBarStyle: 'hidden',
    trafficLightPosition: { x: 16, y: 15 },
    titleBarOverlay: isMac ? undefined : { color: '#0f1117', symbolColor: '#9aa3b5', height: 43 },
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  const confirmQuit = () => {
    if (dirtyCount === 0) return true
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      message: app.getLocale().startsWith('de')
        ? 'Es gibt ungespeicherte Änderungen. Trotzdem beenden?'
        : 'There are unsaved changes. Quit anyway?',
      buttons: app.getLocale().startsWith('de') ? ['Abbrechen', 'Beenden'] : ['Cancel', 'Quit'],
      defaultId: 0,
      cancelId: 0,
    })
    return choice === 1
  }

  const ipc = registerIpc({
    window,
    dataDir: app.getPath('userData'),
    dragDir,
    setDirtyCount: (count) => {
      dirtyCount = count
    },
    confirmQuit,
    quit: () => {
      quitting = true
      app.quit()
    },
  })

  window.once('ready-to-show', () => window.show())
  window.on('close', (event) => {
    if (!quitting && !confirmQuit()) event.preventDefault()
  })
  window.on('closed', () => ipc.closeAll())

  // The window only ever shows our own page. Links open in the default browser.
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl && !app.isPackaged) void window.loadURL(devUrl)
  else void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
}

if (pipe) {
  // This process only runs a shell with administrator rights for the actual app.
  app.disableHardwareAcceleration()
  void runElevatedShell(pipe)
    .catch(() => {}) // the app is already gone
    .finally(() => app.exit())
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows()
    if (window?.isMinimized()) window.restore()
    window?.focus()
  })

  void app.whenReady().then(() => {
    // Without a menu, shortcuts such as Ctrl+W and Ctrl+R reach the shell.
    // macOS needs one for copy, paste and quit.
    Menu.setApplicationMenu(
      isMac
        ? Menu.buildFromTemplate([
            { role: 'appMenu' },
            { role: 'editMenu' },
            { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
          ])
        : null,
    )
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (!isMac) app.quit()
  })
  app.on('quit', () => rmSync(dragDir, { recursive: true, force: true }))
}
