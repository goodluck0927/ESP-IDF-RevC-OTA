// Distance and inward sampling direction for a rounded-rectangle bevel.
function bevelOffset(x, y, width, height, radius, band) {
  const dx = x - width / 2
  const dy = y - height / 2
  const u = Math.abs(dx) - width / 2 + radius
  const v = Math.abs(dy) - height / 2 + radius
  const cornerX = Math.max(0, u)
  const cornerY = Math.max(0, v)
  const length = Math.hypot(cornerX, cornerY)
  const depth = radius - length - Math.min(Math.max(u, v), 0)
  if (depth <= 0 || depth >= band) return [0, 0]

  // A rounded profile steepens toward the rim. Snell's law gives the
  // refracted angle inside the glass (air to glass, index approximately 1.5).
  const ramp = 1 - depth / band
  const incidence = Math.asin(ramp * .94)
  const refracted = Math.asin(Math.sin(incidence) / 1.5)
  const shift = Math.tan(incidence - refracted) * Math.min(15, band) * Math.min(1, depth / 2)
  return [
    -Math.sign(dx) * shift * (length ? cornerX / length : Number(u > v)),
    -Math.sign(dy) * shift * (length ? cornerY / length : Number(v >= u)),
  ]
}

const ns = 'http://www.w3.org/2000/svg'
const scale = 24
let nextId = 0
let observer
let canvas

function render({ target }) {
  const image = target.querySelector('.glass-defs feImage')
  if (!image) return
  const width = target.clientWidth
  const height = target.clientHeight
  if (!width || !height) return
  const radius = Math.min(width / 2, height / 2, parseFloat(getComputedStyle(target).borderTopLeftRadius))
  const band = Math.min(18, radius * .62)
  // Rasterize the vector field at most once per resize, at half resolution.
  canvas ??= document.createElement('canvas')
  canvas.width = Math.ceil(width / 2)
  canvas.height = Math.ceil(height / 2)
  const context = canvas.getContext('2d')
  const pixels = context.createImageData(canvas.width, canvas.height)
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const [dx, dy] = bevelOffset((x + .5) * width / canvas.width, (y + .5) * height / canvas.height, width, height, radius, band)
      const i = (y * canvas.width + x) * 4
      pixels.data[i] = (dx / scale + .5) * 255
      pixels.data[i + 1] = (dy / scale + .5) * 255
      pixels.data[i + 2] = 128
      pixels.data[i + 3] = 255
    }
  }
  context.putImageData(pixels, 0, 0)
  image.setAttribute('width', width)
  image.setAttribute('height', height)
  image.setAttribute('href', canvas.toDataURL())
}

export const liquidGlass = {
  mounted(target) {
    // Safari/Firefox can support blur or parse url() without compositing an SVG backdrop.
    if (!/\bChrome\//.test(navigator.userAgent) || !CSS.supports('backdrop-filter', 'url(#glass)')) return
    const svg = document.createElementNS(ns, 'svg')
    const id = `revc-glass-${++nextId}`
    svg.setAttribute('aria-hidden', 'true')
    svg.classList.add('glass-defs')
    svg.innerHTML = `<filter id="${id}" x="0" y="0" width="1" height="1" color-interpolation-filters="sRGB">
      <feImage preserveAspectRatio="none" result="bevel"/>
      <feDisplacementMap in="SourceGraphic" in2="bevel" scale="${scale}" xChannelSelector="R" yChannelSelector="G"/>
    </filter>`
    target.prepend(svg)
    target.style.setProperty('--glass-filter', `url(#${id})`)
    observer ??= new ResizeObserver(entries => entries.forEach(render))
    observer.observe(target)
  },
  beforeUnmount(target) {
    observer?.unobserve(target)
  },
}
