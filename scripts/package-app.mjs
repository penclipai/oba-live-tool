import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { normalizeCpuArch } from './build-video-box.mjs'

const require = createRequire(import.meta.url)

const runtimeFiles = [
  'video-box',
  path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffmpeg'),
  path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffprobe'),
  path.join('_internal', 'vendor', 'node', 'node'),
]

export function macRuntimeDirectory(arch, buildDirectory = path.join(process.cwd(), 'build')) {
  return path.join(buildDirectory, `video-box-runtime-${normalizeCpuArch(arch)}`)
}

export function readRuntimeArch(runtimeDir) {
  const marker = path.join(runtimeDir, 'RUNTIME_ARCH')
  if (!fs.existsSync(marker)) return null
  return fs.readFileSync(marker, 'utf8').trim()
}

export function macRuntimeIsComplete(arch, buildDirectory = path.join(process.cwd(), 'build')) {
  const runtimeDir = macRuntimeDirectory(arch, buildDirectory)
  if (readRuntimeArch(runtimeDir) !== normalizeCpuArch(arch)) return false
  return runtimeFiles.every(file => fs.existsSync(path.join(runtimeDir, file)))
}

export function macPackageArches({
  hostArch = process.arch,
  runtimeArches,
  ci = process.env.CI === 'true',
} = {}) {
  const host = normalizeCpuArch(hostArch)
  if (host !== 'x64' && host !== 'arm64') {
    throw new Error(`Unsupported macOS architecture for packaging: ${hostArch}`)
  }
  if (!runtimeArches.includes(host)) {
    throw new Error(
      `Missing ${host} relay runtime at ${macRuntimeDirectory(host)}. Rebuild the runtime for this Mac.`,
    )
  }
  if (ci && (!runtimeArches.includes('x64') || !runtimeArches.includes('arm64'))) {
    throw new Error(
      'macOS CI packaging requires both x64 and arm64 relay runtimes so each DMG gets a matching sidecar.',
    )
  }
  return ['x64', 'arm64'].filter(arch => runtimeArches.includes(arch))
}

export function electronBuilderCliPath() {
  return require.resolve('electron-builder/cli.js')
}

export function launchElectronBuilder(builderArgs, spawn = spawnSync) {
  const result = spawn(process.execPath, [electronBuilderCliPath(), ...builderArgs], {
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(`Failed to launch electron-builder: ${result.error.message}`)
    return 1
  }
  if (result.signal) {
    console.error(`electron-builder exited from signal ${result.signal}`)
    return 1
  }
  return result.status ?? 1
}

function packageApp() {
  const builderArgs = ['--publish', 'never']

  if (process.platform === 'darwin') {
    const buildDirectory = path.join(process.cwd(), 'build')
    const runtimeArches = ['x64', 'arm64'].filter(arch =>
      macRuntimeIsComplete(arch, buildDirectory),
    )
    const arches = macPackageArches({ runtimeArches })
    builderArgs.push('--mac', ...arches.map(arch => `--${arch}`))
  }

  process.exit(launchElectronBuilder(builderArgs))
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    packageApp()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
