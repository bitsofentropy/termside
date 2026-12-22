import {
  Cable,
  ChevronDown,
  Columns2,
  CopyPlus,
  FileInput,
  Pencil,
  Play,
  Plus,
  Rows2,
  Search,
  Server,
  SquareTerminal,
  Trash2,
} from 'lucide-react'
import { useState } from 'react'
import type { Profile } from '../../../shared/types'
import {
  deleteProfile,
  editProfile,
  LOCAL,
  localProfile,
  newProfile,
  openForwards,
  openImport,
  openLocal,
  openSession,
  profileLabel,
} from '../lib/actions'
import { useT } from '../lib/i18n'
import { shellItems } from '../lib/shell-menu'
import { shortcutLabel } from '../lib/shortcuts'
import { type MenuItem, set, useStore } from '../lib/store'

export function ConnectionList() {
  const t = useT()
  const profiles = useStore((s) => s.profiles)
  const sessions = useStore((s) => s.sessions)
  const shells = useStore((s) => s.shells)
  useStore((s) => s.settings.localShell) // is shown below the name
  const [query, setQuery] = useState('')

  const needle = query.toLowerCase()
  const groups = Object.entries(
    Object.groupBy(
      profiles
        .filter((p) => `${p.name} ${p.group} ${p.username}@${p.host}`.toLowerCase().includes(needle))
        .toSorted((a, b) => profileLabel(a).localeCompare(profileLabel(b), undefined, { numeric: true })),
      (p) => p.group,
    ),
  ).toSorted(([a], [b]) => a.localeCompare(b))

  const openItems = (profile: Profile): MenuItem[] => [
    { label: t(profile.local ? 'open' : 'connect'), icon: <Play />, run: () => openSession(profile) },
    { label: t('connectRight'), icon: <Columns2 />, run: () => openSession(profile, 'right') },
    { label: t('connectBelow'), icon: <Rows2 />, run: () => openSession(profile, 'below') },
  ]

  const openLocalMenu = async (event: React.MouseEvent) => {
    event.preventDefault()
    const { clientX: x, clientY: y } = event
    set({ menu: { x, y, items: shells.length ? await shellItems() : openItems(LOCAL) } })
  }

  const openMenu = (event: React.MouseEvent, profile: Profile) => {
    event.preventDefault()
    set({
      menu: {
        x: event.clientX,
        y: event.clientY,
        items: [
          ...openItems(profile),
          'separator',
          { label: t('edit'), icon: <Pencil />, run: () => editProfile(profile) },
          { label: t('forwards'), icon: <Cable />, run: () => void openForwards(profile) },
          {
            label: t('duplicate'),
            icon: <CopyPlus />,
            run: () => {
              const { id: _id, hasPassword: _p, hasPassphrase: _q, ...rest } = profile
              set({ dialog: { kind: 'profile', isNew: true, profile: newProfile(rest) } })
            },
          },
          { label: t('delete'), icon: <Trash2 />, danger: true, run: () => void deleteProfile(profile) },
        ],
      },
    })
  }

  return (
    <div className="connections">
      <div className="search">
        <Search size={13} />
        <input
          value={query}
          placeholder={t('search')}
          aria-label={t('search')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button type="button" className="icon-button small" title={t('importConfig')} onClick={openImport}>
          <FileInput size={14} />
        </button>
        <button
          type="button"
          className="icon-button small"
          title={t('newConnection')}
          onClick={() => editProfile()}
        >
          <Plus size={15} />
        </button>
      </div>
      {profileLabel(LOCAL).toLowerCase().includes(needle) && (
        <div className="local-row">
          <button
            type="button"
            className="connection local"
            title={shortcutLabel('L')}
            onDoubleClick={openLocal}
            onKeyDown={(event) => event.key === 'Enter' && openLocal()}
            onContextMenu={(event) => void openLocalMenu(event)}
          >
            <span className="avatar">
              <SquareTerminal size={16} />
            </span>
            <span className="card-text">
              <strong>{profileLabel(LOCAL)}</strong>
              <small>{shells.length ? profileLabel(localProfile()) : t('thisComputer')}</small>
            </span>
          </button>
          {shells.length > 0 && (
            <button
              type="button"
              className="icon-button small"
              title={t('chooseShell')}
              onClick={(event) => void openLocalMenu(event)}
            >
              <ChevronDown size={15} />
            </button>
          )}
        </div>
      )}
      {profiles.length === 0 ? (
        <div className="empty">
          <Server size={26} />
          <strong>{t('noConnections')}</strong>
          <p>{t('noConnectionsHint')}</p>
          <button type="button" className="button primary" onClick={() => editProfile()}>
            <Plus size={14} /> {t('newConnection')}
          </button>
          <button type="button" className="link-button" onClick={openImport}>
            {t('importConfig')}
          </button>
        </div>
      ) : (
        <div className="scroll">
          {groups.length === 0 && <div className="empty">{t('noResults')}</div>}
          {groups.map(([group, members]) => (
            <section key={group}>
              {group && <h2>{group}</h2>}
              {members?.map((profile) => {
                const open = Object.values(sessions).filter(
                  (s) => s.profile.id === profile.id && s.status === 'connected',
                ).length
                return (
                  <button
                    type="button"
                    key={profile.id}
                    className="connection"
                    onDoubleClick={() => openSession(profile)}
                    onKeyDown={(event) => event.key === 'Enter' && openSession(profile)}
                    onContextMenu={(event) => openMenu(event, profile)}
                  >
                    <span className="avatar" style={{ background: profile.color }}>
                      {profileLabel(profile).slice(0, 1).toUpperCase()}
                    </span>
                    <span className="card-text">
                      <strong>{profileLabel(profile)}</strong>
                      <small>
                        {profile.username}@{profile.host}
                        {profile.port !== 22 && `:${profile.port}`}
                      </small>
                    </span>
                    {open > 0 && (
                      <span className="open-count" title={t('connected')}>
                        {open}
                      </span>
                    )}
                  </button>
                )
              })}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
