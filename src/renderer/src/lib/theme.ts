import type { ITheme } from '@xterm/xterm'
import { useEffect, useMemo, useState } from 'react'
import { call } from './api'
import { ANSI_COLORS, isDark, isDarkColor, type Skin, skinTerminal, skinVariables } from './skins'
import { useStore } from './store'

const MONO = "'JetBrains Mono Variable', 'Cascadia Mono', Menlo, Consolas, monospace"
const systemDark = window.matchMedia('(prefers-color-scheme: dark)')

/** The skin in use, or the one that is being edited. */
export const useSkin = (): Skin | undefined =>
  useStore((s) => s.skinPreview ?? s.settings.skins.find((skin) => skin.id === s.settings.theme))

export function useDark(): boolean {
  const theme = useStore((s) => s.settings.theme)
  const skin = useSkin()
  const [system, setSystem] = useState(systemDark.matches)
  useEffect(() => {
    const update = () => setSystem(systemDark.matches)
    systemDark.addEventListener('change', update)
    return () => systemDark.removeEventListener('change', update)
  }, [])
  if (skin) return isDark(skin)
  return theme === 'dark' || theme === 'light' ? theme === 'dark' : system
}

/** The background of the terminal, which is also that of the editor. */
export function useDarkTerminal(): boolean {
  const dark = useDark()
  const skin = useSkin()
  return skin ? isDarkColor(skin.colors.terminalBackground) : dark
}

/** Applies the theme to the document and to the native window controls. */
export function useApplyTheme(): void {
  const dark = useDark()
  const skin = useSkin()
  const language = useStore((s) => s.settings.language)
  useEffect(() => {
    const root = document.documentElement
    root.dataset.theme = dark ? 'dark' : 'light'
    const variables = Object.entries(skin ? skinVariables(skin) : {})
    for (const [name, value] of variables) root.style.setProperty(name, value)
    const style = getComputedStyle(root)
    void call('app:setAppearance', {
      dark,
      background: style.getPropertyValue('--bg').trim(),
      foreground: style.getPropertyValue('--text-2').trim(),
    })
    return () => {
      for (const [name] of variables) root.style.removeProperty(name)
    }
  }, [dark, skin])
  useEffect(() => {
    document.documentElement.lang = language
  }, [language])
}

/** Colors and font of the terminals. */
export function useTerminalLook(): { theme: ITheme; fontFamily: string } {
  const dark = useDark()
  const skin = useSkin()
  const theme = useMemo(
    () => (skin ? skinTerminal(skin) : terminalThemes[dark ? 'dark' : 'light']),
    [dark, skin],
  )
  return {
    theme,
    fontFamily: skin?.monoFont ? `"${skin.monoFont}", ${MONO}` : MONO,
  }
}

/** A new skin that looks like the current theme. */
export function skinFromCurrent(name: string, dark: boolean, current?: Skin): Skin {
  const id = crypto.randomUUID()
  if (current) return { ...current, id, name }
  const style = getComputedStyle(document.documentElement)
  const color = (variable: string) => style.getPropertyValue(variable).trim()
  const terminal = terminalThemes[dark ? 'dark' : 'light'] as Record<string, string>
  return {
    id,
    name,
    uiFont: '',
    monoFont: '',
    colors: {
      background: color('--bg'),
      panel: color('--panel'),
      raised: color('--raised'),
      text: color('--text'),
      accent: color('--accent'),
      terminalBackground: terminal.background as string,
      terminalText: terminal.foreground as string,
      cursor: terminal.cursor as string,
      ...(Object.fromEntries(ANSI_COLORS.map((key) => [key, terminal[key]])) as Record<
        (typeof ANSI_COLORS)[number],
        string
      >),
    },
  }
}

export const terminalThemes: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#171717',
    foreground: '#f5f5f5',
    cursor: '#5b8cff',
    cursorAccent: '#171717',
    selectionBackground: '#5b8cff55',
    black: '#2a3040',
    red: '#f2708a',
    green: '#7fd48a',
    yellow: '#f0c063',
    blue: '#6f9dff',
    magenta: '#c08cff',
    cyan: '#4fd0c4',
    white: '#c9d0de',
    brightBlack: '#667089',
    brightRed: '#ff8fa5',
    brightGreen: '#9be8a4',
    brightYellow: '#ffd685',
    brightBlue: '#94b6ff',
    brightMagenta: '#d3adff',
    brightCyan: '#7ae6db',
    brightWhite: '#f4f6fb',
  },
  light: {
    background: '#ffffff',
    foreground: '#272d3b',
    cursor: '#2f66e8',
    cursorAccent: '#ffffff',
    selectionBackground: '#2f66e833',
    black: '#272d3b',
    red: '#c92a4b',
    green: '#23803a',
    yellow: '#946200',
    blue: '#2458d3',
    magenta: '#8436cf',
    cyan: '#0b7a75',
    white: '#5d6679',
    brightBlack: '#7a8398',
    brightRed: '#dc3f60',
    brightGreen: '#2c9447',
    brightYellow: '#a87410',
    brightBlue: '#3b70ee',
    brightMagenta: '#994ee3',
    brightCyan: '#138f89',
    brightWhite: '#272d3b',
  },
}
