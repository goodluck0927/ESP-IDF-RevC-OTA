import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  buildOtaCommands,
  createActivationId,
  inspectEspImage,
  preflightRelease,
  validateBaseUrl,
  validateManifestObject,
} from './preflight.js'

function fixtureImage(version = '1.2.3') {
  const bytes = new Uint8Array(320)
  bytes[0] = 0xe9
  new DataView(bytes.buffer).setUint16(12, 0x0005, true)
  bytes[23] = 1
  new DataView(bytes.buffer).setUint32(32, 0xabcd5432, true)
  const encoder = new TextEncoder()
  bytes.set(encoder.encode(version), 48)
  bytes.set(encoder.encode('revc-app'), 80)
  bytes.set(encoder.encode('ESP-IDF v6.1'), 144)
  return bytes
}

function fixtureManifest(image) {
  return {
    schema_version: 1,
    release_id: 'rel-2026-11-19-01',
    artifact_type: 'application',
    version: '1.2.3',
    chip: 'esp32c3',
    board_id: 'revc-v1',
    partition_layout: 'legacy-c3-4m-v1',
    config_schema_min: 1,
    config_schema_max: 1,
    min_bootstrap_version: '0.0.0',
    files: [{
      path: 'app.bin',
      size: image.byteLength,
      sha256: createHash('sha256').update(image).digest('hex'),
      url: '/device/v1/ota/files/rel-2026-11-19-01/app.bin',
    }],
  }
}

test('valid manifest and ESP app image pass preflight', async () => {
  const image = fixtureImage()
  const result = await preflightRelease({ imageBuffer: image, manifestObject: fixtureManifest(image) })
  assert.equal(result.ok, true)
  assert.equal(result.compatibility.partitionLayout, 'legacy-c3-4m-v1')
  assert.equal(result.image.descriptor.projectName, 'revc-app')
})

test('manifest and image mismatches fail before release', async () => {
  const image = fixtureImage()
  const manifest = fixtureManifest(image)
  manifest.files[0].size += 1
  manifest.files[0].sha256 = '0'.repeat(64)
  const result = await preflightRelease({ imageBuffer: image, manifestObject: manifest })
  assert.equal(result.ok, false)
  assert.deepEqual(result.checks.filter(check => check.status === 'fail').map(check => check.id), ['manifest-size-match', 'manifest-sha'])
})

test('merged or undersized files are rejected', () => {
  assert.throws(() => inspectEspImage(new Uint8Array(32)), /288 字节/)
  const image = fixtureImage()
  image[0] = 0x00
  image.set(new Uint8Array(32), 32)
  const info = inspectEspImage(image)
  assert.equal(info.magicOk, false)
  assert.equal(info.descriptor, null)
})

test('strict manifest rejects unknown fields and unsafe file URLs', () => {
  const image = fixtureImage()
  const manifest = fixtureManifest(image)
  manifest.extra = true
  assert.throws(() => validateManifestObject(manifest), /未知字段/)
  delete manifest.extra
  manifest.files[0].url = '/device/v1/ota/files/../app.bin'
  assert.throws(() => validateManifestObject(manifest), /url/)
})

test('base URL accepts HTTPS origins and loopback development HTTP only', () => {
  assert.deepEqual(validateBaseUrl('https://ota.example.com'), { origin: 'https://ota.example.com', dev: false })
  assert.deepEqual(validateBaseUrl('http://127.0.0.1:8080'), { origin: 'http://127.0.0.1:8080', dev: true })
  assert.throws(() => validateBaseUrl('https://ota.example.com/path'), /纯 origin/)
  assert.throws(() => validateBaseUrl('http://ota.example.com'), /HTTPS/)
})

test('generated commands quote paths and never contain service token values', () => {
  const image = fixtureImage()
  const manifest = fixtureManifest(image)
  const commands = buildOtaCommands({
    manifest,
    imageName: "build/it's app.bin",
    manifestName: 'dist/release.json',
    baseUrl: 'http://127.0.0.1:8080',
    tokenFile: "C:\\secure\\it's.token",
    activationId: createActivationId(),
    expectedActiveVersion: '1.2.2',
    shell: 'powershell',
  })
  assert.equal(commands.length, 5)
  assert.equal(commands[2].code.includes("--expected-active-version '1.2.2'"), true)
  assert.equal(commands[1].code.includes("--token-file 'C:\\secure\\it''s.token'"), true)
  assert.equal(commands.some(command => command.code.includes('OTA_SERVICE_TOKEN')), false)
})

test('command builder revalidates manifest integers and rejects credential-shaped token input', () => {
  const image = fixtureImage()
  const manifest = fixtureManifest(image)
  manifest.config_schema_min = '1; calc'
  assert.throws(() => buildOtaCommands({
    manifest,
    baseUrl: 'https://ota.example.com',
    tokenFile: 'service-token-value',
    activationId: createActivationId(),
  }), /config_schema_min/)
  manifest.config_schema_min = 1
  assert.throws(() => buildOtaCommands({
    manifest,
    baseUrl: 'https://ota.example.com',
    tokenFile: 'REV-1234567890abcdef',
    activationId: createActivationId(),
  }), /文件路径/)
})

test('IPv6 loopback and UUID versions 6-8 are accepted', async () => {
  assert.equal(validateBaseUrl('http://[::1]:8080').dev, true)
  const image = fixtureImage()
  const manifest = fixtureManifest(image)
  assert.equal(buildOtaCommands({
    manifest,
    baseUrl: 'https://ota.example.com',
    tokenFile: '/etc/revc-ota/service.token',
    activationId: '123e4567-e89b-62d3-a456-426614174000',
  }).length, 5)
})
