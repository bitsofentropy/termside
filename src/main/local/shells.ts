import { execFile } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '../errors'
import { powershellArgs } from './powershell'

/** The part of node-pty that the app uses. Elevated shells offer the same. */
export interface Pty {
  readonly pid?: number
  write(data: string): void
  resize(cols: number, rows: number): void
  pause(): void
  resume(): void
  kill(): void
  onData(listener: (data: string | Buffer) => void): unknown
  onExit(listener: () => void): unknown
}

export interface Size {
  cols: number
  rows: number
}

export interface Command {
  file: string
  args: string[]
  env?: Record<string, string>
}

const isWindows = process.platform === 'win32'
const system32 = (...path: string[]) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...path)

export function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Settings for this app must not change the programs that are started in its terminals.
    if (value !== undefined && !/^(ELECTRON_|TERMSIDE_|CHROME_DESKTOP$|NODE_ENV$)/.test(key)) env[key] = value
  }
  env.COLORTERM = 'truecolor'
  env.TERM_PROGRAM = 'Termside'
  // Without a language, shells on macOS cannot show umlauts.
  if (process.platform === 'darwin') env.LANG ??= 'en_US.UTF-8'
  return env
}

function findPwsh(): string | undefined {
  const { ProgramFiles, LOCALAPPDATA } = process.env
  const candidates = [
    ProgramFiles && join(ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    LOCALAPPDATA && join(LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe'), // from the store
  ]
  // lstat, because the file from the store is a special link that cannot be opened.
  return candidates.find((file) => file && lstatSync(file, { throwIfNoEntry: false })) || undefined
}

/** Finds the shells of Windows by their id. WSL is handled by `wslCommand`. */
export function shellCommand(id?: string): Command {
  if (!isWindows) {
    const file = process.env.SHELL || userInfo().shell || '/bin/sh'
    // Apps on macOS do not inherit PATH from a shell, so terminals start login shells there.
    return { file, args: process.platform === 'darwin' ? ['-l'] : [] }
  }
  switch (id ?? 'powershell') {
    case 'powershell':
      return { file: system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), args: powershellArgs }
    case 'pwsh': {
      const file = findPwsh()
      if (!file) throw new AppError('ENOENT', 'PowerShell 7 is not installed')
      return { file, args: powershellArgs }
    }
    case 'cmd':
      return {
        file: system32('cmd.exe'),
        args: [],
        // Reports the directory with the escape sequence of ConEmu and Windows Terminal.
        env: { PROMPT: `$E]9;9;$P$E\\${process.env.PROMPT || '$P$G'}` },
      }
    default:
      throw new AppError('EFAIL', `Unknown shell: ${id}`)
  }
}

/** Runs a command in a distribution, or its default shell in the home folder. */
export const wslCommand = (distro: string, command?: string[]): Command => ({
  file: system32('wsl.exe'),
  args: command ? ['-d', distro, '--exec', ...command] : ['~', '-d', distro],
})

export async function spawnShell({ file, args, env }: Command, size: Size): Promise<Pty> {
  // Loaded on demand: SSH has to work even if the native module does not.
  const { spawn } = await import('node-pty')
  return spawn(file, args, {
    name: 'xterm-256color',
    ...size,
    cwd: homedir(),
    env: { ...shellEnv(), ...env },
    encoding: isWindows ? undefined : null, // raw bytes, as with SSH
  })
}

/** Reads the names of the installed distributions from the output of reg.exe. */
export const parseDistros = (text: string): string[] =>
  [...text.matchAll(/^\s+DistributionName\s+REG_SZ\s+(.+?)\s*$/gm)]
    .map((match) => match[1] as string)
    // These only run containers and have no usable shell.
    .filter((name) => !/^(docker|rancher)-desktop/.test(name))
    .sort()

async function listDistros(): Promise<string[]> {
  // Asking wsl.exe would offer to install WSL on computers without it.
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'
  return promisify(execFile)(system32('reg.exe'), ['query', key, '/s', '/v', 'DistributionName'], {
    windowsHide: true,
  }).then(
    ({ stdout }) => parseDistros(stdout),
    () => [], // WSL was never used
  )
}

export async function listShells(): Promise<string[]> {
  if (!isWindows) return []
  const distros = await listDistros()
  return ['powershell', ...(findPwsh() ? ['pwsh'] : []), 'cmd', ...distros.map((name) => `wsl:${name}`)]
}
