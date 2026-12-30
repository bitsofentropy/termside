import { type AddressInfo, createServer, type Socket } from 'node:net'
import { beforeEach, expect, test, vi } from 'vitest'

const never = new Promise<void>(() => {})
const unreachable = () =>
  Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH', address: '127.0.0.1' })
const times = { connectTimeout: 1000, answerTime: 100, retryInterval: 10, cancelled: never }

let connectOnMac: typeof import('../src/main/ssh/local-network')['connectOnMac']
beforeEach(async () => {
  vi.resetModules() // it remembers whether it already waited
  ;({ connectOnMac } = await import('../src/main/ssh/local-network'))
})

test('connects to a server', async () => {
  const server = createServer((socket) => socket.end('hello'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const socket = await connectOnMac('127.0.0.1', (server.address() as AddressInfo).port, times)
  const chunks = await socket.toArray()
  expect(Buffer.concat(chunks).toString()).toBe('hello')
  server.close()
})

test('tries again until the user allows the access', async () => {
  const socket = {} as Socket
  const dial = vi
    .fn()
    .mockRejectedValueOnce(unreachable())
    .mockRejectedValueOnce(new AggregateError([unreachable()]))
    .mockResolvedValue(socket)
  expect(await connectOnMac('nas', 22, { ...times, dial })).toBe(socket)
  expect(dial).toHaveBeenCalledTimes(3)
})

test('waits only once if the access stays blocked', async () => {
  const dial = vi.fn(async () => Promise.reject(unreachable()))
  await expect(connectOnMac('nas', 22, { ...times, dial })).rejects.toMatchObject({ code: 'ELOCALNETWORK' })
  expect(dial.mock.calls.length).toBeGreaterThan(1)
  dial.mockClear()
  await expect(connectOnMac('nas', 22, { ...times, dial })).rejects.toMatchObject({ code: 'ELOCALNETWORK' })
  expect(dial).toHaveBeenCalledTimes(1)
})

test('reports other errors at once', async () => {
  const dial = vi.fn(async () => Promise.reject(Object.assign(new Error(), { code: 'ECONNREFUSED' })))
  await expect(connectOnMac('nas', 22, { ...times, dial })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  expect(dial).toHaveBeenCalledTimes(1)
})

test('stops when the session is closed', async () => {
  const dial = vi.fn(async () => Promise.reject(unreachable()))
  const cancelled = new Promise<void>((resolve) => setTimeout(resolve, 20))
  const attempt = connectOnMac('nas', 22, {
    ...times,
    answerTime: 5000,
    retryInterval: 5000,
    cancelled,
    dial,
  })
  await expect(attempt).rejects.toMatchObject({ code: 'ECANCELLED' })
  expect(dial).toHaveBeenCalledTimes(1)
})
