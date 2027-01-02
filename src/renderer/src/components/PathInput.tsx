import { Folder } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { type Completion, completePath } from '../lib/files'
import { useT } from '../lib/i18n'

/** More folders are not shown at once. Another letter narrows them down. */
const MAX_SHOWN = 100

interface Props {
  sessionId: string
  root?: string
  onGo: (path: string) => void
  onDone: () => void
}

/** The path above the file tree. Tab completes folders as in a shell, and then steps through the matches. */
export function PathInput({ sessionId, root, onGo, onDone }: Props) {
  const t = useT()
  const [text, setText] = useState<string>()
  const [choice, setChoice] = useState<Completion & { index: number }>()
  const field = useRef<HTMLInputElement>(null)
  const listId = useId()

  const shown = choice?.names.slice(0, MAX_SHOWN) ?? []
  const more = (choice?.names.length ?? 0) - shown.length

  // Long paths are cut off, and the end is what matters while completing.
  useLayoutEffect(() => {
    const element = field.current
    if (!element || !choice) return
    element.setSelectionRange(element.value.length, element.value.length)
    element.scrollLeft = element.scrollWidth
    document.getElementById(`${listId}-${choice.index}`)?.scrollIntoView({ block: 'nearest' })
  }, [choice])

  const edit = (value?: string) => {
    setText(value)
    setChoice(undefined)
  }

  const go = (path?: string) => {
    if (path && path !== root) onGo(path)
    edit()
    onDone()
  }

  const complete = async (element: HTMLInputElement) => {
    const { value } = element
    const result = await completePath(sessionId, value).catch(() => undefined) // like a shell, stay silent
    // The user may have typed on or left in the meantime.
    if (!result || element.value !== value || document.activeElement !== element) return
    setText(result.text)
    setChoice({ ...result, index: -1 })
  }

  const step = (by: number) => {
    if (!choice) return
    const index =
      choice.index < 0 && by < 0 ? shown.length - 1 : (choice.index + by + shown.length) % shown.length
    setText(`${choice.dir}${shown[index]}/`)
    setChoice({ ...choice, index })
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    const open = shown.length > 0
    const actions: Record<string, (() => void) | false> = {
      // Without matches, Shift+Tab leaves the field as usual.
      Tab: event.shiftKey
        ? open && (() => step(-1))
        : () => (open ? step(1) : void complete(event.currentTarget)),
      ArrowDown: open && (() => step(1)),
      ArrowUp: open && (() => step(-1)),
      Escape: () => (open ? setChoice(undefined) : field.current?.blur()),
      // The chosen folder already ends with a slash.
      '/': open && choice !== undefined && choice.index >= 0 && (() => setChoice(undefined)),
    }
    const action = actions[event.key]
    if (!action) return
    event.preventDefault()
    action()
  }

  return (
    <form
      className="path-form"
      onSubmit={(event) => {
        event.preventDefault()
        go(text)
      }}
    >
      <input
        ref={field}
        className="path-input"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown.length > 0}
        aria-controls={listId}
        aria-activedescendant={choice && choice.index >= 0 ? `${listId}-${choice.index}` : undefined}
        spellCheck={false}
        value={text ?? root ?? ''}
        title={root}
        onFocus={(event) => {
          edit(root ?? '')
          event.target.select()
        }}
        onBlur={() => edit()}
        onChange={(event) => edit(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {shown.length > 0 && (
        // Keeps the focus in the field, which would close the list otherwise.
        <div className="path-matches" id={listId} role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {shown.map((name, i) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              key={name}
              id={`${listId}-${i}`}
              aria-selected={i === choice?.index}
              title={name}
              onClick={() => go(`${choice?.dir}${name}/`)}
            >
              <Folder size={14} />
              <span>{name}</span>
            </button>
          ))}
          {more > 0 && <small>{t('moreFolders', more)}</small>}
        </div>
      )}
    </form>
  )
}
