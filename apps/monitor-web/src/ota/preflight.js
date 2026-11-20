export const ESP_IMAGE_MAGIC = 0xe9
export const ESP_APP_DESC_MAGIC_WORD = 0xabcd5432
export const CHIP_NAME_TO_ID = Object.freeze({ esp32c3: 0x0005 })
export const PARTITION_LAYOUTS = Object.freeze({
  'legacy-c3-4m-v1': Object.freeze({ label: 'Legacy C3 4MB', appSlotSize: 0x1f0000, maxAppImageSize: 0x1f0000 }),
  'revc-4m-v1': Object.freeze({ label: 'RevC 4MB', appSlotSize: 0x180000, maxAppImageSize: 0x180000 }),
})

const RELEASE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,126}$/
const BOARD_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const MANIFEST_FIELDS = [
  'schema_version',
  'release_id',
  'artifact_type',
  'version',
  'chip',
  'board_id',
  'partition_layout',
  'config_schema_min',
  'config_schema_max',
  'min_bootstrap_version',
  'files',
]
const FILE_FIELDS = ['path', 'size', 'sha256', 'url']

function fail(message) {
  throw new Error(message)
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 必须是 JSON 对象`)
  return value
}

function requireAllowedKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} 含未知字段 ${key}`)
  }
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} 必须是非空字符串`)
  return value
}

function requireInteger(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} 必须是 ${min}–${max} 的整数`)
  return value
}

function requireSemVer(value, label) {
  const text = requireString(value, label)
  if (text.length > 255 || !SEMVER_PATTERN.test(text)) fail(`${label} 不是合法 SemVer`)
  const numeric = text.split(/[.+-]/, 3).map(Number)
  if (numeric.some(number => number > 2147483647)) fail(`${label} 的数字版本超过固件可比较范围`)
  return text
}

function readFixedString(bytes, offset, length) {
  const slice = bytes.subarray(offset, offset + length)
  const stop = slice.indexOf(0)
  return new TextDecoder('latin1').decode(stop === -1 ? slice : slice.subarray(0, stop)).trim()
}

function addCheck(checks, id, label, passed, detail, warning = false) {
  checks.push({ id, label, status: passed ? (warning ? 'warn' : 'pass') : 'fail', detail })
}

export function validateManifestObject(input) {
  const manifest = requireObject(input, 'manifest')
  requireAllowedKeys(manifest, MANIFEST_FIELDS, 'manifest')
  if (manifest.schema_version !== 1) fail('manifest.schema_version 必须为 1')
  const releaseId = requireString(manifest.release_id, 'manifest.release_id')
  if (!RELEASE_ID_PATTERN.test(releaseId) || releaseId.includes('..')) fail('manifest.release_id 格式不合法')
  if (manifest.artifact_type !== 'application') fail('manifest.artifact_type 仅支持 application')
  requireSemVer(manifest.version, 'manifest.version')
  if (manifest.chip !== 'esp32c3') fail('manifest.chip 仅支持 esp32c3')
  const boardId = requireString(manifest.board_id, 'manifest.board_id')
  if (!BOARD_ID_PATTERN.test(boardId)) fail('manifest.board_id 格式不合法')
  const layout = manifest.partition_layout
  if (!Object.hasOwn(PARTITION_LAYOUTS, layout)) fail('manifest.partition_layout 不受支持')
  requireInteger(manifest.config_schema_min, 'manifest.config_schema_min', 1, 65535)
  requireInteger(manifest.config_schema_max, 'manifest.config_schema_max', 1, 65535)
  if (manifest.config_schema_min > manifest.config_schema_max) fail('manifest 配置版本下限不能大于上限')
  requireSemVer(manifest.min_bootstrap_version, 'manifest.min_bootstrap_version')
  if (!Array.isArray(manifest.files) || manifest.files.length !== 1) fail('manifest.files 必须只有一个 app.bin')
  const file = requireObject(manifest.files[0], 'manifest.files[0]')
  requireAllowedKeys(file, FILE_FIELDS, 'manifest.files[0]')
  if (file.path !== 'app.bin') fail('manifest.files[0].path 必须是 app.bin')
  requireInteger(file.size, 'manifest.files[0].size', 1, Number.MAX_SAFE_INTEGER)
  if (typeof file.sha256 !== 'string' || !SHA256_PATTERN.test(file.sha256)) fail('manifest.files[0].sha256 必须是 64 位小写十六进制')
  const expectedUrl = `/device/v1/ota/files/${releaseId}/app.bin`
  if (file.url !== expectedUrl) fail(`manifest.files[0].url 必须是 ${expectedUrl}`)
  return manifest
}

