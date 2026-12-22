import { ChevronDown, Plus, SquareTerminal } from 'lucide-react'
import { editProfile, openLocal, openSession, profileLabel } from '../lib/actions'
import { useT } from '../lib/i18n'
import { shellItems } from '../lib/shell-menu'
import { set, useStore } from '../lib/store'

export function Welcome() {
  const t = useT()
  const profiles = useStore((s) => s.profiles)
  const shells = useStore((s) => s.shells)
  return (
    <div className="welcome">
      <div className="welcome-inner">
        <h1>{t('welcome')}</h1>
        <p>{t('welcomeText')}</p>
        <div className="welcome-grid">
          {profiles.slice(0, 6).map((profile) => (
            <button type="button" key={profile.id} className="card" onClick={() => openSession(profile)}>
              <span className="avatar" style={{ background: profile.color }}>
                {profileLabel(profile).slice(0, 1).toUpperCase()}
              </span>
              <span className="card-text">
                <strong>{profileLabel(profile)}</strong>
                <small>
                  {profile.username}@{profile.host}
                </small>
              </span>
            </button>
          ))}
          <button type="button" className="card add" onClick={openLocal}>
            <span className="avatar">
              <SquareTerminal size={16} />
            </span>
            <strong>{t('localTerminal')}</strong>
          </button>
          {shells.length > 0 && (
            <button
              type="button"
              className="card add"
              onClick={async ({ clientX: x, clientY: y }) =>
                set({ menu: { x, y, items: await shellItems() } })
              }
            >
              <span className="avatar">
                <ChevronDown size={16} />
              </span>
              <strong>{t('chooseShell')}</strong>
            </button>
          )}
          <button type="button" className="card add" onClick={() => editProfile()}>
            <span className="avatar">
              <Plus size={16} />
            </span>
            <strong>{t('newConnection')}</strong>
          </button>
        </div>
      </div>
    </div>
  )
}
