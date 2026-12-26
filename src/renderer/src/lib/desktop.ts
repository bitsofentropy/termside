import type { DesktopSize } from '../../../shared/types'
import { call } from './api'

/** Shows a remote desktop inside of an element, from its connection until it is closed. */
export interface DesktopView {
  focus(): void
  /** Offers a text of this computer to the server. */
  offerClipboard(text: string): void
  sendCtrlAltDel(): void
  dispose(): void
}

/** The largest size that RDP allows, and the smallest one. */
const LIMITS = { min: 200, max: 8192 }
/** Used while a tab has no size yet. */
const FALLBACK = { width: 1280, height: 800 }

/** The size of an element in real pixels, so that the desktop is as sharp as everything else. */
export function desktopSize(element: HTMLElement): DesktopSize {
  const scale = window.devicePixelRatio
  const fit = (size: number) => Math.min(LIMITS.max, Math.max(LIMITS.min, Math.round(size * scale)))
  const { clientWidth: width, clientHeight: height } = element
  if (!width || !height) return { ...FALLBACK, scale: 1 }
  return { width: fit(width) & ~1, height: fit(height), scale } // the width has to be even
}

/**
 * Keeps the clipboards of this computer and of the server equal, as long as the desktop has the focus.
 * A server in the background must not read or replace what the user copies elsewhere.
 */
export function syncClipboard(element: HTMLElement, offer: (text: string) => void) {
  let last: string | undefined
  const hasFocus = () => document.hasFocus() && element.contains(document.activeElement)
  const update = async () => {
    if (!hasFocus()) return
    const text = await call('app:clipboardRead')
    if (text === last || !text) return
    last = text
    offer(text)
  }
  const onFocus = () => void update()
  element.addEventListener('focusin', onFocus)
  window.addEventListener('focus', onFocus)
  return {
    update: onFocus,
    receive(text: string) {
      if (!hasFocus() || text === last) return
      last = text
      void call('app:clipboardWrite', text)
    },
    /** Another connection knows nothing about the previous texts. */
    reset() {
      last = undefined
    },
    dispose() {
      element.removeEventListener('focusin', onFocus)
      window.removeEventListener('focus', onFocus)
    },
  }
}
