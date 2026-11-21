const MAX_FRAME_BYTES = 4 * 1024 * 1024

// FFmpeg's mpjpeg muxer sends Content-Length on each part. A transport
// chunk can contain part of a frame or several frames.
export async function* readMjpeg(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = new Uint8Array()
  let frameLength = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return
      const combined = new Uint8Array(pending.length + value.length)
      combined.set(pending)
      combined.set(value, pending.length)
      pending = combined
      while (pending.length) {
        if (!frameLength) {
          const header = decoder.decode(pending.subarray(0, 1024))
          const boundary = header.indexOf('\r\n\r\n')
          if (boundary < 0) {
            if (pending.length >= 1024) throw new Error('Invalid MJPEG header')
            break
          }
          frameLength = Number(/^Content-Length:\s*(\d+)\r?$/im.exec(header.slice(0, boundary))?.[1])
          if (!frameLength || frameLength > MAX_FRAME_BYTES) throw new Error('Invalid MJPEG length')
          pending = pending.subarray(boundary + 4)
        }
        if (pending.length < frameLength) break
        const frame = pending.slice(0, frameLength)
        pending = pending.subarray(frameLength)
        frameLength = 0
        if (frame[0] === 255 && frame[1] === 216 && frame.at(-2) === 255 && frame.at(-1) === 217) {
          yield new Blob([frame], { type: 'image/jpeg' })
        }
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* The request may already be aborted. */ }
    reader.releaseLock()
  }
}
