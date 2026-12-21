import { useEffect, useLayoutEffect, useRef } from 'react'
import { set, useStore } from '../lib/store'

const close = () => set({ menu: undefined })

export function ContextMenu() {
  const menu = useStore((s) => s.menu)
  const box = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = box.current
    if (!menu || !element) return
    // Keep the menu inside of the window.
    element.style.left = `${Math.min(menu.x, window.innerWidth - element.offsetWidth - 6)}px`
    element.style.top = `${Math.max(6, Math.min(menu.y, window.innerHeight - element.offsetHeight - 6))}px`
    element.focus()
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const outside = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('blur', close)
    }
  }, [menu])

  if (!menu) return null

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') close()
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons.at((index + step) % buttons.length)?.focus()
  }

  return (
    <div className="menu" role="menu" tabIndex={-1} ref={box} onKeyDown={onKeyDown}>
      {menu.items.map((item, i) =>
        item === 'separator' ? (
          <hr key={i} />
        ) : (
          <button
            type="button"
            role="menuitem"
            key={item.label}
            className={item.danger ? 'danger' : ''}
            disabled={item.disabled}
            onClick={() => {
              close()
              item.run()
            }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        ),
      )}
    </div>
  )
}
