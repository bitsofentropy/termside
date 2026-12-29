import type { DesktopFrame, DesktopInput } from '../../../shared/types'
import { on, send } from './api'
import { type DesktopView, desktopSize } from './desktop'
import { SCANCODES } from './scancodes'
import { get } from './store'

const RESIZE_DELAY = 300
/** One step of a mouse wheel, in the unit of Windows. */
const WHEEL_STEP = 120
const LINE_HEIGHT = 40

/** Draws what the main process receives, and sends it the mouse and the keyboard. */
export function createRdpView(host: HTMLElement, sessionId: string): DesktopView {
  const canvas = document.createElement('canvas')
  canvas.className = 'desktop-screen'
  canvas.tabIndex = 0
  canvas.width = canvas.height = 0
  host.append(canvas)
  const context = canvas.getContext('2d', { alpha: false })
  const input = (...inputs: DesktopInput[]) => send('desktop:input', sessionId, inputs)

  /** Shrinks the desktop if the server does not adapt it to the tab, but never enlarges it. */
  const layout = () => {
    if (!canvas.width || !canvas.height) return
    const scale = Math.min(
      1 / window.devicePixelRatio,
      host.clientWidth / canvas.width,
      host.clientHeight / canvas.height,
    )
    canvas.style.width = `${canvas.width * scale}px`
    canvas.style.height = `${canvas.height * scale}px`
  }

  const draw = ({ screen, x, y, width, height, data }: DesktopFrame) => {
    if (canvas.width !== screen.width || canvas.height !== screen.height) {
      canvas.width = screen.width
      canvas.height = screen.height
      layout()
    }
    const pixels = new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)
    context?.putImageData(new ImageData(pixels, width, height), x, y)
  }

  const offs = [
    on('desktop:frame', (id, frame) => {
      if (id !== sessionId) return
      draw(frame)
      send('desktop:drawn', sessionId)
    }),
    on('desktop:cursor', (id, cursor) => {
      if (id === sessionId) canvas.style.cursor = cursor
    }),
  ]

  // --- Mouse ---

  const position = (event: MouseEvent) => {
    const box = canvas.getBoundingClientRect()
    const at = (value: number, size: number, pixels: number) =>
      Math.min(pixels - 1, Math.max(0, Math.floor((value / size) * pixels)))
    return {
      x: at(event.clientX - box.left, box.width, canvas.width),
      y: at(event.clientY - box.top, box.height, canvas.height),
    }
  }
  /** Mice can report much more often than the screen changes. */
  let pendingMove: DesktopInput | undefined
  const flushMove = () => {
    if (pendingMove) input(pendingMove)
    pendingMove = undefined
  }
  const button = (event: PointerEvent, down: boolean) => {
    event.preventDefault()
    pendingMove = undefined
    input({ type: 'move', ...position(event) }, { type: 'button', button: event.button, down })
  }
  // Pointer events only tell about the first button that is pressed, mouse events about all.
  canvas.addEventListener('pointerdown', (event) => canvas.setPointerCapture(event.pointerId))
  canvas.addEventListener('mousedown', (event) => {
    canvas.focus()
    syncLocks(event)
    button(event as PointerEvent, true)
  })
  canvas.addEventListener('mouseup', (event) => button(event as PointerEvent, false))
  canvas.addEventListener('mousemove', (event) => {
    if (!pendingMove) requestAnimationFrame(flushMove)
    pendingMove = { type: 'move', ...position(event) }
  })
  canvas.addEventListener('contextmenu', (event) => event.preventDefault())
  const rest = { x: 0, y: 0 }
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault()
    for (const axis of ['x', 'y'] as const) {
      const delta = axis === 'x' ? event.deltaX : event.deltaY
      // Browsers count about 100 pixels for a step.
      rest[axis] += event.deltaMode === 0 ? delta * 1.2 : delta * LINE_HEIGHT
      const amount = Math.trunc(Math.max(-2 * WHEEL_STEP, Math.min(2 * WHEEL_STEP, rest[axis])))
      if (!amount) continue
      rest[axis] = 0
      input({ type: 'wheel', vertical: axis === 'y', amount: axis === 'y' ? -amount : amount })
    }
  })

  // --- Keyboard ---

  /** The lights of the keyboard may have changed while the desktop was in the background. */
  let locksKnown = false
  const syncLocks = (event: MouseEvent | KeyboardEvent) => {
    if (locksKnown) return
    locksKnown = true
    input({
      type: 'locks',
      scroll: event.getModifierState('ScrollLock'),
      num: get().platform === 'darwin' || event.getModifierState('NumLock'), // Macs always type digits
      caps: event.getModifierState('CapsLock'),
    })
  }
  const onKey = (event: KeyboardEvent) => {
    event.preventDefault()
    const down = event.type === 'keydown'
    if (down) syncLocks(event)
    // macOS does not tell when a key is released while Cmd is pressed.
    if (!down && event.key === 'Meta' && get().platform === 'darwin') return input({ type: 'release' })
    const scancode = SCANCODES[event.code]
    if (scancode) input({ type: 'key', scancode, down })
  }
  canvas.addEventListener('keydown', onKey)
  canvas.addEventListener('keyup', onKey)
  canvas.addEventListener('blur', () => {
    locksKnown = false
    input({ type: 'release' })
    send('desktop:focus', sessionId, false)
  })
  // The main process shares the clipboard as long as the desktop has the focus.
  canvas.addEventListener('focus', () => send('desktop:focus', sessionId, true))

  // --- Size ---

  let timer: ReturnType<typeof setTimeout> | undefined
  const observer = new ResizeObserver(() => {
    if (!host.clientWidth || !host.clientHeight) return // the tab is hidden
    layout()
    clearTimeout(timer)
    timer = setTimeout(() => {
      const size = desktopSize(host)
      if (size.width === canvas.width && size.height === canvas.height) return
      send('desktop:resize', sessionId, size)
    }, RESIZE_DELAY)
  })
  observer.observe(host)

  return {
    focus: () => canvas.focus(),
    sendCtrlAltDel() {
      const keys = ['ControlLeft', 'AltLeft', 'Delete'].map((key) => SCANCODES[key] as number)
      input(
        ...keys.map((scancode) => ({ type: 'key' as const, scancode, down: true })),
        ...keys.toReversed().map((scancode) => ({ type: 'key' as const, scancode, down: false })),
      )
    },
    dispose() {
      clearTimeout(timer)
      observer.disconnect()
      for (const off of offs) off()
      send('desktop:focus', sessionId, false)
      canvas.remove()
    },
  }
}
