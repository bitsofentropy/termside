import type { ITheme } from '@xterm/xterm'

export const APP_COLORS = ['background', 'panel', 'raised', 'text', 'accent'] as const
export const TERMINAL_COLORS = ['terminalBackground', 'terminalText', 'cursor'] as const
/** The colors that programs in the terminal choose from. */
export const ANSI_COLORS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

export type SkinColor =
  (typeof APP_COLORS)[number] | (typeof TERMINAL_COLORS)[number] | (typeof ANSI_COLORS)[number]

/** A theme made by the user. The other colors of the app are derived from these. */
export interface Skin {
  id: string
  name: string
  /** Always "#rrggbb". */
  colors: Record<SkinColor, string>
  /** Names of installed fonts. Empty for those of Termside. */
  uiFont: string
  monoFont: string
}

const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))

/** Mixes two colors. An amount of 0 returns the first one. */
export function mix(a: string, b: string, amount: number): string {
  const second = channels(b)
  return `#${channels(a)
    .map((value, i) => Math.round(value + ((second[i] as number) - value) * amount))
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')}`
}

/** The relative luminance of WCAG, from 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = channels(hex).map((value) => {
    const part = value / 255
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(a: string, b: string): number {
  const [low = 0, high = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (high + 0.05) / (low + 0.05)
}

export const isDarkColor = (color: string) => contrast(color, '#ffffff') > contrast(color, '#000000')

/** Decides about the parts that a skin does not define, such as the colors of errors. */
export const isDark = ({ colors }: Skin) => isDarkColor(colors.panel)

/** Font names are typed by the user and must stay inside of their quotes. */
export const cleanFont = (name: string) => name.replace(/["\\\n]/g, '')

export const MAX_SKIN_NAME = 40

/** The content of a file that others can import. */
export const exportSkin = ({ name, uiFont, monoFont, colors }: Skin): string =>
  `${JSON.stringify({ termsideSkin: 1, name, uiFont, monoFont, colors }, null, 2)}\n`

/** Reads such a file. It may come from anybody, so only known and valid values are taken over. */
export function parseSkin(text: string): Skin | undefined {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (data?.termsideSkin !== 1) return undefined
  const string = (value: unknown) => (typeof value === 'string' ? value : '')
  const name = string(data.name).trim().slice(0, MAX_SKIN_NAME)
  const source = (data.colors ?? {}) as Record<string, unknown>
  const colors = {} as Skin['colors']
  for (const key of [...APP_COLORS, ...TERMINAL_COLORS, ...ANSI_COLORS]) {
    const color = string(source[key]).toLowerCase()
    if (!/^#[0-9a-f]{6}$/.test(color)) return undefined
    colors[key] = color
  }
  if (!name) return undefined
  const font = (value: unknown) => cleanFont(string(value)).slice(0, 100)
  return {
    id: crypto.randomUUID(),
    name,
    uiFont: font(data.uiFont),
    monoFont: font(data.monoFont),
    colors,
  }
}

/** Values for the variables in styles.css. */
export function skinVariables({ colors, uiFont, monoFont }: Skin): Record<string, string> {
  const { background, panel, raised, text, accent, terminalBackground, terminalText } = colors
  const variables: Record<string, string> = {
    '--bg': background,
    '--panel': panel,
    '--raised': raised,
    '--terminal': terminalBackground,
    '--terminal-text': terminalText,
    '--text': text,
    '--text-2': mix(text, panel, 0.32),
    '--text-3': mix(text, panel, 0.46),
    '--hover': `${text}0d`,
    '--active': `${accent}26`,
    '--border': `${text}16`,
    '--border-strong': `${text}2b`,
    '--accent': accent,
    '--accent-solid': accent,
    '--accent-text': contrast(accent, '#ffffff') >= 3 ? '#ffffff' : '#000000',
  }
  if (uiFont) variables['--font'] = `"${uiFont}", "Inter Variable", system-ui, sans-serif`
  if (monoFont) variables['--mono'] = `"${monoFont}", "JetBrains Mono Variable", Menlo, Consolas, monospace`
  return variables
}

export function skinTerminal({ colors }: Skin): ITheme {
  return {
    ...Object.fromEntries(ANSI_COLORS.map((key) => [key, colors[key]])),
    background: colors.terminalBackground,
    foreground: colors.terminalText,
    cursor: colors.cursor,
    cursorAccent: colors.terminalBackground,
    selectionBackground: `${colors.accent}55`,
  }
}
