import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceRoot = path.join(repoRoot, 'vendor', 'video-box')
const buildRoot = path.join(repoRoot, 'build')
const hostRuntimeRoot = path.join(buildRoot, 'video-box-runtime')
const downloadRoot = path.join(buildRoot, 'downloads')
const upstreamUrl = 'https://github.com/penclipai/DouyinLiveRecorder.git'
const upstreamCommit = 'add187f8d8c7ff7d231fcbee45cbb4f1ed247d3a'
const nodeVersion = '24.19.0'

const NODE_ARCHIVES = {
  'linux-x64': {
    file: `node-v${nodeVersion}-linux-x64.tar.xz`,
    sha256: '14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647',
  },
  'linux-arm64': {
    file: `node-v${nodeVersion}-linux-arm64.tar.xz`,
    sha256: '01443c1e1a29e531ccad5a46fefa6df490d2189c49f7955904aecdbb0fe86fdc',
  },
  'darwin-x64': {
    file: `node-v${nodeVersion}-darwin-x64.tar.xz`,
    sha256: 'd35e95230f46f6f0751df497c56622c6735e05d5e1fb1630996a005b9d328fe4',
  },
  'darwin-arm64': {
    file: `node-v${nodeVersion}-darwin-arm64.tar.xz`,
    sha256: '3f1cf157479c1480352083105e13faf9d008ede98e7e157746b6df940d197b94',
  },
}

const FFMPEG_ARCHIVES = {
  'linux-x64': {
    kind: 'tar.xz',
    files: [
      {
        file: 'ffmpeg-n8.1.1-9-g58d4114d36-linux64-gpl-8.1.tar.xz',
        url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-05-31-13-22/ffmpeg-n8.1.1-9-g58d4114d36-linux64-gpl-8.1.tar.xz',
        sha256: '0d14781b885c491f5c3b799cbe7d3a26ba8a7eb01935483185e31ea7d79c8cd3',
      },
    ],
    notice: 'FFmpeg is the BtbN n8.1.1 GPL static build for Linux x64.',
  },
  'linux-arm64': {
    kind: 'tar.xz',
    files: [
      {
        file: 'ffmpeg-n8.1.1-9-g58d4114d36-linuxarm64-gpl-8.1.tar.xz',
        url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-05-31-13-22/ffmpeg-n8.1.1-9-g58d4114d36-linuxarm64-gpl-8.1.tar.xz',
        sha256: 'e43b652753a7294d54e73e5d7d4040735cdad3c2f1439c4b2bbd6d275649ab31',
      },
    ],
    notice: 'FFmpeg is the BtbN n8.1.1 GPL static build for Linux arm64.',
  },
  'darwin-x64': {
    kind: 'zip-pair',
    files: [
      {
        file: 'ffmpeg-8.1.1-macos-amd64.zip',
        url: 'https://ffmpeg.martin-riedl.de/download/macos/amd64/1778768838_8.1.1/ffmpeg.zip',
        sha256: '8cb711bfa6f66033112d708dc275220419d0fdb49c5b752f8db25f11a92d321f',
        binary: 'ffmpeg',
      },
      {
        file: 'ffprobe-8.1.1-macos-amd64.zip',
        url: 'https://ffmpeg.martin-riedl.de/download/macos/amd64/1778768838_8.1.1/ffprobe.zip',
        sha256: 'e9b9b83fef584c367b27c683a1172921b4f48fa8bd5df6712ef54e63b915ea50',
        binary: 'ffprobe',
      },
    ],
    notice: 'FFmpeg is Martin Riedl 8.1.1 for macOS Intel.',
  },
  'darwin-arm64': {
    kind: 'zip-pair',
    files: [
      {
        file: 'ffmpeg-8.1.1-macos-arm64.zip',
        url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1778761665_8.1.1/ffmpeg.zip',
        sha256: 'a05b1a47bb3ac89a95a55eec713f8bbb347051bb07015f3b7d08fb62ed81a21e',
        binary: 'ffmpeg',
      },
      {
        file: 'ffprobe-8.1.1-macos-arm64.zip',
        url: 'https://ffmpeg.martin-riedl.de/download/macos/arm64/1778761665_8.1.1/ffprobe.zip',
        sha256: '135e70d2518beeb568183952dbc4bdeca1628dd49a7376d57e6b27dbc57d209f',
        binary: 'ffprobe',
      },
    ],
    notice: 'FFmpeg is Martin Riedl 8.1.1 for macOS Apple Silicon.',
  },
}

