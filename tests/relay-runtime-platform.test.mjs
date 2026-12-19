import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { copyRuntimeTree, unixRuntimeTarget } from '../scripts/build-video-box.mjs'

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
