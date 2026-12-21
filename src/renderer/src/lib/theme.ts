import type { ITheme } from '@xterm/xterm'
import { useEffect, useState } from 'react'
import { call } from './api'
import { useStore } from './store'

const systemDark = window.matchMedia('(prefers-color-scheme: dark)')

export function useDark(): boolean {
  const theme = useStore((s) => s.settings.theme)
  const [system, setSystem] = useState(systemDark.matches)
  useEffect(() => {
    const update = () => setSystem(systemDark.matches)
    systemDark.addEventListener('change', update)
    return () => systemDark.removeEventListener('change', update)
  }, [])
  return theme === 'system' ? system : theme === 'dark'
}

/** Applies the theme to the document and to the native window controls. */
export function useApplyTheme(): void {
  const dark = useDark()
  const language = useStore((s) => s.settings.language)
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    const style = getComputedStyle(document.documentElement)
    void call('app:setAppearance', {
      dark,
      background: style.getPropertyValue('--bg').trim(),
      foreground: style.getPropertyValue('--text-2').trim(),
    })
  }, [dark])
  useEffect(() => {
    document.documentElement.lang = language
  }, [language])
}

export const terminalThemes: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#12151d',
    foreground: '#d7dce8',
    cursor: '#5b8cff',
    cursorAccent: '#12151d',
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
