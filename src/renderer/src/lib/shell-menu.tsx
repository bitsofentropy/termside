import { Plus, Shield, SquareTerminal } from 'lucide-react'
import type { Profile } from '../../../shared/types'
import { editProfile, LOCAL, loadShells, openLocal, openSession, profileLabel, shellLabel } from './actions'
import { t } from './i18n'
import { get, type MenuItem, set } from './store'

/** Every shell of this computer, and those of Windows once more with administrator rights. */
export async function shellItems(): Promise<(MenuItem | 'separator')[]> {
  await loadShells()
  const { shells } = get()
  return [
    ...shells.map((shell) => ({
      label: shellLabel(shell),
      icon: <SquareTerminal />,
      run: () => openSession({ ...LOCAL, shell }),
    })),
    'separator',
    ...shells
      .filter((shell) => !shell.startsWith('wsl:'))
      .map((shell) => ({
        label: t('asAdmin', shellLabel(shell)),
        icon: <Shield />,
        run: () => openSession({ ...LOCAL, shell, admin: true }),
      })),
  ]
}

/** Connections by their group, both in the order of their names. */
export function groupProfiles(profiles: Profile[]): [string, Profile[]][] {
  const sorted = profiles.toSorted((a, b) =>
    profileLabel(a).localeCompare(profileLabel(b), undefined, { numeric: true }),
  )
  return Object.entries(Object.groupBy(sorted, (p) => p.group) as Record<string, Profile[]>).toSorted(
    ([a], [b]) => a.localeCompare(b),
  )
}

/** Offers everything that can be opened in a new tab. */
export async function openNewTabMenu(event: React.MouseEvent): Promise<void> {
  event.preventDefault()
  const { clientX: x, clientY: y } = event
  const { profiles, shells } = get()
  const local = shells.length
    ? await shellItems()
    : [{ label: t('localTerminal'), icon: <SquareTerminal />, run: openLocal }]
  const items: (MenuItem | 'separator')[] = groupProfiles(profiles).flatMap(([, members]) => [
    ...members.map((profile) => ({
      label: profileLabel(profile),
      icon: <span className="menu-color" style={{ background: profile.color }} />,
      run: () => openSession(profile),
    })),
    'separator' as const,
  ])
  items.push(...local, 'separator', { label: t('newConnection'), icon: <Plus />, run: () => editProfile() })
  set({ menu: { x, y, items } })
}
