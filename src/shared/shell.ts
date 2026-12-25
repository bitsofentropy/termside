/**
 * Quotes a text for any login shell. Backslashes are moved out of the quotes, too, because fish reads
 * `\'` inside of them as a quote that does not end the text.
 */
export const shellQuote = (text: string): string => `'${text.replace(/['\\]/g, "'\\$&'")}'`

/**
 * Whether a text contains control characters. Quotes do not help against them where text is typed into
 * a terminal: Ctrl+C, for example, discards the line, and the rest would run as a new command.
 */
export const hasControls = (text: string): boolean => /\p{Cc}/u.test(text)
