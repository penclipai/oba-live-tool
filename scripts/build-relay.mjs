import { spawnSync } from 'node:child_process'

if (process.platform === 'win32') {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      './scripts/build-video-box.ps1',
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit' },
  )
  process.exit(result.status ?? 1)
}

if (process.platform === 'darwin' || process.platform === 'linux') {
  const result = spawnSync(
    process.execPath,
    ['./scripts/build-video-box.mjs', ...process.argv.slice(2)],
    {
      stdio: 'inherit',
    },
  )
  process.exit(result.status ?? 1)
}

console.log(`Skipping relay runtime build on unsupported platform: ${process.platform}`)
process.exit(0)
