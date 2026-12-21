import type { Bridge, ErrorCode, IpcCalls } from '../../../shared/ipc'

declare global {
  interface Window {
    termside: Bridge
  }
}

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Calls the main process and turns error results back into exceptions. */
export async function call<K extends keyof IpcCalls>(
  channel: K,
  ...args: Parameters<IpcCalls[K]>
): Promise<ReturnType<IpcCalls[K]>> {
  const result = await window.termside.call(channel, ...args)
  if (!result.ok) throw new ApiError(result.code, result.message)
  return result.value
}

export const send: Bridge['send'] = (channel, ...args) => window.termside.send(channel, ...args)
export const on: Bridge['on'] = (channel, listener) => window.termside.on(channel, listener)
