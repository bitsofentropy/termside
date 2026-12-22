export interface InstalledFonts {
  all: string[]
  /** Those in which all characters have the same width, as terminals need it. */
  mono: string[]
}

let fonts: Promise<InstalledFonts> | undefined

async function find(): Promise<InstalledFonts> {
  // Not part of the types of TypeScript yet
  const { queryLocalFonts } = window as { queryLocalFonts?: () => Promise<{ family: string }[]> }
  const all = [...new Set((await queryLocalFonts?.())?.map((font) => font.family))].sort((a, b) =>
    a.localeCompare(b),
  )
  const context = document.createElement('canvas').getContext('2d')
  const width = (family: string, text: string) => {
    if (!context) return 0
    context.font = `20px "${family}"`
    return context.measureText(text).width
  }
  return { all, mono: all.filter((family) => width(family, 'iiii') === width(family, 'MWMW')) }
}

/** Has to be called after a click. Without permission, names can still be typed. */
export function installedFonts(): Promise<InstalledFonts> {
  fonts ??= find().catch(() => {
    fonts = undefined
    return { all: [], mono: [] }
  })
  return fonts
}
