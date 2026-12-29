import type { ReactNode } from 'react'
import { create } from 'zustand'
import type {
  ForwardView,
  ImportPreview,
  Profile,
  PromptRequest,
  ServerInfo,
  ServerStats,
  SessionState,
  Transfer,
  Update,
} from '../../../shared/types'
import { defaultLanguage, type Language } from './i18n'
import type { Skin } from './skins'

export interface SessionView extends Omit<SessionState, 'status'> {
  id: string
  /** `idle`: restored after a start and not connected before one of its tabs is shown. */
  status: SessionState['status'] | 'idle'
  profile: Profile
  cwd?: string
  info?: ServerInfo
  stats?: ServerStats
  /** Recent CPU and memory usage in percent, oldest first. */
  history: { cpu: number; memory: number }[]
}

export interface Settings {
  /** Or the id of a skin. */
  theme: 'system' | 'dark' | 'light' | (string & {})
  skins: Skin[]
  language: Language
  fontSize: number
  showHidden: boolean
  sidebarOpen: boolean
  sidebarWidth: number
  restoreTabs: boolean
  checkUpdates: boolean
  /** The user closed the message about this version. */
  dismissedUpdate?: string
  /** The shell of local terminals, on Windows. */
  localShell?: string
}

export interface MenuItem {
  label: string
  icon?: ReactNode
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  run(): void
}

export type Dialog =
  | { kind: 'profile'; profile: Profile; isNew: boolean }
  | { kind: 'settings' }
  | { kind: 'skin'; skin: Skin; isNew: boolean }
  | { kind: 'import'; preview: ImportPreview }
  | { kind: 'forwards'; profile: Profile }
  | {
      kind: 'confirm'
      title: string
      text: string
      action: string
      danger?: boolean
      done(ok: boolean): void
    }
  | { kind: 'input'; title: string; value: string; action: string; done(value: string | null): void }

export interface Toast {
  id: number
  text: string
  tone: 'info' | 'error'
  action?: ToastAction
}

interface ToastAction {
  label: string
  run(): void
}

interface State {
  platform: string
  version: string
  /** A newer version, and how far its installation is. */
  update?: Update & { state?: 'loading' | 'ready'; percent?: number }
  canStoreSecrets: boolean
  /** The local shells to choose from. Empty if there is only the default one. */
  shells: string[]
  profiles: Profile[]
  sessions: Record<string, SessionView>
  /** The session that the sidebar and the status bar belong to. */
  activeSession?: string
  activePanel?: string
  dirtyPanels: string[]
  sidebarView: 'connections' | 'files'
  transfers: Transfer[]
  /** Port forwards by the id of their connection. */
  forwards: Record<string, ForwardView[]>
  prompts: PromptRequest[]
  dialog?: Dialog
  menu?: { x: number; y: number; items: (MenuItem | 'separator')[] }
  toasts: Toast[]
  settings: Settings
  /** The unsaved state of the skin that is being edited. */
  skinPreview?: Skin
}

const SETTINGS_KEY = 'settings'

function loadSettings(): Settings {
  const defaults: Settings = {
    theme: 'system',
    skins: [],
    language: defaultLanguage(),
    fontSize: 13,
    showHidden: true,
    sidebarOpen: true,
    sidebarWidth: 290,
    restoreTabs: true,
    checkUpdates: true,
  }
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') }
  } catch {
    return defaults
  }
}

export const useStore = create<State>(() => ({
  platform: '',
  version: '',
  canStoreSecrets: true,
  shells: [],
  profiles: [],
  sessions: {},
  dirtyPanels: [],
  sidebarView: 'connections',
  transfers: [],
  forwards: {},
  prompts: [],
  toasts: [],
  settings: loadSettings(),
}))

export const { getState: get, setState: set } = useStore

export function updateSettings(patch: Partial<Settings>): void {
  set((s) => ({ settings: { ...s.settings, ...patch } }))
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(get().settings))
}

export const FONT_SIZES = { min: 9, max: 24 }

export const setFontSize = (size: number) =>
  updateSettings({ fontSize: Math.min(FONT_SIZES.max, Math.max(FONT_SIZES.min, size)) })

export function updateSession(id: string, patch: Partial<SessionView>): void {
  set((s) => {
    const session = s.sessions[id]
    return session ? { sessions: { ...s.sessions, [id]: { ...session, ...patch } } } : {}
  })
}

let toastId = 0
export function toast(text: string, tone: Toast['tone'] = 'info', action?: ToastAction): void {
  const id = ++toastId
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, tone, action }] }))
  setTimeout(() => dismissToast(id), action ? 15_000 : tone === 'error' ? 8000 : 4000)
}

export const dismissToast = (id: number) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }))

export const confirm = (options: { title: string; text: string; action: string; danger?: boolean }) =>
  new Promise<boolean>((done) => set({ dialog: { kind: 'confirm', ...options, done } }))

export const input = (options: { title: string; value: string; action: string }) =>
  new Promise<string | null>((done) => set({ dialog: { kind: 'input', ...options, done } }))
