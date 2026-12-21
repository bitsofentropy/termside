import type { ErrorCode } from '../shared/ipc'

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Maps SFTP status codes and Node.js error codes to our own small set. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error
  const { code, message } = (error ?? {}) as { code?: unknown; message?: string }
  const text = message || String(error)
  if (code === 2 || code === 'ENOENT') return new AppError('ENOENT', text)
  if (code === 3 || code === 'EACCES' || code === 'EPERM') return new AppError('EACCES', text)
  return new AppError('EFAIL', text)
}
