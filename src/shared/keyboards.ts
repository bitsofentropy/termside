/** Keyboards by their language, with the number that Windows uses for them. */
export const KEYBOARDS: Record<string, number> = {
  'cs-CZ': 0x405,
  'da-DK': 0x406,
  'de-AT': 0x407,
  'de-CH': 0x807,
  'de-DE': 0x407,
  'en-GB': 0x809,
  'en-US': 0x409,
  'es-ES': 0x40a,
  'es-MX': 0x80a,
  'fi-FI': 0x40b,
  'fr-BE': 0x80c,
  'fr-CA': 0x1009,
  'fr-CH': 0x100c,
  'fr-FR': 0x40c,
  'hu-HU': 0x40e,
  'it-IT': 0x410,
  'ja-JP': 0x411,
  'ko-KR': 0x412,
  'nb-NO': 0x414,
  'nl-NL': 0x20409, // the Netherlands use the international US keyboard
  'pl-PL': 0x415,
  'pt-BR': 0x416,
  'pt-PT': 0x816,
  'ru-RU': 0x419,
  'sv-SE': 0x41d,
  'tr-TR': 0x41f,
  'uk-UA': 0x422,
}

/** Finds the keyboard for a language such as "de" or "de-LU". Falls back to the US keyboard. */
export function keyboardLayout(language: string): number {
  const exact = KEYBOARDS[language]
  if (exact) return exact
  const [base] = language.split(/[-_]/)
  const usual = KEYBOARDS[`${base}-${base?.toUpperCase()}`]
  const similar = Object.keys(KEYBOARDS).find((key) => base && base !== 'en' && key.startsWith(`${base}-`))
  return usual ?? (similar ? (KEYBOARDS[similar] as number) : 0x409)
}