export function normalizeCpuArch(arch) {
  if (arch === 'x64' || arch === 'x86_64' || arch === 'amd64') return 'x64'
  if (arch === 'arm64' || arch === 'aarch64') return 'arm64'
  return arch
}

export function unixRuntimeDirectory(arch, buildDirectory = buildRoot) {
  const normalized = normalizeCpuArch(arch)
  if (normalized !== 'x64' && normalized !== 'arm64') {
    throw new Error(`Unsupported CPU architecture for the relay runtime: ${arch}`)
  }
  return path.join(buildDirectory, `video-box-runtime-${normalized}`)
}

export function macRuntimeBuildPlan({
  platform = process.platform,
  hostArch = process.arch,
  requestedArch = null,
  ci = process.env.CI === 'true',
} = {}) {
  const host = normalizeCpuArch(hostArch)
  if (platform !== 'darwin') {
    return { arches: [normalizeCpuArch(requestedArch || host)], requireOtherArch: false }
  }
  if (requestedArch) return { arches: [normalizeCpuArch(requestedArch)], requireOtherArch: false }
  if (host === 'arm64') return { arches: ['arm64', 'x64'], requireOtherArch: ci }
  if (host === 'x64') return { arches: ['x64'], requireOtherArch: false }
  throw new Error(`Unsupported macOS architecture for the relay runtime: ${hostArch}`)
}

export function archLaunchPrefix(targetArch, hostArch = process.arch, platform = process.platform) {
  const target = normalizeCpuArch(targetArch)
  const host = normalizeCpuArch(hostArch)
  if (platform !== 'darwin' || target === host) return []
  if (host === 'arm64' && target === 'x64') return ['arch', '-x86_64']
  throw new Error(
    `Cannot build a ${target} relay runtime on ${host} ${platform}. Build that architecture on a matching machine.`,
  )
}

export function unixRuntimeTarget(platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`Unix relay runtime builds support darwin and linux, not ${platform}`)
  }
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported CPU architecture for the relay runtime: ${arch}`)
  }
  const key = `${platform}-${arch}`
  const node = NODE_ARCHIVES[key]
  const ffmpeg = FFMPEG_ARCHIVES[key]
  if (!node || !ffmpeg) throw new Error(`No pinned relay runtime archives for ${key}`)
  return {
    key,
    platform,
    arch,
    sidecarName: 'video-box',
    ffmpegName: 'ffmpeg',
    ffprobeName: 'ffprobe',
    nodeName: 'node',
    node: {
      ...node,
      url: `https://nodejs.org/dist/v${nodeVersion}/${node.file}`,
    },
    ffmpeg,
  }
}

function fail(message) {
  throw new Error(message)
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.status !== 0)
    fail(`${command} ${args.join(' ')} failed with exit code ${result.status ?? 'null'}`)
  return result
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return (result.stdout || '').trim()
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function assertInsideBuild(target) {
  const resolved = path.resolve(target)
  const prefix = path.resolve(buildRoot) + path.sep
  if (resolved !== path.resolve(buildRoot) && !resolved.startsWith(prefix)) {
    fail(`Refusing to modify a path outside build/: ${resolved}`)
  }
  return resolved
}

function removeBuildDirectory(target) {
  const resolved = assertInsideBuild(target)
  fs.rmSync(resolved, { recursive: true, force: true })
}

async function download(url, destination) {
  const response = await fetch(url)
  if (!response.ok) fail(`Download failed (${response.status}): ${url}`)
  fs.writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
}

async function ensureDownload(url, destination, expectedHash) {
  if (!fs.existsSync(destination)) await download(url, destination)
  const actual = sha256File(destination)
  if (actual !== expectedHash)
    fail(`SHA256 mismatch for ${destination}. Expected ${expectedHash}, got ${actual}`)
}

function findFile(root, predicate) {
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (predicate(entry.name, full)) return full
    }
  }
  return null
}

function chmodIfNeeded(filePath) {
  fs.chmodSync(filePath, 0o755)
}

