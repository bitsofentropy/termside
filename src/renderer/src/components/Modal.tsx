import { type ReactNode, useEffect, useRef } from 'react'
import { focusTerminal } from '../lib/actions'

interface Props {
  title: ReactNode
  /** `aside` leaves the app visible, to see the effect of changes. */
  tone?: 'danger' | 'aside' | 'wide'
  children?: ReactNode
  actions: ReactNode
  onClose(): void
  onSubmit?(): void
}

/** A modal dialog. The native element takes care of focus, Escape and the backdrop. */
export function Modal({ title, tone, children, actions, onClose, onSubmit }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    const before = document.activeElement as HTMLElement | null
    element?.showModal()
    return () => {
      element?.close()
      // After a button of the window frame or a menu, users want to continue in the terminal.
      if (!before?.isConnected || before.closest('.titlebar, .statusbar')) focusTerminal()
      else before.focus()
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className={`modal ${tone ?? ''}`}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit?.()
        }}
      >
        <h2>{title}</h2>
        <div className="modal-body">{children}</div>
        <div className="modal-actions">{actions}</div>
      </form>
    </dialog>
  )
}
