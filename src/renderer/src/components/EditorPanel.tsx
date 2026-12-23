import { indentWithTab } from '@codemirror/commands'
import {
  type LanguageSupport,
  StreamLanguage,
  type StreamParser,
  syntaxHighlighting,
} from '@codemirror/language'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark'
import { EditorView, keymap } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import type { IDockviewPanelProps } from 'dockview-react'
import { Lock, RotateCw, Save, ShieldAlert, TriangleAlert, Unplug } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { type TextFile, wslDistro } from '../../../shared/types'
import { connectSession, type EditorParams, setDirty } from '../lib/actions'
import { type ApiError, call } from '../lib/api'
import { hasSudo, isConnected } from '../lib/files'
import { basename } from '../lib/format'
import { useT } from '../lib/i18n'
import { useShown } from '../lib/shown'
import { confirm, get, toast, useStore } from '../lib/store'
import { useDarkTerminal, useSkin } from '../lib/theme'

const legacy = (load: () => Promise<StreamParser<unknown>>) => async () => StreamLanguage.define(await load())

/** Languages are loaded on demand. The first matching pattern wins. */
const languages: [RegExp, string, () => Promise<LanguageSupport | Extension>][] = [
  [/\.ya?ml$/i, 'YAML', async () => (await import('@codemirror/lang-yaml')).yaml()],
  [/\.(json|jsonc)$|^\.prettierrc$/i, 'JSON', async () => (await import('@codemirror/lang-json')).json()],
  [/\.pyw?$/i, 'Python', async () => (await import('@codemirror/lang-python')).python()],
  [
    /\.[cm]?[jt]sx?$/i,
    'JavaScript',
    async () => (await import('@codemirror/lang-javascript')).javascript({ jsx: true, typescript: true }),
  ],
  [/\.(html?|vue|php)$/i, 'HTML', async () => (await import('@codemirror/lang-html')).html()],
  [/\.(xml|svg|plist)$/i, 'XML', async () => (await import('@codemirror/lang-xml')).xml()],
  [/\.(css|scss|less)$/i, 'CSS', async () => (await import('@codemirror/lang-css')).css()],
  [/\.(md|markdown)$/i, 'Markdown', async () => (await import('@codemirror/lang-markdown')).markdown()],
  [/\.sql$/i, 'SQL', async () => (await import('@codemirror/lang-sql')).sql()],
  [
    /dockerfile|containerfile/i,
    'Dockerfile',
    legacy(async () => (await import('@codemirror/legacy-modes/mode/dockerfile')).dockerFile),
  ],
  [/\.toml$/i, 'TOML', legacy(async () => (await import('@codemirror/legacy-modes/mode/toml')).toml)],
  [/\.lua$/i, 'Lua', legacy(async () => (await import('@codemirror/legacy-modes/mode/lua')).lua)],
  [/\.(pl|pm)$/i, 'Perl', legacy(async () => (await import('@codemirror/legacy-modes/mode/perl')).perl)],
  [
    /\.(rb|gemspec)$|^(gem|rake|vagrant)file$/i,
    'Ruby',
    legacy(async () => (await import('@codemirror/legacy-modes/mode/ruby')).ruby),
  ],
  [/\.go$/i, 'Go', legacy(async () => (await import('@codemirror/legacy-modes/mode/go')).go)],
  [/\.rs$/i, 'Rust', legacy(async () => (await import('@codemirror/legacy-modes/mode/rust')).rust)],
  [
    /\/(nginx|sites-(available|enabled))\/|nginx.*\.conf$/i,
    'nginx',
    legacy(async () => (await import('@codemirror/legacy-modes/mode/nginx')).nginx),
  ],
  [
    /\.(sh|bash|zsh|fish|ksh)$|\/\.?(bash|zsh)?(rc|_profile|_aliases|env|_logout)$|\/\.?profile$/i,
    'Shell',
    legacy(async () => (await import('@codemirror/legacy-modes/mode/shell')).shell),
  ],
  [
    /\.(conf|cfg|cnf|ini|env|properties|service|timer|socket|mount|network|desktop|repo)$|\/etc\/|\/\.env/i,
    'Config',
    legacy(async () => (await import('@codemirror/legacy-modes/mode/properties')).properties),
  ],
]

