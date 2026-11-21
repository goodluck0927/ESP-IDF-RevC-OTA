/**
 * 控制台构建版本号。
 *
 * Vite 在构建时把 __REVC_VERSION__ 替换成真实版本串（例如 0.1.0+<commit>）。
 * 未经过构建的环境（单元测试、本地静态托管）回退为 dev。
 * 注意：必须直接引用裸标识符 __REVC_VERSION__，window.__REVC_VERSION__ 不会被 define 替换。
 */
const injected = typeof __REVC_VERSION__ !== 'undefined' ? __REVC_VERSION__ : 'dev'
// 发布号由构建时的 REVC_RELEASE_ID 注入，与后端 REVC_CONSOLE_VERSION 一致。
const release = typeof __REVC_RELEASE__ !== 'undefined' ? __REVC_RELEASE__ : ''

export const consoleVersion = injected
export const consoleRelease = release

export function isReleaseBuild() {
  return Boolean(injected) && injected !== 'dev'
}

export function versionLabel() {
  return isReleaseBuild() ? `v${injected}` : '开发版本'
}

/** 网页与后端是否属于同一次发布；缺少发布号时返回 null 表示「无法判断」。 */
export function releaseMatches(serverRelease) {
  if (!release || !serverRelease) return null
  return release === serverRelease
}