export function copyRuntimeTree(source, destination) {
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true })
}

function assertRuntimeSymlinksStayInside(runtimeDir) {
  const root = path.resolve(runtimeDir)
  const stack = [root]
  while (stack.length) {
    const current = stack.pop()
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full)
        if (path.isAbsolute(target)) {
          fail(`Runtime symlink must stay relative: ${full} -> ${target}`)
        }
        const resolved = path.resolve(path.dirname(full), target)
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          fail(`Runtime symlink escapes the runtime directory: ${full} -> ${target}`)
        }
      } else if (entry.isDirectory()) {
        stack.push(full)
      }
    }
  }
}

function extractArchive(archivePath, destination) {
  fs.mkdirSync(destination, { recursive: true })
  if (archivePath.endsWith('.zip')) {
    run('python3', ['-m', 'zipfile', '-e', archivePath, destination])
    return
  }
  run('tar', ['-xf', archivePath, '-C', destination])
}

function launch(prefix, command, args, options = {}) {
  if (prefix.length === 0) return spawnSync(command, args, options)
  return spawnSync(prefix[0], [...prefix.slice(1), command, ...args], options)
}

function resolvePython(prefix, targetArch) {
  const candidates = [process.env.VIDEO_BOX_PYTHON, 'python3.14', 'python3', 'python'].filter(
    Boolean,
  )
  const uvFind = spawnSync('uv', ['python', 'find', '3.14'], { encoding: 'utf8' })
  if (uvFind.status === 0 && uvFind.stdout.trim()) candidates.unshift(uvFind.stdout.trim())
  for (const candidate of candidates) {
    const versionResult = launch(prefix, candidate, ['--version'], { encoding: 'utf8' })
    if (versionResult.status !== 0) continue
    const version = (versionResult.stdout || versionResult.stderr || '').trim()
    if (!/^Python 3\.14\./.test(version)) continue
    const machineResult = launch(
      prefix,
      candidate,
      ['-c', 'import platform; print(platform.machine())'],
      { encoding: 'utf8' },
    )
    if (machineResult.status !== 0) continue
    const machine = normalizeCpuArch((machineResult.stdout || '').trim())
    if (machine !== targetArch) continue
    return { command: candidate, version, machine }
  }
  fail(
    `Python 3.14 for ${targetArch} is required to build the relay runtime.` +
      (prefix.length ? ` Launch it with ${prefix.join(' ')}.` : ''),
  )
}

function copyRuntimeNotices(runtimeDir, ffmpegNotice, nodeUrl, nodeSha256) {
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(runtimeDir, 'LICENSE.txt'))
  fs.writeFileSync(
    path.join(runtimeDir, 'NOTICE.txt'),
    [
      `video-box contains a pinned copy of DouyinLiveRecorder (${upstreamCommit}).`,
      `${ffmpegNotice} FFmpeg is distributed under its own licenses in _internal/vendor/ffmpeg.`,
      `Node.js is v${nodeVersion} from ${nodeUrl} (SHA-256 ${nodeSha256}) and is distributed under its own license in _internal/vendor/node.`,
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    path.join(runtimeDir, 'README.txt'),
    'This backend is launched by OBA Live Tool. Runtime settings, logs, locks, and instance metadata are stored in the app data directory passed with --data-dir.\n',
  )
}

function publishHostRuntime(runtimeDir, arch) {
  if (normalizeCpuArch(process.arch) !== arch) return
  removeBuildDirectory(hostRuntimeRoot)
  copyRuntimeTree(runtimeDir, hostRuntimeRoot)
  assertRuntimeSymlinksStayInside(hostRuntimeRoot)
}