export function inspectEspImage(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.byteLength < 288) fail('app.bin 小于 288 字节，无法包含完整应用描述符')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    magicOk: bytes[0] === ESP_IMAGE_MAGIC,
    chipId: view.getUint16(12, true),
    hashAppended: bytes[23] === 1,
    descriptor: view.getUint32(32, true) === ESP_APP_DESC_MAGIC_WORD
      ? {
          version: readFixedString(bytes, 48, 32),
          projectName: readFixedString(bytes, 80, 32),
          idfVersion: readFixedString(bytes, 144, 32),
        }
      : null,
  }
}

export async function sha256Hex(input) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', input)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function preflightRelease({ imageBuffer, manifestObject, imageName = 'app.bin', manifestName = 'manifest.json' }) {
  const checks = []
  const manifest = validateManifestObject(manifestObject)
  const bytes = imageBuffer instanceof Uint8Array ? imageBuffer : new Uint8Array(imageBuffer)
  const layout = PARTITION_LAYOUTS[manifest.partition_layout]
  const expectedChipId = CHIP_NAME_TO_ID[manifest.chip]
  const actualSha256 = await sha256Hex(bytes)

  addCheck(checks, 'file-name', '工件命名', imageName.toLowerCase() === 'app.bin' && manifestName.toLowerCase().endsWith('.json'), imageName.toLowerCase() === 'app.bin' && manifestName.toLowerCase().endsWith('.json') ? '镜像与 manifest 命名清晰' : '建议命名为 app.bin 与 <release-id>.json', imageName.toLowerCase() !== 'app.bin' || !manifestName.toLowerCase().endsWith('.json'))
  addCheck(checks, 'manifest-size', 'manifest 结构', true, `版本 ${manifest.version} · ${manifest.release_id}`)
  addCheck(checks, 'slot', '槽位容量', bytes.byteLength <= layout.maxAppImageSize, `${formatBytes(bytes.byteLength)} / ${formatBytes(layout.maxAppImageSize)} · 剩余 ${formatBytes(Math.max(0, layout.maxAppImageSize - bytes.byteLength))}`)
  addCheck(checks, 'manifest-size-match', '文件大小一致', manifest.files[0].size === bytes.byteLength, `manifest ${manifest.files[0].size} 字节 · 实际 ${bytes.byteLength} 字节`)
  addCheck(checks, 'manifest-sha', 'SHA-256 一致', manifest.files[0].sha256 === actualSha256, `manifest ${manifest.files[0].sha256.slice(0, 12)}… · 实际 ${actualSha256.slice(0, 12)}…`)

  let image = null
  try {
    image = inspectEspImage(bytes)
  } catch (error) {
    addCheck(checks, 'image-header', 'ESP 镜像头', false, error.message)
  }
  if (image) {
    addCheck(checks, 'image-header', 'ESP 镜像头', image.magicOk, image.magicOk ? 'magic 0xE9 正确' : 'magic 不是 0xE9，可能是 merged 镜像或其他文件')
    addCheck(checks, 'image-chip', '芯片匹配', image.chipId === expectedChipId, image.chipId === expectedChipId ? `${manifest.chip} (0x${expectedChipId.toString(16).padStart(4, '0')})` : `镜像 0x${image.chipId?.toString(16).padStart(4, '0')} 与目标 ${manifest.chip} 不符`)
    addCheck(checks, 'image-hash', '追加哈希标记', image.hashAppended, image.hashAppended ? 'hash_appended = 1' : 'hash_appended 不为 1，不满足 App OTA')
    addCheck(checks, 'image-descriptor', '应用描述符', Boolean(image.descriptor), image.descriptor ? `${image.descriptor.projectName} · ${image.descriptor.idfVersion}` : '缺少 esp_app_desc_t，可能不是 app.bin')
    addCheck(checks, 'image-version', '描述符版本', image.descriptor?.version === manifest.version, `描述符 ${image.descriptor?.version || '—'} · manifest ${manifest.version}`)
  }

  return {
    ok: checks.every(check => check.status !== 'fail'),
    manifest,
    image: {
      name: imageName,
      size: bytes.byteLength,
      sha256: actualSha256,
      remainingBytes: Math.max(0, layout.maxAppImageSize - bytes.byteLength),
      ...(image || {}),
    },
    compatibility: {
      chip: manifest.chip,
      boardId: manifest.board_id,
      partitionLayout: manifest.partition_layout,
      layoutLabel: layout.label,
      slotCapacity: layout.maxAppImageSize,
    },
    checks,
  }
}

