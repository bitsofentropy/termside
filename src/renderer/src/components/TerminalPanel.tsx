import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import type { IDockviewPanelProps } from 'dockview-react'
import {
  ArrowDown,
  ArrowUp,
  ClipboardPaste,
  Columns2,
  Copy,
  Eraser,
  Link,
  RotateCw,
  Rows2,
  Search,
  Unplug,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { hasControls, shellQuote } from '../../../shared/shell'
import { duplicateActive, setCwd, type TerminalParams, terminals } from '../lib/actions'
import { call, on, send } from '../lib/api'
import { isLocal, report, upload } from '../lib/files'
import { cleanPaste, parseCwd, parseDrivePath, wordJump } from '../lib/format'
import { t as translate, useT } from '../lib/i18n'
import { matches, shortcutLabel } from '../lib/shortcuts'
import { useShown } from '../lib/shown'
import { confirm, get, set, toast, useStore } from '../lib/store'
import { useTerminalLook } from '../lib/theme'

interface Handle {
  term: Terminal
  search: SearchAddon
  connect(): void
}

async function openLink(url: string): Promise<void> {
  const ok = await confirm({ title: translate('openLinkTitle'), text: url, action: translate('open') })
  if (ok) window.open(url)
}

function createTerminal(
  host: HTMLElement,
  sessionId: string,
  openSearch: () => void,
): Handle & { dispose(): void } {
  /** The link under the mouse, for the context menu */
  let hovered: string | undefined
  const leave = () => {
    hovered = undefined
  }
  const term = new Terminal({
    fontSize: get().settings.fontSize,
    lineHeight: 1.2,
    cursorBlink: true,
    scrollback: 10_000,
    allowProposedApi: true, // needed by the Unicode addon
    // Links of programs (OSC 8) can have any text, so the real address is shown before it opens. The
    // default of xterm.js opens an empty window first, which the main process refuses.
    linkHandler: {
      activate: (event, uri) => {
        if (isClick(event)) void openLink(new URL(uri).href)
      },
      hover: (_event, uri) => {
        hovered = new URL(uri).href
      },
      leave,
    },
  })
  const fit = new FitAddon()
  const search = new SearchAddon()
  term.loadAddon(fit)
  term.loadAddon(search)
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  // xterm.js also reports other mouse buttons, and the end of a selection inside of a link.
  // Ctrl with a click is a right click on macOS.
  const isMac = () => get().platform === 'darwin'
  const isClick = (event: MouseEvent) =>
    event.button === 0 && !(isMac() && event.ctrlKey) && !term.hasSelection()
  // Links in plain text need Ctrl/Cmd, so that a click into the terminal never opens a page by accident.
  term.loadAddon(
    new WebLinksAddon(
      (event, uri) => {
        if (isClick(event) && (event.ctrlKey || event.metaKey)) window.open(uri)
      },
      {
        hover: (_event, uri) => {
          hovered = uri
        },
        leave,
      },
    ),
  )
  term.open(host)
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => webgl.dispose()) // continues with the DOM renderer
    term.loadAddon(webgl)
  } catch {
    // No GPU available: the DOM renderer is already active.
  }

  const copy = () => {
    if (term.hasSelection()) void call('app:clipboardWrite', term.getSelection())
  }
  const paste = async () => term.paste(cleanPaste(await call('app:clipboardRead')))
  // Other ways to paste, such as Shift+Insert, the menu of macOS or the middle mouse button on Linux
  const onPaste = (event: ClipboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    term.paste(cleanPaste(event.clipboardData?.getData('text/plain') ?? ''))
  }
  host.addEventListener('paste', onPaste, { capture: true })

  term.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    // Full-screen programs such as vim know the usual sequences, and Esc would change their mode.
    const jump = isMac() && term.buffer.active.type === 'normal' ? wordJump(event) : undefined
    if (jump) {
      event.preventDefault()
      term.input(jump)
      return false
    }
    const action = matches(event, 'c')
      ? copy
      : matches(event, 'v')
        ? paste
        : matches(event, 'f')
          ? openSearch
          : null
    if (!action) return true
    event.preventDefault()
    void action()
    return false
  })

  // Shells with integration report their directory themselves. This also works on servers
  // without /proc and inside of containers or nested shells.
  const isWindowsShell = () => get().platform === 'win32' && isLocal(sessionId)
  const follow = (path?: string) => {
    // Shells repeat this with every prompt, which must not undo a click in the file tree.
    if (path && path !== get().sessions[sessionId]?.cwd) setCwd(sessionId, path)
  }
  term.parser.registerOscHandler(7, (data) => {
    const path = parseCwd(data, isWindowsShell())
    follow(path)
    return true
  })
  // The variant of ConEmu and Windows Terminal, which our prompt for cmd.exe uses.
  term.parser.registerOscHandler(9, (data) => {
    if (!data.startsWith('9;') || !isWindowsShell()) return false
    follow(parseDrivePath(data.slice(2)))
    return true
  })

  const connect = () => {
    const session = get().sessions[sessionId]
    if (!session) return
    fit.fit()
    void call('session:connect', sessionId, session.profile, { cols: term.cols, rows: term.rows }).catch(
      report,
    )
  }

  term.onData((data) => {
    const status = get().sessions[sessionId]?.status
    if (status === 'connected') send('session:write', sessionId, data)
    else if (status === 'closed' && data === '\r') connect()
  })
  term.onBinary((data) => send('session:write', sessionId, data))
  term.onResize(({ cols, rows }) => send('session:resize', sessionId, cols, rows))
  const offData = on('session:data', (id, data) => {
    if (id === sessionId) term.write(data, () => send('session:ack', sessionId, data.length))
  })
  const offState = on('session:state', (id, state) => {
    if (id !== sessionId || state.status !== 'closed') return
    // Leave full-screen programs and reset modes that the shell cannot reset anymore.
    const leave = term.buffer.active.type === 'alternate' ? '\x1b[?1049l' : ''
    term.write(`${leave}\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?2004l\x1b[?25h\x1b[0m\r\n`)
  })

  const onMenu = (event: MouseEvent) => {
    event.preventDefault()
    const link = hovered
    set({
      menu: {
        x: event.clientX,
        y: event.clientY,
        items: [
          ...(link
            ? [
                {
                  label: translate('copyLink'),
                  icon: <Link />,
                  run: () => void call('app:clipboardWrite', link),
                },
              ]
            : []),
          {
            label: translate('copy'),
            icon: <Copy />,
            shortcut: shortcutLabel('C'),
            disabled: !term.hasSelection(),
            run: copy,
          },
          { label: translate('paste'), icon: <ClipboardPaste />, shortcut: shortcutLabel('V'), run: paste },
          { label: translate('find'), icon: <Search />, shortcut: shortcutLabel('F'), run: openSearch },
          { label: translate('clear'), icon: <Eraser />, run: () => term.clear() },
          'separator',
          {
            label: translate('splitRight'),
            icon: <Columns2 />,
            shortcut: shortcutLabel('D'),
            run: () => duplicateActive('right'),
          },
          {
            label: translate('splitDown'),
            icon: <Rows2 />,
            shortcut: shortcutLabel('E'),
            run: () => duplicateActive('below'),
          },
        ],
      },
    })
  }
  host.addEventListener('contextmenu', onMenu)

  const observer = new ResizeObserver(() => {
    if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit()
  })
  observer.observe(host)
  terminals.set(sessionId, { focus: () => term.focus(), connect })

  return {
    term,
    search,
    connect,
    dispose() {
      observer.disconnect()
      host.removeEventListener('contextmenu', onMenu)
      host.removeEventListener('paste', onPaste, { capture: true })
      offData()
      offState()
      terminals.delete(sessionId)
      term.dispose()
    },
  }
}

