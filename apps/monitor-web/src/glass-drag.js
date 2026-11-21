// Start on the selected destination so other buttons retain native swipe-to-scroll.
export const glassDrag = {
  mounted(nav, { value: select }) {
    let gesture
    let suppressClick = false
    nav.onpointerdown = event => {
      suppressClick = false
      const button = event.target.closest('button[aria-current="page"]')
      if (!button || !event.isPrimary || event.button !== 0) return
      gesture = { id: event.pointerId, x: event.clientX, button }
    }
    nav.onpointermove = event => {
      if (gesture?.id !== event.pointerId) return
      const delta = event.clientX - gesture.x
      if (!gesture.preview && Math.abs(delta) < 8) return
      if (!gesture.preview) nav.setPointerCapture(event.pointerId)
      gesture.preview?.classList.remove('glass-preview')
      const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest('button[data-workspace]')
      gesture.preview = nav.contains(hit) ? hit : gesture.button
      gesture.preview.classList.add('glass-preview')
      nav.style.setProperty('--glass-shift', `${delta}px`)
    }
    function finish(event) {
      if (gesture?.id !== event.pointerId) return
      const { preview } = gesture
      gesture = undefined
      if (!preview) return
      preview.classList.remove('glass-preview')
      nav.style.removeProperty('--glass-shift')
      suppressClick = true
      if (event.type === 'pointerup') select(preview.dataset.workspace)
    }
    nav.onpointerup = nav.onpointercancel = finish
    nav.onlostpointercapture = event => {
      if (event.target === nav) finish(event)
    }
    nav.onpointerleave = event => {
      if (!nav.hasPointerCapture(event.pointerId)) finish(event)
    }
    nav.addEventListener('click', event => {
      if (!suppressClick || event.detail === 0) return
      suppressClick = false
      event.stopPropagation()
    }, true)
  },
}
