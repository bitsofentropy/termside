import { once } from 'node:events'
import ssh2 from 'ssh2'
import { afterEach, expect, test, vi } from 'vitest'
import { type Ask, createAuthHandler } from '../src/main/ssh/auth'

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

/** Logs in to a server that asks one question, and returns the dialog and what the server got. */
async function login(question: ssh2.Prompt, name = '', instructions = '', password?: string) {
  let received: string[] = []
  const { private: key } = ssh2.utils.generateKeyPairSync('ed25519')
  const server = new ssh2.Server({ hostKeys: [key] }, (connection) => {
    connection.on('error', () => {})
    connection.on('authentication', (auth) => {
      if (auth.method !== 'keyboard-interactive') return auth.reject(['keyboard-interactive'])
      auth.prompt([question], name, instructions, (answers) => {
        received = answers
        auth.accept()
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }

  const ask = vi.fn<Ask>(async () => ({ values: ['answer'] }))
  const profile = { id: 'p', name: '', group: '', host: '127.0.0.1', port, username: 'me', color: '' }
  const client = new ssh2.Client()
  closers.push(() => {
    client.end()
    server.close()
  })
  const { handler } = createAuthHandler(
    { profile: { ...profile, auth: 'password' }, ask, secret: () => password, remember: () => {} },
    (error) => client.emit('error', error as Error),
  )
  const ready = once(client, 'ready')
  client.connect({ host: '127.0.0.1', port, username: 'me', authHandler: handler })
  await ready
  return { dialog: ask.mock.calls[0]?.[0], received }
}

test('a server cannot imitate the dialog for the passphrase of a key', async () => {
  const path = '/home/me/.ssh/id_ed25519'
  const { dialog, received } = await login({ prompt: 'Passphrase: ', echo: false }, path, 'Unlock\nyour key')
  expect(dialog).toEqual({
    kind: 'fields',
    title: 'me@127.0.0.1',
    serverText: `${path}\nUnlock\nyour key`,
    fields: [{ label: 'Passphrase', secret: true }],
  })
  expect(received).toEqual(['answer'])
})

test('marks questions of a server without a text, and removes characters that hide something', async () => {
  const { dialog } = await login({ prompt: '\u202eCode\x1b\x07: ', echo: true }, '\u2066')
  expect(dialog).toMatchObject({ serverText: '', fields: [{ label: 'Code', secret: false }] })
})

test('asks for the password of the server in our own dialog', async () => {
  const { dialog } = await login({ prompt: 'Password: ', echo: false }, 'something else')
  expect(dialog).toEqual({
    kind: 'fields',
    title: 'me@127.0.0.1',
    fields: [{ label: 'Password', secret: true }],
    canSave: true,
  })
})

test('sends the saved password only if the server asks for it', async () => {
  const usual = await login({ prompt: "me@host's password: ", echo: false }, '', '', 'saved')
  expect(usual).toEqual({ dialog: undefined, received: ['saved'] })
  for (const prompt of ['One-time password (OATH) for `me: ', 'New password: ', 'Password + OTP: ']) {
    const { dialog, received } = await login({ prompt, echo: false }, '', '', 'saved')
    expect(dialog).toMatchObject({ serverText: '', fields: [{ label: prompt.slice(0, -2), secret: true }] })
    expect(received).toEqual(['answer'])
  }
})
