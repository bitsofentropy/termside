import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import ssh2, { type AnyAuthMethod, type AuthHandlerMiddleware } from 'ssh2'
import type { Profile, ProfileSecrets, PromptAnswer, PromptRequest } from '../../shared/types'
import { AppError } from '../errors'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type Ask = (request: DistributiveOmit<PromptRequest, 'id'>) => Promise<PromptAnswer>

export interface AuthContext {
  profile: Profile
  ask: Ask
  secret(key: keyof ProfileSecrets): string | undefined
  /** Called with secrets that the user wants to keep, once they turned out to be correct. */
  remember(key: keyof ProfileSecrets, value: string): void
}

const MAX_PASSWORD_PROMPTS = 3

/** Whether a question means the usual password, and not a code or a new password. */
const asksForPassword = (question: string) =>
  /password/i.test(question) && !/one.?time|otp|code|token|\bnew\b/i.test(question)

/** Removes characters that could hide or reorder parts of a text from the server. */
const cleanServerText = (text: string) => text.replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, '').trim()

export function expandHome(path: string): string {
  return path.replace(/^~(?=$|[/\\])/, homedir())
}

export function agentSocket(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK
  return process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined
}

async function loadKey(ctx: AuthContext): Promise<{ key: Buffer; passphrase?: string }> {
  const path = expandHome(ctx.profile.privateKeyPath || join('~', '.ssh', 'id_ed25519'))
  let key: Buffer
  try {
    key = await readFile(path)
  } catch (error) {
    throw new AppError('EFAIL', `Cannot read private key ${path}: ${(error as Error).message}`)
  }

  let passphrase = ctx.secret('passphrase')
  let save = false
  for (let attempt = 0; ; attempt++) {
    const parsed = ssh2.utils.parseKey(key, passphrase)
    if (!(parsed instanceof Error)) {
      if (save && passphrase) ctx.remember('passphrase', passphrase)
      return { key, passphrase }
    }
    const encrypted = /passphrase|decrypt|encrypted|integrity/i.test(parsed.message)
    if (!encrypted || attempt >= MAX_PASSWORD_PROMPTS) {
      throw new AppError('EFAIL', `Cannot use private key ${path}: ${parsed.message}`)
    }
    const answer = await ctx.ask({
      kind: 'fields',
      title: path,
      fields: [{ label: 'Passphrase', secret: true }],
      canSave: true,
    })
    if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
    passphrase = answer.values[0]
    save = !!answer.save
  }
}

/**
 * Builds the ssh2 authentication handler: tries the configured method first and then falls
 * back to whatever interactive method the server still accepts (also needed for 2FA).
 */
export function createAuthHandler(
  ctx: AuthContext,
  fail: (error: unknown) => void,
): { handler: AuthHandlerMiddleware; succeeded(): void } {
  const { profile } = ctx
  const username = profile.username
  const target = `${username}@${profile.host}`
  let firstMethod: 'key' | 'agent' | null = profile.auth === 'password' ? null : profile.auth
  let storedPassword = ctx.secret('password')
  let prompts = 0
  let interactiveTries = 0
  let toRemember: string | undefined

  const askPassword = async (): Promise<string> => {
    if (storedPassword !== undefined) {
      const password = storedPassword
      storedPassword = undefined // offer it only once
      return password
    }
    if (prompts++ >= MAX_PASSWORD_PROMPTS) throw new AppError('EACCES', 'Authentication failed')
    const answer = await ctx.ask({
      kind: 'fields',
      title: target,
      fields: [{ label: 'Password', secret: true }],
      canSave: true,
    })
    if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
    toRemember = answer.save ? answer.values[0] : undefined
    return answer.values[0] ?? ''
  }

  const next = async (methods: string[] | null): Promise<AnyAuthMethod | false> => {
    // Ask the server for its methods first. Otherwise the user might have to enter a password
    // that the server does not even accept in this form.
    if (!methods) return { type: 'none', username }
    const allowed = (method: string) => methods.includes(method)

    if (firstMethod) {
      const method = firstMethod
      firstMethod = null
      if (allowed('publickey')) {
        if (method === 'key') return { type: 'publickey', username, ...(await loadKey(ctx)) }
        const agent = agentSocket()
        if (!agent) throw new AppError('EFAIL', 'No SSH agent is running')
        return { type: 'agent', username, agent }
      }
    }
    if (allowed('password')) {
      return { type: 'password', username, password: await askPassword() }
    }
    if (allowed('keyboard-interactive') && interactiveTries++ < MAX_PASSWORD_PROMPTS) {
      return {
        type: 'keyboard-interactive',
        username,
        prompt: (name, instructions, _lang, questions, finish) => {
          const answerAll = async (): Promise<string[]> => {
            if (questions.length === 0) return []
            const [first] = questions
            if (questions.length === 1 && first && !first.echo && asksForPassword(first.prompt)) {
              return [await askPassword()]
            }
            const answer = await ctx.ask({
              kind: 'fields',
              // Never a title of the server, which could pretend to ask for something else.
              title: target,
              serverText: [name, instructions].map(cleanServerText).filter(Boolean).join('\n'),
              fields: questions.map((q) => ({
                label: cleanServerText(q.prompt).replace(/:$/, ''),
                secret: !q.echo,
              })),
            })
            if (!answer) throw new AppError('ECANCELLED', 'Cancelled')
            return answer.values
          }
          answerAll().then(finish, fail)
        },
      }
    }
    return false
  }

  return {
    handler: (methods, _partial, callback) => {
      next(methods as string[] | null).then(
        // The typings do not know that `false` ends the authentication.
        (method) => callback(method as AnyAuthMethod),
        fail,
      )
    },
    succeeded: () => {
      if (toRemember) ctx.remember('password', toRemember)
    },
  }
}
