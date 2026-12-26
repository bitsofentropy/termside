import type { Profile } from '../shared/types'

type Callback<T> = (error: Error | null | undefined, value: T) => void
type Done = (error?: Error | null) => void

export interface FileStats {
  mode: number
  size: number
  /** Seconds since epoch. */
  mtime: number
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

/** The part of an SFTP channel that the app uses. This computer offers the same. */
export interface HostFiles {
  stat(path: string, callback: Callback<FileStats>): void
  lstat(path: string, callback: Callback<FileStats>): void
  readdir(path: string, callback: Callback<{ filename: string; attrs: FileStats }[]>): void
  realpath(path: string, callback: Callback<string>): void
  mkdir(path: string, callback: Done): void
  rmdir(path: string, callback: Done): void
  unlink(path: string, callback: Done): void
  rename(from: string, to: string, callback: Done): void
  chmod(path: string, mode: number, callback: Done): void
  readFile(path: string, callback: Callback<Buffer>): void
  writeFile(path: string, data: Buffer, options: { mode?: number; flag?: string }, callback: Done): void
  /** Copies from this computer to the host. */
  fastPut(local: string, remote: string, options: { step(bytes: number): void }, callback: Done): void
  /** Copies from the host to this computer. */
  fastGet(remote: string, local: string, options: { step(bytes: number): void }, callback: Done): void
  on(event: 'close', listener: () => void): unknown
  end(): void
}

/** A server or this computer: something with files and commands. */
export interface Host {
  readonly profile: Profile
  sudoPassword?: string
  /** The shared channel for browsing and editing. */
  sftp(): Promise<HostFiles>
  /** An additional channel. The caller has to end it. */
  openSftp(): Promise<HostFiles>
  exec(command: string, input: string): Promise<{ code: number; stdout: Buffer; stderr: string }>
}

/** Something that a tab shows. */
export interface Connection {
  readonly profile: Profile
  connect(): Promise<void>
  close(error?: string): void
}

/** A host with a terminal. */
export interface TerminalHost extends Host, Connection {
  write(data: string): void
  resize(cols: number, rows: number): void
  ack(bytes: number): void
}