async function buildUnixRuntime({ clean = false, arch = process.arch } = {}) {
  const target = unixRuntimeTarget(process.platform, normalizeCpuArch(arch))
  const prefix = archLaunchPrefix(target.arch)
  const runtimeRoot = unixRuntimeDirectory(target.arch)
  const workRoot = path.join(buildRoot, `video-box-work-${target.arch}`)
  const venvRoot = path.join(buildRoot, `video-box-venv-${target.arch}`)
  if (!fs.existsSync(sourceRoot)) fail(`Missing tracked video-box source: ${sourceRoot}`)
  if (clean) {
    for (const directory of [workRoot, runtimeRoot, venvRoot, hostRuntimeRoot]) {
      removeBuildDirectory(directory)
    }
  }
  fs.mkdirSync(buildRoot, { recursive: true })
  fs.mkdirSync(downloadRoot, { recursive: true })

  const nodeArchive = path.join(downloadRoot, target.node.file)
  await ensureDownload(target.node.url, nodeArchive, target.node.sha256)
  for (const file of target.ffmpeg.files) {
    await ensureDownload(file.url, path.join(downloadRoot, file.file), file.sha256)
  }

  removeBuildDirectory(workRoot)
  copyRuntimeTree(sourceRoot, workRoot)
  removeBuildDirectory(path.join(workRoot, '__pycache__'))

  run('git', [
    'clone',
    '--filter=blob:none',
    upstreamUrl,
    path.join(workRoot, 'DouyinLiveRecorder'),
  ])
  run('git', ['checkout', '--detach', upstreamCommit], {
    cwd: path.join(workRoot, 'DouyinLiveRecorder'),
  })
  const actualCommit = runCapture('git', ['rev-parse', 'HEAD'], {
    cwd: path.join(workRoot, 'DouyinLiveRecorder'),
  })
  if (actualCommit !== upstreamCommit) fail('Upstream commit verification failed')

  const python = resolvePython(prefix, target.arch)
  if (!/^Python 3\.14\./.test(python.version)) {
    fail(`Python 3.14 is required; found '${python.version}'`)
  }
  const runTarget = (command, args, options = {}) => {
    const result = launch(prefix, command, args, { stdio: 'inherit', ...options })
    if (result.status !== 0) {
      fail(`${command} ${args.join(' ')} failed with exit code ${result.status ?? 'null'}`)
    }
    return result
  }
  runTarget(python.command, ['-m', 'venv', venvRoot])
  const venvPython = path.join(venvRoot, 'bin', 'python')
  runTarget(venvPython, [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '-r',
    path.join(workRoot, 'requirements.lock'),
  ])
  runTarget(venvPython, [
    path.join(workRoot, 'patch_upstream_logger.py'),
    path.join(workRoot, 'DouyinLiveRecorder'),
  ])

  const ffmpegBinDir = path.join(workRoot, 'vendor', 'ffmpeg', 'bin')
  fs.mkdirSync(ffmpegBinDir, { recursive: true })
  if (target.ffmpeg.kind === 'tar.xz') {
    const ffmpegExtract = path.join(workRoot, 'ffmpeg-extract')
    removeBuildDirectory(ffmpegExtract)
    extractArchive(path.join(downloadRoot, target.ffmpeg.files[0].file), ffmpegExtract)
    const ffmpegBin = findFile(ffmpegExtract, name => name === 'ffmpeg')
    const ffprobeBin = findFile(ffmpegExtract, name => name === 'ffprobe')
    if (!ffmpegBin || !ffprobeBin) fail('FFmpeg archive does not contain ffmpeg and ffprobe')
    fs.copyFileSync(ffmpegBin, path.join(ffmpegBinDir, 'ffmpeg'))
    fs.copyFileSync(ffprobeBin, path.join(ffmpegBinDir, 'ffprobe'))
    const license = findFile(ffmpegExtract, name => /license/i.test(name))
    if (license)
      fs.copyFileSync(license, path.join(workRoot, 'vendor', 'ffmpeg', path.basename(license)))
  } else {
    for (const file of target.ffmpeg.files) {
      const extractDir = path.join(workRoot, `${file.binary}-extract`)
      removeBuildDirectory(extractDir)
      extractArchive(path.join(downloadRoot, file.file), extractDir)
      const binary = findFile(extractDir, name => name === file.binary)
      if (!binary) fail(`FFmpeg archive does not contain ${file.binary}`)
      fs.copyFileSync(binary, path.join(ffmpegBinDir, file.binary))
    }
  }
  chmodIfNeeded(path.join(ffmpegBinDir, 'ffmpeg'))
  chmodIfNeeded(path.join(ffmpegBinDir, 'ffprobe'))

  const nodeExtract = path.join(workRoot, 'node-extract')
  removeBuildDirectory(nodeExtract)
  extractArchive(nodeArchive, nodeExtract)
  const nodeExecutable = findFile(
    nodeExtract,
    (name, full) => name === 'node' && full.includes(`${path.sep}bin${path.sep}`),
  )
  if (!nodeExecutable) fail('Node archive does not contain bin/node')
  const nodeVendor = path.join(workRoot, 'vendor', 'node')
  fs.mkdirSync(nodeVendor, { recursive: true })
  fs.copyFileSync(nodeExecutable, path.join(nodeVendor, 'node'))
  chmodIfNeeded(path.join(nodeVendor, 'node'))
  const nodeLicense = findFile(nodeExtract, name => name === 'LICENSE')
  if (!nodeLicense) fail('Node archive does not contain LICENSE')
  fs.copyFileSync(nodeLicense, path.join(nodeVendor, 'LICENSE'))

  runTarget(
    venvPython,
    [
      '-m',
      'PyInstaller',
      '--clean',
      '--noconfirm',
      path.join(workRoot, 'packaging', 'video-box.spec'),
    ],
    {
      cwd: workRoot,
    },
  )
  const builtRuntime = path.join(workRoot, 'dist', 'video-box')
  for (const required of [
    'video-box',
    path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffmpeg'),
    path.join('_internal', 'vendor', 'ffmpeg', 'bin', 'ffprobe'),
    path.join('_internal', 'vendor', 'node', 'node'),
    path.join('_internal', 'vendor', 'node', 'LICENSE'),
    path.join('_internal', 'DouyinLiveRecorder', 'LICENSE'),
  ]) {
    if (!fs.existsSync(path.join(builtRuntime, required))) {
      fail(`PyInstaller output is missing required runtime file: ${required}`)
    }
  }
  chmodIfNeeded(path.join(builtRuntime, 'video-box'))
  removeBuildDirectory(runtimeRoot)
  copyRuntimeTree(builtRuntime, runtimeRoot)
  copyRuntimeNotices(runtimeRoot, target.ffmpeg.notice, target.node.url, target.node.sha256)
  fs.writeFileSync(path.join(runtimeRoot, 'RUNTIME_ARCH'), `${target.arch}\n`)
  chmodIfNeeded(path.join(runtimeRoot, 'video-box'))
  assertRuntimeSymlinksStayInside(runtimeRoot)
  publishHostRuntime(runtimeRoot, target.arch)

  const verificationDataDir = path.join(buildRoot, `video-box-verification-${target.arch}`)
  removeBuildDirectory(verificationDataDir)
  fs.mkdirSync(verificationDataDir, { recursive: true })
  const verification = launch(
    prefix,
    path.join(runtimeRoot, 'video-box'),
    ['--verify-runtime', '--data-dir', verificationDataDir],
    {
      stdio: 'inherit',
      env: { ...process.env, PATH: `/usr/bin${path.delimiter}/bin` },
    },
  )
  if (verification.status !== 0)
    fail(`bundled runtime verification failed with exit code ${verification.status}`)
  const reportPath = path.join(verificationDataDir, 'runtime-check.json')
  if (!fs.existsSync(reportPath)) fail('Bundled runtime did not write runtime-check.json')
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  if (!report.ok || report.nodeVersion !== `v${nodeVersion}`) {
    fail(`Bundled runtime verification failed: ${fs.readFileSync(reportPath, 'utf8')}`)
  }
  removeBuildDirectory(verificationDataDir)
  console.log(`Built verified ${target.arch} relay runtime: ${runtimeRoot}`)
}

function requestedArch(argv = process.argv) {
  const flag = argv.find(argument => argument.startsWith('--arch='))
  return flag ? flag.slice('--arch='.length) : null
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    fail(
      'scripts/build-video-box.mjs builds the macOS and Linux relay runtime. Use scripts/build-video-box.ps1 on Windows.',
    )
  }
  const clean = process.argv.includes('--clean') || process.argv.includes('-Clean')
  const plan = macRuntimeBuildPlan({ requestedArch: requestedArch() })
  ;(async () => {
    for (const [index, arch] of plan.arches.entries()) {
      try {
        await buildUnixRuntime({ clean: clean && index === 0, arch })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (index > 0 && !plan.requireOtherArch) {
          console.warn(`Skipping ${arch} relay runtime: ${message}`)
          continue
        }
        throw error
      }
    }
  })().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
