import { Shield, SquareTerminal } from 'lucide-react'
import { LOCAL, loadShells, openSession, shellLabel } from './actions'
import { t } from './i18n'
import { get, type MenuItem } from './store'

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