export function validateBaseUrl(rawUrl) {
  const raw = requireString(rawUrl, 'base-url').trim()
  let url
  try {
    url = new URL(raw)
  } catch {
    fail('base-url 必须是合法 URL')
  }
  if (url.username || url.password) fail('base-url 不得包含用户信息')
  if (url.pathname !== '/' || url.search || url.hash) fail('base-url 必须是纯 origin，不得包含路径、查询或 fragment')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const loopback = hostname === 'localhost' || hostname === '::1' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  if (url.protocol === 'http:') {
    if (!loopback) fail('非回环地址必须使用 HTTPS')
  } else if (url.protocol !== 'https:') {
    fail('base-url 仅支持 HTTPS，开发回环地址可使用 HTTP')
  }
  return { origin: url.origin, dev: url.protocol === 'http:' }
}

export function isActivationId(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

export function createActivationId() {
  return globalThis.crypto.randomUUID()
}

export function shellQuote(value, shell = 'powershell') {
  const text = String(value ?? '')
  if (/[\r\n]/.test(text)) fail('命令参数不得包含换行')
  if (text.length > 512) fail('命令参数过长')
  return shell === 'sh' ? `'${text.replaceAll("'", `'\"'\"'`)}'` : `'${text.replaceAll("'", "''")}'`
}

export function buildOtaCommands({
  manifest,
  imageName = 'app.bin',
  manifestName = 'manifest.json',
  baseUrl,
  tokenFile,
  activationId,
  expectedActiveVersion = '',
  shell = 'powershell',
}) {
  const checkedManifest = validateManifestObject(manifest)
  if (!isActivationId(activationId)) fail('activation_id 必须是 UUID v1–v5')
  const tokenPath = String(tokenFile || '').trim()
  const tokenName = tokenPath.split(/[\\/]/).at(-1) || ''
  if (!tokenPath || tokenPath.length > 512 || !/[\\/]/.test(tokenPath) || !/token/i.test(tokenName)) {
    fail('token-file 必须是服务凭据文件路径，不能直接填写凭据')
  }
  const target = validateBaseUrl(baseUrl)
  const quote = value => shellQuote(value, shell)
  const globalArgs = [`--base-url ${quote(target.origin)}`, `--token-file ${quote(tokenFile)}`]
  if (target.dev) globalArgs.push('--dev')
  const targetArgs = [
    `--chip ${quote(checkedManifest.chip)}`,
    `--board-id ${quote(checkedManifest.board_id)}`,
    `--partition-layout ${quote(checkedManifest.partition_layout)}`,
  ]
  const expectedArgs = expectedActiveVersion ? [`--expected-active-version ${quote(expectedActiveVersion)}`] : []

  return [
    {
      id: 'pack',
      title: '1 · 生成并校验 manifest',
      description: '完全本地执行；检查 ESP 头、版本、SHA-256 与槽位容量。',
      code: `revc-ota pack --image ${quote(imageName)} --release-id ${quote(checkedManifest.release_id)} --version ${quote(checkedManifest.version)} ${targetArgs.join(' ')} --config-schema-min ${quote(String(checkedManifest.config_schema_min))} --config-schema-max ${quote(String(checkedManifest.config_schema_max))} --min-bootstrap-version ${quote(checkedManifest.min_bootstrap_version)} --out ${quote(manifestName)}`,
    },
    {
      id: 'publish',
      title: '2 · 上传版本',
      description: '成功仅表示服务器已存储版本，设备尚未升级。',
      code: `revc-ota publish --manifest ${quote(manifestName)} --image ${quote(imageName)} ${globalArgs.join(' ')}`,
    },
    {
      id: 'activate',
      title: '3 · 激活版本',
      description: '移动 active 指针；超时或断线时复用同一 activation_id 查询。',
      code: `revc-ota activate --release-id ${quote(checkedManifest.release_id)} --activation-id ${quote(activationId)} ${expectedArgs.join(' ')} ${targetArgs.join(' ')} ${globalArgs.join(' ')}`.replace('  ', ' '),
    },
    {
      id: 'status-activation',
      title: '4 · 查询激活结果',
      description: '处理超时、断线与 409 时使用；不要自动更换 activation_id。',
      code: `revc-ota status activation --activation-id ${quote(activationId)} ${globalArgs.join(' ')}`,
    },
    {
      id: 'status-active',
      title: '5 · 确认 active 指针',
      description: '确认目标版本已激活；仍需等待设备报告 applied。',
      code: `revc-ota status active ${targetArgs.join(' ')} ${globalArgs.join(' ')}`,
    },
  ]
}

export function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value)) return '—'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${(value / 1024 / 1024).toFixed(2)} MiB`
}
