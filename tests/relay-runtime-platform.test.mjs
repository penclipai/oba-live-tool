import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  archLaunchPrefix,
  copyRuntimeTree,
  macRuntimeBuildPlan,
  unixRuntimeDirectory,
  unixRuntimeTarget,
} from '../scripts/build-video-box.mjs'
import {
  electronBuilderCliPath,
  launchElectronBuilder,
  macPackageArches,
  macRuntimeIsComplete,
} from '../scripts/package-app.mjs'

test('unix runtime archives use platform-native FFmpeg, ffprobe, and Node names', () => {
  const linux = unixRuntimeTarget('linux', 'x64')
  assert.equal(linux.sidecarName, 'video-box')
  assert.equal(linux.ffmpegName, 'ffmpeg')
  assert.equal(linux.ffprobeName, 'ffprobe')
  assert.equal(linux.nodeName, 'node')
  assert.match(linux.node.file, /linux-x64/)
  assert.match(linux.ffmpeg.files[0].file, /linux64/)

  const linuxArm = unixRuntimeTarget('linux', 'arm64')
  assert.match(linuxArm.node.file, /linux-arm64/)
  assert.match(linuxArm.ffmpeg.files[0].file, /linuxarm64/)

  const macIntel = unixRuntimeTarget('darwin', 'x64')
  assert.equal(macIntel.sidecarName, 'video-box')
  assert.equal(macIntel.ffmpeg.files[0].binary, 'ffmpeg')
  assert.equal(macIntel.ffmpeg.files[1].binary, 'ffprobe')
  assert.match(macIntel.node.file, /darwin-x64/)

  const macArm = unixRuntimeTarget('darwin', 'arm64')
  assert.match(macArm.node.file, /darwin-arm64/)
  assert.match(macArm.ffmpeg.files[0].url, /macos\/arm64/)
})

test('unix runtime builder rejects Windows and unknown architectures', () => {
  assert.throws(() => unixRuntimeTarget('win32', 'x64'), /darwin and linux/)
  assert.throws(() => unixRuntimeTarget('linux', 'ia32'), /architecture/)
})

test('Apple Silicon builds both macOS runtime architectures and CI requires both DMGs', () => {
  assert.deepEqual(macRuntimeBuildPlan({ platform: 'darwin', hostArch: 'arm64', ci: true }), {
    arches: ['arm64', 'x64'],
    requireOtherArch: true,
  })
  assert.deepEqual(macRuntimeBuildPlan({ platform: 'darwin', hostArch: 'x64', ci: true }), {
    arches: ['x64'],
    requireOtherArch: false,
  })
  assert.deepEqual(archLaunchPrefix('x64', 'arm64', 'darwin'), ['arch', '-x86_64'])
  assert.deepEqual(archLaunchPrefix('arm64', 'arm64', 'darwin'), [])
  assert.throws(() => archLaunchPrefix('arm64', 'x64', 'darwin'), /matching machine/)
  assert.match(unixRuntimeDirectory('x64', '/tmp/build'), /video-box-runtime-x64$/)
  assert.match(unixRuntimeDirectory('arm64', '/tmp/build'), /video-box-runtime-arm64$/)

  assert.deepEqual(
    macPackageArches({ hostArch: 'arm64', runtimeArches: ['arm64', 'x64'], ci: true }),
    ['x64', 'arm64'],
  )
  assert.deepEqual(macPackageArches({ hostArch: 'arm64', runtimeArches: ['arm64'], ci: false }), [
    'arm64',
  ])
  assert.throws(
    () => macPackageArches({ hostArch: 'arm64', runtimeArches: ['arm64'], ci: true }),
    /both x64 and arm64/,
  )
  assert.throws(
    () => macPackageArches({ hostArch: 'arm64', runtimeArches: ['x64'], ci: false }),
    /Missing arm64/,
  )
})

test('packaging launches the electron-builder CLI through Node', () => {
  const cli = electronBuilderCliPath()
  assert.equal(path.basename(cli), 'cli.js')
  assert.match(cli, /electron-builder/)
  assert.equal(fs.existsSync(cli), true)

  let launched
  const status = launchElectronBuilder(
    ['--publish', 'never', '--mac', '--arm64'],
    (command, args) => {
      launched = { command, args }
      return { status: 0 }
    },
  )
  assert.equal(status, 0)
  assert.equal(launched.command, process.execPath)
  assert.equal(launched.args[0], cli)
  assert.deepEqual(launched.args.slice(1), ['--publish', 'never', '--mac', '--arm64'])
})

test('packaging prints the spawn error when electron-builder cannot start', () => {
  const errors = []
  const original = console.error
  console.error = message => {
    errors.push(String(message))
  }
  try {
    const status = launchElectronBuilder(['--publish', 'never'], () => ({
      error: new Error('spawn pnpm ENOENT'),
      status: null,
    }))
    assert.equal(status, 1)
    assert.match(errors.join('\n'), /Failed to launch electron-builder: spawn pnpm ENOENT/)
  } finally {
    console.error = original
  }
})

test('macOS packaging rejects a runtime whose architecture marker does not match', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-box-runtime-arch-'))
  const runtimeDir = path.join(root, 'video-box-runtime-arm64')
  fs.mkdirSync(path.join(runtimeDir, '_internal', 'vendor', 'ffmpeg', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(runtimeDir, '_internal', 'vendor', 'node'), { recursive: true })
  for (const file of [
    'video-box',
    path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffmpeg'),
    path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffprobe'),
    path.join('_internal', 'vendor', 'node', 'node'),
  ]) {
    fs.writeFileSync(path.join(runtimeDir, file), 'bin')
  }
  fs.writeFileSync(path.join(runtimeDir, 'RUNTIME_ARCH'), 'x64\n')
  assert.equal(macRuntimeIsComplete('arm64', root), false)
  fs.writeFileSync(path.join(runtimeDir, 'RUNTIME_ARCH'), 'arm64\n')
  assert.equal(macRuntimeIsComplete('arm64', root), true)
  fs.rmSync(root, { recursive: true, force: true })
})

test('runtime copies keep relative symlink targets after the source tree is removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'video-box-copy-'))
  const source = path.join(root, 'src')
  const destination = path.join(root, 'dst')
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(source, 'libpython.so'), 'lib')
  fs.symlinkSync('libpython.so', path.join(source, 'libpython.so.1'))
  copyRuntimeTree(source, destination)
  assert.equal(fs.readlinkSync(path.join(destination, 'libpython.so.1')), 'libpython.so')
  fs.rmSync(source, { recursive: true, force: true })
  assert.equal(fs.readFileSync(path.join(destination, 'libpython.so.1'), 'utf8'), 'lib')
  fs.rmSync(root, { recursive: true, force: true })
})
