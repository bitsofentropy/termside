// node-pty 1.1 publishes this helper for macOS without the permission to execute it, and then
// no local terminal can start.
import { chmodSync, existsSync } from 'node:fs'

for (const arch of ['arm64', 'x64']) {
  const helper = new URL(`../node_modules/node-pty/prebuilds/darwin-${arch}/spawn-helper`, import.meta.url)
  if (existsSync(helper)) chmodSync(helper, 0o755)
}
