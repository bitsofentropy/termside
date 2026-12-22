/**
 * Windows cannot tell where PowerShell is: `cd` only changes a variable inside of it, not the
 * directory of the process. So PowerShell gets a start command that extends its prompt to report the
 * directory with OSC 7, the escape sequence that other shells use for this, too.
 *
 * - The profile of the user has run before, and its prompt is called first, so that it looks the same
 *   and still sees `$?` of the last command.
 * - The path is encoded completely, so that neither its characters nor the code page matter.
 * - A failure (such as the constrained language mode of managed computers) must not break the prompt.
 *
 * It must not contain double quotes, because it is passed on the command line.
 */
const REPORT_DIRECTORY = [
  '$global:__termsidePrompt = $function:prompt;',
  'function global:prompt { & $global:__termsidePrompt; try {',
  '$path = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath;',
  "$path = [uri]::EscapeDataString($path.Replace('\\', '/'));",
  "[Console]::Write([char]27 + ']7;file:///' + $path + [char]7)",
  '} catch {} }',
].join(' ')

export const powershellArgs = ['-NoLogo', '-NoExit', '-Command', REPORT_DIRECTORY]
