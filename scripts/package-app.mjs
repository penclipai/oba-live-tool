import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const runtimeRoot = path.join(process.cwd(), 'build', 'video-box-runtime')
const builderArgs = ['--publish', 'never']

if (process.platform === 'darwin') {
  const hostArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null
  if (!hostArch) {
    console.error(`Unsupported macOS architecture for packaging: ${process.arch}`)
    process.exit(1)
  }
  const archFile = path.join(runtimeRoot, 'RUNTIME_ARCH')
  if (!fs.existsSync(archFile)) {
    console.error(`Missing relay runtime architecture marker: ${archFile}`)
    process.exit(1)
  }
  const runtimeArch = fs.readFileSync(archFile, 'utf8').trim()
  if (runtimeArch !== hostArch) {
    console.error(
      `Relay runtime architecture ${runtimeArch} does not match this Mac (${hostArch}). Rebuild the runtime on the target architecture.`,
    )
    process.exit(1)
  }
  // A single runtime directory cannot serve both DMGs. Package only the
  // architecture that matches the sidecar built on this machine.
  builderArgs.push('--mac', `--${hostArch}`)
}

const result = spawnSync('pnpm', ['exec', 'electron-builder', ...builderArgs], {
  stdio: 'inherit',
})
process.exit(result.status ?? 1)
