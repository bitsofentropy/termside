import '@fontsource-variable/inter'
import '@fontsource-variable/jetbrains-mono'
import '@xterm/xterm/css/xterm.css'
import 'dockview-react/dist/styles/dockview.css'
import './styles.css'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { init } from './lib/actions'

void init()
createRoot(document.getElementById('root') as HTMLElement).render(<App />)
