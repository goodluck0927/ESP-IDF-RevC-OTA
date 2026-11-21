import assert from 'node:assert/strict'
import test from 'node:test'
import { readMjpeg } from './vision-mjpeg.js'

function body(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
}

test('MJPEG split headers and frames yield the original complete frames', async () => {
  const first = Buffer.from([255, 216, 255, 217, 3, 255, 217])
  const second = Buffer.from([255, 216, 4, 255, 217])
  const part = frame => Buffer.concat([
    Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + frame.length + '\r\n\r\n'),
    frame, Buffer.from('\r\n'),
  ])
  const bytes = Buffer.concat([part(first), part(second), part(first).subarray(0, -4)])
  const frames = []
  for await (const frame of readMjpeg(body([bytes.subarray(0, 15), bytes.subarray(15, 66), bytes.subarray(66)]))) {
    frames.push(Buffer.from(await frame.arrayBuffer()))
  }
  assert.deepEqual(frames, [first, second])
})
