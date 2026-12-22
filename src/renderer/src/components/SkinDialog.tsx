import { Download, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { type InstalledFonts, installedFonts } from '../lib/fonts'
import { type MessageKey, useT } from '../lib/i18n'
import {
  ANSI_COLORS,
  APP_COLORS,
  cleanFont,
  contrast,
  exportSkin,
  MAX_SKIN_NAME,
  type Skin,
  type SkinColor,
  TERMINAL_COLORS,
} from '../lib/skins'
import { confirm, get, set, updateSettings } from '../lib/store'
import { Modal } from './Modal'

const labels: Record<Exclude<SkinColor, (typeof ANSI_COLORS)[number]>, MessageKey> = {
  background: 'colorBackground',
  panel: 'colorPanel',
  raised: 'colorRaised',
  text: 'colorText',
  accent: 'colorAccent',
  terminalBackground: 'colorBackground',
  terminalText: 'colorText',
  cursor: 'colorCursor',
}

/** Changes are visible in the whole app at once, and are only kept after saving. */
export function SkinDialog({ skin, isNew }: { skin: Skin; isNew: boolean }) {
  const t = useT()
  const [draft, setDraft] = useState(skin)
  const [fonts, setFonts] = useState<InstalledFonts>({ all: [], mono: [] })
  const patch = (value: Partial<Skin>) => setDraft((d) => ({ ...d, ...value }))
  const { colors } = draft

  useEffect(() => set({ skinPreview: draft }), [draft])
  useEffect(() => () => set({ skinPreview: undefined }), [])
  useEffect(() => void installedFonts().then(setFonts), [])

  const back = () => set({ dialog: { kind: 'settings' } })
  const save = () => {
    const name = draft.name.trim()
    if (!name) return
    const saved = { ...draft, name }
    const { skins } = get().settings
    updateSettings({
      skins: isNew ? [...skins, saved] : skins.map((s) => (s.id === saved.id ? saved : s)),
      theme: saved.id,
    })
    back()
  }
  const remove = async () => {
    const ok = await confirm({
      title: t('deleteConnection', skin.name),
      text: t('deleteSkinText'),
      action: t('delete'),
      danger: true,
    })
    if (ok) {
      const { skins, theme } = get().settings
      updateSettings({
        skins: skins.filter((s) => s.id !== skin.id),
        ...(theme === skin.id && { theme: 'system' }),
      })
    }
    back()
  }

  /** The system asks where to save the file. */
  const download = () => {
    const url = URL.createObjectURL(new Blob([exportSkin(draft)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${draft.name.trim().replace(/[^\p{L}\p{N} _-]/gu, '_') || 'skin'}.termside-skin.json`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  const picker = (key: SkinColor, label: string, small = false) => (
    <label key={key} className="color-field" title={label}>
      <input
        type="color"
        aria-label={label}
        value={colors[key]}
        onChange={(event) => patch({ colors: { ...colors, [key]: event.target.value } })}
      />
      {!small && <span>{label}</span>}
    </label>
  )

  const fontField = (key: 'uiFont' | 'monoFont', label: string, standard: string, names: string[]) => (
    <label className="field">
      <span>{label}</span>
      <input
        value={draft[key]}
        list={`fonts-${key}`}
        placeholder={standard}
        spellCheck={false}
        onChange={(event) => patch({ [key]: cleanFont(event.target.value) })}
      />
      <datalist id={`fonts-${key}`}>
        {names.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </label>
  )

  const unreadable =
    contrast(colors.text, colors.panel) < 4.5 ||
    contrast(colors.text, colors.background) < 4.5 ||
    contrast(colors.text, colors.raised) < 4.5 ||
    contrast(colors.terminalText, colors.terminalBackground) < 4.5

  return (
    <Modal
      title={t(isNew ? 'newSkin' : 'editSkin')}
      tone="aside"
      onClose={back}
      onSubmit={save}
      actions={
        <>
          <div className="push">
            <button type="button" className="icon-button" title={t('exportSkin')} onClick={download}>
              <Download size={15} />
            </button>
            {!isNew && (
              <button type="button" className="icon-button" title={t('delete')} onClick={() => void remove()}>
                <Trash2 size={15} />
              </button>
            )}
          </div>
          <button type="button" className="button" onClick={back}>
            {t('cancel')}
          </button>
          <button type="submit" className="button primary" disabled={!draft.name.trim()}>
            {t('save')}
          </button>
        </>
      }
    >
      <label className="field">
        <span>{t('name')}</span>
        <input
          value={draft.name}
          maxLength={MAX_SKIN_NAME}
          onChange={(event) => patch({ name: event.target.value })}
        />
      </label>
      <div className="columns">
        {fontField('uiFont', t('fontUi'), 'Inter', fonts.all)}
        {fontField('monoFont', t('fontMono'), 'JetBrains Mono', fonts.mono)}
      </div>
      <div className="field">
        <span>{t('skinApp')}</span>
        <div className="color-grid">{APP_COLORS.map((key) => picker(key, t(labels[key])))}</div>
      </div>
      <div className="field">
        <span>{t('skinTerminal')}</span>
        <div className="color-grid">{TERMINAL_COLORS.map((key) => picker(key, t(labels[key])))}</div>
        <div className="ansi-grid">{ANSI_COLORS.map((key) => picker(key, t(key), true))}</div>
      </div>
      {unreadable && <p className="warning-text">{t('lowContrast')}</p>}
    </Modal>
  )
}