function detectLanguage(path: string, content: string) {
  // Patterns are written either for the file name or for the whole path.
  const found = languages.find(([pattern]) => pattern.test(basename(path)) || pattern.test(path))
  if (found && found[1] !== 'Config') return found
  if (/^#!.*\b(ba|z|k|da)?sh\b/.test(content)) return languages.find(([, name]) => name === 'Shell')
  if (/^#!.*\bpython/.test(content)) return languages.find(([, name]) => name === 'Python')
  return found
}

type Problem = 'conflict' | 'permission' | null

export function EditorPanel({ api, params }: IDockviewPanelProps<EditorParams>) {
  const { sessionId, path } = params
  const t = useT()
  const dark = useDarkTerminal()
  const monoFont = useSkin()?.monoFont
  const fontSize = useStore((s) => s.settings.fontSize)
  const session = useStore((s) => s.sessions[sessionId])
  const dirty = useStore((s) => s.dirtyPanels.includes(api.id))
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView>(undefined)
  const [appearance] = useState(() => new Compartment())
  const [file, setFile] = useState<TextFile>()
  const [error, setError] = useState<ApiError>()
  const [problem, setProblem] = useState<Problem>(null)
  const [saving, setSaving] = useState(false)
  const [cursor, setCursor] = useState({ line: 1, column: 1 })

  const look = (): Extension => [
    EditorView.theme({ '&': { fontSize: `${fontSize}px` } }, { dark }),
    dark ? syntaxHighlighting(oneDarkHighlightStyle) : [],
  ]

  const load = async (sudo: boolean) => {
    setError(undefined)
    setProblem(null)
    try {
      setFile(await call('fs:readText', sessionId, path, sudo))
      setDirty(api.id, false)
    } catch (e) {
      setError(e as ApiError)
    }
  }

  // Restored editors wait for their connection, and until they are visible, because reading
  // with sudo may ask for a password.
  const shown = useShown(api, sessionId)
  const connected = session?.status === 'connected'
  useEffect(() => {
    if (shown && connected && !file) void load(params.sudo)
  }, [shown, connected])

  /** The original connection may be gone, but another tab may be connected to the same server. */
  const findSession = (): string => {
    if (isConnected(sessionId) || !session) return sessionId
    const { host, port, username } = session.profile
    const other = Object.values(get().sessions).find(
      ({ profile: p, status }) =>
        status === 'connected' &&
        p.host === host &&
        p.port === port &&
        p.username === username &&
        // Every distribution of WSL has its own files.
        wslDistro(p) === wslDistro(session.profile),
    )
    return other?.id ?? sessionId
  }

  const save = async (options: { sudo?: boolean; force?: boolean } = {}) => {
    const editor = view.current
    if (!editor || !file || saving) return
    const doc = editor.state.doc
    const sudo = options.sudo ?? file.sudo
    setSaving(true)
    try {
      const version = await call('fs:writeText', findSession(), {
        path,
        content: editor.state.sliceDoc(),
        encoding: file.encoding,
        sudo,
        expected: options.force ? undefined : { mtime: file.mtime, size: file.size },
      })
      Object.assign(file, version, { sudo })
      setProblem(null)
      // The user may have continued to type while the file was being saved.
      setDirty(api.id, !editor.state.doc.eq(doc))
      toast(`${t('saved')}: ${basename(path)}`)
    } catch (e) {
      const { code, message } = e as ApiError
      if (code === 'ECONFLICT') setProblem('conflict')
      else if (code === 'EACCES' && !sudo) setProblem('permission')
      else if (code !== 'ECANCELLED') toast(message, 'error')
    } finally {
      setSaving(false)
    }
  }
  const onSave = useEffectEvent(() => void save())

  const reload = async () => {
    if (dirty && problem !== 'conflict') {
      const ok = await confirm({
        title: t('unsaved'),
        text: t('unsavedText', basename(path)),
        action: t('discard'),
        danger: true,
      })
      if (!ok) return
    }
    await load(file?.sudo ?? params.sudo)
  }

  useEffect(() => {
    if (!file || !host.current) return
    // CodeMirror normalizes line breaks. Pure CRLF files use CRLF as their separator, for all
    // others only LF counts, so that stray carriage returns are kept.
    const crlf = /\r\n/.test(file.content) && !/(^|[^\r])\n/.test(file.content)
    const language = new Compartment()
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: file.content,
        extensions: [
          EditorState.lineSeparator.of(crlf ? '\r\n' : '\n'),
          basicSetup,
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                onSave()
                return true
              },
            },
            indentWithTab,
          ]),
          language.of([]),
          appearance.of(look()),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) setDirty(api.id, true)
            if (update.selectionSet || update.docChanged) {
              const { head } = update.state.selection.main
              const line = update.state.doc.lineAt(head)
              setCursor({ line: line.number, column: head - line.from + 1 })
            }
          }),
        ],
      }),
    })
    view.current = editor
    void detectLanguage(path, file.content)?.[2]().then((extension) => {
      if (view.current === editor) editor.dispatch({ effects: language.reconfigure(extension) })
    })
    if (api.isActive) editor.focus()
    return () => {
      view.current = undefined
      editor.destroy()
    }
  }, [file])

  useEffect(() => {
    view.current?.dispatch({ effects: appearance.reconfigure(look()) })
    view.current?.requestMeasure() // the characters may have another width
  }, [dark, monoFont, fontSize])

  if (!file && !connected && session) {
    return (
      <div className="editor-message">
        {session.status === 'closed' ? (
          <>
            <Unplug size={28} />
            <p>{session.error ?? t('disconnected')}</p>
            <code>{path}</code>
            <button type="button" className="button primary" onClick={() => connectSession(sessionId)}>
              {t('reconnect')}
            </button>
          </>
        ) : (
          <>
            <span className="spinner" />
            <p>{t('connecting')}</p>
          </>
        )}
      </div>
    )
  }

  if (error) {
    const denied = error.code === 'EACCES'
    return (
      <div className="editor-message">
        {denied ? <Lock size={28} /> : <TriangleAlert size={28} />}
        <p>{denied ? t('noPermission') : error.code === 'EBINARY' ? t('binaryFile') : error.message}</p>
        <code>{path}</code>
        {denied && hasSudo(sessionId) ? (
          <button type="button" className="button primary" onClick={() => load(true)}>
            {t('openWithSudo')}
          </button>
        ) : (
          <button type="button" className="button" onClick={() => load(params.sudo)}>
            {t('reload')}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="editor-panel">
      <div className="editor-bar">
        <span className="editor-path" title={path}>
          {path}
        </span>
        {file?.sudo && <span className="badge">sudo</span>}
        <button type="button" className="icon-button small" title={t('reload')} onClick={reload}>
          <RotateCw size={13} />
        </button>
        <button
          type="button"
          className="button primary small"
          disabled={!dirty || saving}
          title={`${t('save')} (${get().platform === 'darwin' ? '⌘S' : 'Ctrl+S'})`}
          onClick={() => save()}
        >
          <Save size={13} /> {t('save')}
        </button>
      </div>
      {problem && (
        <div className="editor-problem" role="alert">
          <ShieldAlert size={15} />
          <span>{problem === 'conflict' ? t('conflict') : t('noPermission')}</span>
          {problem === 'conflict' ? (
            <>
              <button type="button" className="button small" onClick={reload}>
                {t('reload')}
              </button>
              <button type="button" className="button danger small" onClick={() => save({ force: true })}>
                {t('overwrite')}
              </button>
            </>
          ) : (
            hasSudo(sessionId) && (
              <button type="button" className="button primary small" onClick={() => save({ sudo: true })}>
                {t('saveWithSudo')}
              </button>
            )
          )}
        </div>
      )}
      <div className="editor-host" ref={host} />
      {file && (
        <div className="editor-foot">
          <span>
            {cursor.line}:{cursor.column}
          </span>
          <span>{detectLanguage(path, file.content)?.[1] ?? 'Text'}</span>
          <span>{file.encoding === 'utf8' ? 'UTF-8' : 'Latin-1'}</span>
        </div>
      )}
    </div>
  )
}
