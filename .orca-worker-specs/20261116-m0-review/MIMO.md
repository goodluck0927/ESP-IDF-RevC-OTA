ted method 2', async (t) => {
    t.plan(3)
    const response = await fetch(getServerUrl(fastify) + '/test2', {
      method: 'PUT',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json' }
    })

    t.assert.ok(!response.ok)
    t.assert.strictEqual(response.status, 404)
    t.assert.strictEqual(await response.text(), 'this was not found 3')
  })

  await t.test('framework-unsupported method 2', async (t) => {
    t.plan(3)
    const response = await fetch(getServerUrl(fastify) + '/test2', {
      method: 'PROPFIND',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json' }
    })

    t.assert.ok(!response.ok)
    t.assert.strictEqual(response.status, 404)
    t.assert.strictEqual(await response.text(), 'this was not found 3')
  })

  await t.test('unsupported route 2', async (t) => {
    t.plan(3)
    const response = await fetch(getServerUrl(fastify) + '/test2/notSupported')

    t.assert.ok(!response.ok)
    t.assert.strictEqual(response.status, 404)
    t.assert.strictEqual(await response.text(), 'this was not found 3')
  })

  await t.test('unsupported method 3', async (t) => {
    t.plan(3)
    const response = await fetch(getServerUrl(fastify) + '/test3/', {
      method: 'PUT',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json' }
    })

    t.assert.ok(!response.ok)
    t.assert.strictEqual(response.status, 404)
    t.assert.strictEqual(await response.text(), 'this was not found 4')
  })

  await t.test('framework-unsupported method 3', async (t) => {
    t.plan(3)
    const response = await fetch(getServerUrl(fastify) + '/test3/', {
      method: 'PROPFIND',
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json' }
    })

    t.assert.ok(!response.ok)
    t.assert.strictEqual(response.status, 404)