import type { DockviewApi } from 'dockview-react'
import { COLORS } from '../../../shared/colors'
import {
  DEFAULT_PORTS,
  hasLocalFiles,
  isDesktop,
  type Profile,
  protocolOf,
  wslDistro,
} from '../../../shared/types'
import { ApiError, call, on, send } from './api'
import { dropTree, getTree, navigate, navigateTo, refresh, report } from './files'
import { basename, cdCommand, formatBytes, parseTarget } from './format'
import { t } from './i18n'
import { confirm, get, set, toast, updateSession } from './store'
import { rememberWorkspace, restoreWorkspace } from './workspace'

export type Direction = 'right' | 'below'
export interface TerminalParams {
  sessionId: string
}
export interface EditorParams {
  sessionId: string
  path: string
  sudo: boolean
}

const HISTORY = 60

let dock: DockviewApi | undefined
/** What tabs offer to other parts of the app, by their session. */
export interface TabHandle {
  focus(): void
  connect(): void
  /** Only remote desktops have it, because the system keeps these keys for itself. */
  sendCtrlAltDel?(): void
}
export const terminals = new Map<string, TabHandle>()

/** Does nothing if the active tab is an editor. */
export const focusTerminal = () => terminals.get(get().activePanel ?? '')?.focus()

export function attachDock(api: DockviewApi): void {
  dock = api
  api.onDidActivePanelChange(({ panel }) => {
    const sessionId = (panel?.params as TerminalParams | undefined)?.sessionId
    set({ activePanel: panel?.id, activeSession: sessionId })
  })
  api.onDidRemovePanel((panel) => {
    const { sessionId } = panel.params as TerminalParams
    setDirty(panel.id, false)
    // The connection stays open as long as a terminal or an editor needs it.
    if (api.panels.some((p) => (p.params as TerminalParams).sessionId === sessionId)) return
    void call('session:close', sessionId)
    dropTree(sessionId)
    set((s) => {
      const { [sessionId]: _gone, ...sessions } = s.sessions
      return { sessions }
    })
  })
  void started.then(() => {
    if (get().settings.restoreTabs) restoreWorkspace(api)
    rememberWorkspace(api) // not earlier, or the empty start would replace the saved tabs
  })
}

/** Connects a session again, or for the first time after its tabs were restored. */
export function connectSession(id: string): void {
  const session = get().sessions[id]
  if (!session) return
  updateSession(id, { status: 'connecting', error: undefined })
  const terminal = terminals.get(id)
  if (terminal) terminal.connect()
  // A terminal that is still being created connects by itself. Without one, an editor needs
  // the connection.
  else if (!dock?.getPanel(id)) {
    void call('session:connect', id, session.profile, { cols: 80, rows: 24 }).catch(report)
  }
}

export function newProfile(patch: Partial<Profile> = {}): Profile {
  return {
    id: crypto.randomUUID(),
    name: '',
    group: '',
    host: '',
    port: 22,
    username: 'root',
    auth: 'password',
    color: COLORS[get().profiles.length % COLORS.length] as string,
    ...patch,
  }
}

/** The host is not a valid name, so that it never equals the target of a real connection. */
export const LOCAL: Profile = {
  id: 'local',
  name: '',
  group: '',
  host: '',
  port: 0,
  username: '',
  auth: 'agent',
  color: '#8a94a8',
  local: true,
}

/** Opens the shell that is chosen in the settings. */
export const openLocal = () => openSession(localProfile())

export function localProfile(): Profile {
  const { shells, settings } = get()
  if (shells.length === 0) return LOCAL
  // The chosen one may have been removed from the computer.
  const shell = shells.find((s) => s === settings.localShell) ?? shells[0]
  return { ...LOCAL, shell }
}

export function shellLabel(shell: string): string {
  if (shell.startsWith('wsl:')) return `${shell.slice(4)} (WSL)`
  if (shell === 'cmd') return t('commandPrompt')
  return shell === 'pwsh' ? 'PowerShell 7' : 'Windows PowerShell'
}

export function profileLabel(p: Profile): string {
  if (!p.local) return p.name || targetOf(p)
  if (!p.shell) return t('localTerminal')
  const distro = wslDistro(p)
  if (distro) return distro
  return p.admin ? t('asAdmin', shellLabel(p.shell)) : shellLabel(p.shell)
}