export function TerminalPanel({ api, params: { sessionId } }: IDockviewPanelProps<TerminalParams>) {
  const t = useT()
  const host = useRef<HTMLDivElement>(null)
  const [handle, setHandle] = useState<Handle>()
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const [dropping, setDropping] = useState(false)
  const session = useStore((s) => s.sessions[sessionId])
  const fontSize = useStore((s) => s.settings.fontSize)
  const { theme, fontFamily } = useTerminalLook()
  useShown(api, sessionId)

  useEffect(() => {
    let disposed = false
    let created: ReturnType<typeof createTerminal> | undefined
    // The size of a cell is measured only once, so the font has to be there first.
    void document.fonts.load("13px 'JetBrains Mono Variable'").finally(() => {
      if (disposed || !host.current) return
      created = createTerminal(host.current, sessionId, () => setSearching(true))
      setHandle(created)
      if (get().sessions[sessionId]?.status === 'connecting') created.connect()
      if (api.isActive) created.term.focus()
    })
    return () => {
      disposed = true
      created?.dispose()
    }
  }, [api, sessionId])

  useEffect(() => {
    if (!handle) return
    handle.term.options.theme = theme
    handle.term.options.fontFamily = fontFamily
    handle.term.options.fontSize = fontSize
    // A new cell size needs a new grid. The observer only sees changes of the element.
    const { term } = handle
    const fit = new FitAddon()
    term.loadAddon(fit)
    fit.fit()
    fit.dispose()
  }, [handle, theme, fontFamily, fontSize])

  useEffect(() => {
    const subscription = api.onDidActiveChange(({ isActive }) => {
      if (isActive) handle?.term.focus()
    })
    return () => subscription.dispose()
  }, [api, handle])

  // A new panel is still hidden when its terminal is created and cannot take the focus yet.
  const status = session?.status
  useEffect(() => {
    if (status === 'connected' && api.isActive) handle?.term.focus()
  }, [api, handle, status])

  const closeSearch = () => {
    setSearching(false)
    handle?.search.clearDecorations()
    handle?.term.focus()
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop target
    <div
      className="terminal-panel"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files') || session?.status !== 'connected') return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropping(false)
      }}
      onDrop={(event) => {
        if (!dropping) return
        event.preventDefault()
        setDropping(false)
        if (isLocal(sessionId)) {
          // As in other terminals: the paths are typed, so that they can be used in a command.
          const paths = [...event.dataTransfer.files].map((f) => window.termside.pathForFile(f))
          if (paths.some(hasControls)) return toast(t('unsafePath'), 'error')
          const quote = get().platform === 'win32' ? (p: string) => `"${p}"` : shellQuote
          handle?.term.paste(`${paths.filter(Boolean).map(quote).join(' ')} `)
          handle?.term.focus()
          return
        }
        void upload(sessionId, event.dataTransfer.files, session?.cwd ?? '.')
      }}
    >
      <div className="terminal-host" ref={host} data-session={sessionId} />
      {searching && (
        <form
          className="terminal-search"
          onSubmit={(event) => {
            event.preventDefault()
            handle?.search.findPrevious(query)
          }}
          onKeyDown={(event) => event.key === 'Escape' && closeSearch()}
        >
          <Search size={13} />
          <input
            // biome-ignore lint/a11y/noAutofocus: opened by the user in order to type
            autoFocus
            value={query}
            placeholder={t('find')}
            onChange={(event) => {
              setQuery(event.target.value)
              handle?.search.findPrevious(event.target.value, { incremental: true })
            }}
          />
          <button type="submit" className="icon-button small">
            <ArrowUp size={13} />
          </button>
          <button type="button" className="icon-button small" onClick={() => handle?.search.findNext(query)}>
            <ArrowDown size={13} />
          </button>
          <button type="button" className="icon-button small" title={t('close')} onClick={closeSearch}>
            <X size={13} />
          </button>
        </form>
      )}
      {session?.status === 'connecting' && (
        <div className="terminal-connecting">
          <span className="spinner" /> {t('connecting')}
        </div>
      )}
      {session?.status === 'closed' && (
        <div className="terminal-closed" role="status">
          <Unplug size={16} />
          <div>
            <strong>{session.error ? t('disconnected') : t('sessionEnded')}</strong>
            {session.error && <span>{session.error}</span>}
          </div>
          <button type="button" className="button primary" onClick={() => handle?.connect()}>
            <RotateCw size={13} /> {t('reconnect')}
          </button>
          <small>{t('reconnectHint')}</small>
        </div>
      )}
      {dropping && (
        <div className="drop-hint">
          {isLocal(sessionId) ? t('insertPath') : t('dropHere', session?.cwd ?? '~')}
        </div>
      )}
    </div>
  )
}
