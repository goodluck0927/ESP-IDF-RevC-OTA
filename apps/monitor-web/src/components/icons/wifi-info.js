// 网络横幅（首屏常驻）只需要 wifi 与 info 两个图标。
// 把这两个图标连同它们共用的 svg 公共属性单独拆成一个小模块，
// 首屏分块就不必再带上整套 39 个图标的路径字典——
// 整套字典只跟着异步加载的工作区视图走。
//
// 约定：这里的 path 字符串必须与 src/components/UiIcon.vue 中的字典逐字一致，
// 不要重排、改写或「顺手美化」；src/icon-paths.test.js 会逐字符校验。

/** wifi 图标的路径段，与 UiIcon.vue 的 wifi 条目逐字一致。 */
export const wifi = ['M2 8a16 16 0 0 1 20 0 M5 12a11 11 0 0 1 14 0 M8 16a6 6 0 0 1 8 0 M12 20h.01']

/** info 图标的路径段，与 UiIcon.vue 的 info 条目逐字一致。 */
export const info = ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20 M12 11v6 M12 7h.01']

/**
 * 全部图标共用的 svg 公共属性。
 * UiIcon.vue 与 NetworkBanner.vue 都用这一份来源渲染 svg，
 * 保证两处画出的图标在坐标系、描边与端点样式上完全一致。
 */
export const iconSvgAttrs = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': '1.7',
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
}
