import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import ssh2, { type AnyAuthMethod, type AuthHandlerMiddleware } from 'ssh2'
import type { Profile, ProfileSecrets, PromptAnswer, PromptRequest } from '../../shared/types'
import { AppError } from '../errors'
import {
  isSecurityKeyFile,
  parseSecurityKey,
  SecurityKeyFileAgent,
  type SecurityKeyPrompts,
  SystemAgent,
} from './security-key'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** Resolves with `null` as soon as `obsolete` is aborted. */
export type Ask = (
  request: DistributiveOmit<PromptRequest, 'id'>,
  obsolete?: AbortSignal,
) => Promise<PromptAnswer>

export interface AuthContext {
  profile: Profile
  ask: Ask
  secret(key: keyof ProfileSecrets): string | undefined
  /** Called with secrets that the user wants to keep, once they turned out to be correct. */
  remember(key: keyof ProfileSecrets, value: string): void
}

const MAX_PASSWORD_PROMPTS = 3

export function expandHome(path: string): string {
  return path.replace(/^~(?=$|[/\\])/, homedir())
}

export function agentSocket(): string | undefined {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK
  return process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined
}

function securityKeyPrompts(ctx: AuthContext, keyName: string): SecurityKeyPrompts {
  return {
    pin: async () => {
      const answer = await ctx.ask({
        kind: 'fields',
        title: keyName,
        fields: [{ label: 'PIN', secret: true }],
      })
      return answer?.values[0] || null
    },
    touch: (done) => ctx.ask({ kind: 'touch', title: `${ctx.profile.username}@${ctx.profile.host}` }, done),
  }
}

async function loadKey(ctx: AuthContext): Promise<AnyAuthMethod> {
  const { username } = ctx.profile
  const path = expandHome(ctx.profile.privateKeyPath || join('~', '.ssh', 'id_ed25519'))
  let key: Buffer
  try {
    key = await readFile(path)
  } catch (error) {
    throw new AppError('EFAIL', `Cannot read private key ${path}: ${(error as Error).message}`)
  }

  const onDevice = isSecurityKeyFile(key)
  let passphrase = ctx.secret('passphrase')
  let save = false
  for (let attempt = 0; ; attempt++) {
    const parsed = onDevice ? parseSecurityKey(key, passphrase) : ssh2.utils.parseKey(key, passphrase)
    if (!(parsed instanceof Error)) {
      if (save && passphrase) ctx.remember('passphrase', passphrase)
      if ('serialized' in parsed) {
        const agent = new SecurityKeyFileAgent(parsed, securityKeyPrompts(ctx, path))
        return { type: 'agent', username, agent }
      }
      return { type: 'publickey', username, key, passphrase }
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
        if (method === 'key') return loadKey(ctx)
        const socket = agentSocket()
        if (!socket) throw new AppError('EFAIL', 'No SSH agent is running')
        return { type: 'agent', username, agent: new SystemAgent(socket, securityKeyPrompts(ctx, target)) }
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
            if (questions.length === 1 && first && !first.echo && /password/i.test(first.prompt)) {
              return [await askPassword()]
            }
            const answer = await ctx.ask({
              kind: 'fields',
              title: name || target,
              text: instructions,
              fields: questions.map((q) => ({ label: q.prompt.replace(/:\s*$/, ''), secret: !q.echo })),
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