/** Finds the shells of this computer. Distributions of WSL may be added while the app is running. */
export const loadShells = async () => set({ shells: await call('app:shells') })

/** What a connection leads to, independent of its name. */
export const targetOf = (p: Profile) =>
  p.local
    ? t('thisComputer')
    : `${isDesktop(p) ? `${p.protocol}://` : ''}${p.username && `${p.username}@`}${p.host}${
        p.port === DEFAULT_PORTS[protocolOf(p)] ? '' : `:${p.port}`
      }`

export function openSession(profile: Profile, direction?: Direction): void {
  if (!dock) return
  const id = crypto.randomUUID()
  set((s) => ({
    sessions: { ...s.sessions, [id]: { id, profile, status: 'connecting', history: [] } },
    ...(!isDesktop(profile) && { sidebarView: 'files' }),
  }))
  const reference = dock.activeGroup
  dock.addPanel<TerminalParams>({
    id,
    component: 'terminal',
    title: profileLabel(profile),
    params: { sessionId: id },
    // Terminals must stay in the DOM while their tab is hidden.
    renderer: 'always',
    minimumWidth: 200,
    minimumHeight: 100,
    ...(direction && reference && { position: { referenceGroup: reference, direction } }),
  })
}

export function quickConnect(text: string): boolean {
  const target = parseTarget(text)
  if (!target) return false
  const saved = get().profiles.find(
    (p) =>
      protocolOf(p) === target.protocol &&
      p.host === target.host &&
      p.port === target.port &&
      (p.username === target.username || (isDesktop(p) && !target.username)),
  )
  openSession(saved ?? newProfile(target))
  return true
}

/** Opens another connection to the server of the active tab. */
export function duplicateActive(direction?: Direction): void {
  const session = get().sessions[get().activeSession ?? '']
  if (session) openSession(session.profile, direction)
  else editProfile()
}

export function openEditor(sessionId: string, path: string, sudo = false): void {
  if (!dock) return
  const id = `editor:${sessionId}:${path}`
  const existing = dock.getPanel(id)
  if (existing) {
    existing.api.setActive()
    return
  }
  dock.addPanel<EditorParams>({
    id,
    component: 'editor',
    title: basename(path),
    params: { sessionId, path, sudo },
    renderer: 'always',
    minimumWidth: 200,
    minimumHeight: 100,
  })
}

export async function closePanel(id: string | undefined): Promise<void> {
  const panel = id && dock?.getPanel(id)
  if (!panel) return
  if (get().dirtyPanels.includes(panel.id)) {
    const discard = await confirm({
      title: t('unsaved'),
      text: t('unsavedText', panel.title ?? ''),
      action: t('discard'),
      danger: true,
    })
    if (!discard) return
  }
  panel.api.close()
}

export const nextPanel = (step: 1 | -1) =>
  step > 0 ? dock?.activateNext({ includePanel: true }) : dock?.activatePrevious({ includePanel: true })

export function setDirty(panelId: string, dirty: boolean): void {
  const { dirtyPanels } = get()
  if (dirtyPanels.includes(panelId) === dirty) return
  const next = dirty ? [...dirtyPanels, panelId] : dirtyPanels.filter((p) => p !== panelId)
  set({ dirtyPanels: next })
  void call('app:setDirtyCount', next.length)
}

export function changeDirectory(sessionId: string, path: string): void {
  const profile = get().sessions[sessionId]?.profile
  const windows = get().platform === 'win32' && !!profile && hasLocalFiles(profile)
  const shell = !windows ? 'posix' : profile.shell === 'cmd' ? 'cmd' : 'powershell'
  const command = cdCommand(path, shell)
  if (!command) {
    toast(t('unsafePath'), 'error')
    return
  }
  send('session:write', sessionId, `${command}\r`)
  dock?.getPanel(sessionId)?.api.setActive()
  terminals.get(sessionId)?.focus()
}

export function editProfile(profile?: Profile): void {
  set({ dialog: { kind: 'profile', profile: profile ?? newProfile(), isNew: !profile } })
}

export async function openForwards(profile: Profile): Promise<void> {
  const forwards = await call('forwards:get', profile.id)
  set((s) => ({
    forwards: { ...s.forwards, [profile.id]: forwards },
    dialog: { kind: 'forwards', profile },
  }))
}

export async function openImport(): Promise<void> {
  try {
    set({ dialog: { kind: 'import', preview: await call('sshConfig:read') } })
  } catch (error) {
    report(error)
  }
}

export async function deleteProfile(profile: Profile): Promise<void> {
  const ok = await confirm({
    title: t('deleteConnection', profileLabel(profile)),
    text: t('deleteConnectionText'),
    action: t('delete'),
    danger: true,
  })
  if (ok) set({ profiles: await call('profiles:delete', profile.id) })
}

export function setCwd(sessionId: string, path: string): void {
  updateSession(sessionId, { cwd: path })
  if (getTree(sessionId).follow) void navigate(sessionId, path)
}

const patchUpdate = (patch: Partial<NonNullable<ReturnType<typeof get>['update']>>) =>
  set((s) => (s.update ? { update: { ...s.update, ...patch } } : {}))

/** If the app cannot do it, the user still gets the link to download it. */
function updateFailed(error: unknown): void {
  patchUpdate({ state: undefined, canInstall: false })
  toast(t('updateFailed', error instanceof Error ? error.message : String(error)), 'error')
}

export async function loadUpdate(): Promise<void> {
  patchUpdate({ state: 'loading', percent: 0 })
  try {
    await call('update:prepare')
    patchUpdate({ state: 'ready' })
  } catch (error) {
    if (error instanceof ApiError && error.code === 'ECANCELLED') patchUpdate({ state: undefined })
    else updateFailed(error)
  }
}

export const installUpdate = () => call('update:install').catch(updateFailed)

async function checkForUpdate(): Promise<void> {
  if (!get().settings.checkUpdates) return
  // Being offline is no reason to bother anyone.
  const update = await call('update:find').catch(() => null)
  if (update) set({ update })
}

/** Connects the messages of the main process with the store. */
async function init(): Promise<void> {
  on('session:state', (id, state) => {
    updateSession(id, { error: undefined, ...state })
    // Shows the home folder even if the server cannot report a working directory.
    const profile = get().sessions[id]?.profile
    const hasFiles = profile && !isDesktop(profile)
    if (state.status === 'connected' && hasFiles && !getTree(id).root) void navigateTo(id, '~')
    if (state.status === 'closed') updateSession(id, { stats: undefined, history: [] })
  })
  on('session:cwd', setCwd)
  on('session:info', (id, info) => updateSession(id, { info }))
  on('session:stats', (id, stats) => {
    const history = get().sessions[id]?.history ?? []
    const sample = { cpu: stats.cpu ?? 0, memory: (stats.memUsed / (stats.memTotal || 1)) * 100 }
    updateSession(id, {
      stats,
      history: stats.cpu === undefined ? history : [...history.slice(1 - HISTORY), sample],
    })
  })
  on('forwards:update', (profileId, forwards) =>
    set((s) => ({ forwards: { ...s.forwards, [profileId]: forwards } })),
  )
  on('desktop:files', (id, { state, label, size, error }) => {
    if (state === 'ready') toast(t('filesReady', label))
    else if (state === 'failed') toast(`${t('filesFailed')}: ${error}`, 'error')
    else {
      toast(t('filesCopied', label, formatBytes(size)), 'info', {
        label: t('downloadUpdate'),
        run: () => void call('desktop:fetchFiles', id).catch(report),
      })
    }
  })
  on('transfer:update', (transfer) => {
    set((s) => ({
      transfers: s.transfers.some((x) => x.id === transfer.id)
        ? s.transfers.map((x) => (x.id === transfer.id ? transfer : x))
        : [transfer, ...s.transfers].slice(0, 30),
    }))
    if (transfer.state === 'done' && transfer.remoteDir) void refresh(transfer.sessionId)
  })
  on('update:progress', (percent) => patchUpdate({ percent }))
  on('prompt:request', (request) => set((s) => ({ prompts: [...s.prompts, request] })))
  on('prompt:cancel', (id) => set((s) => ({ prompts: s.prompts.filter((p) => p.id !== id) })))

  try {
    const [info, profiles] = await Promise.all([call('app:info'), call('profiles:list')])
    set({ ...info, profiles })
    void checkForUpdate()
    if (info.platform === 'win32') await loadShells()
  } catch (error) {
    toast(String(error), 'error')
  }
}

const started = init()
