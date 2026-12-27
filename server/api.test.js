// needs a running server: npm start, then npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'

const API = process.env.API || 'http://localhost:8000'
const post = (path, body, token) => fetch(API + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
})

test('contract', async () => {
  assert.deepEqual(await (await fetch(API + '/api/health')).json(), { status: 'ok' })
  const user = { email: `t${Date.now()}@a.co`, password: 'secret1', name: 'T' }
  const { token } = await (await post('/api/auth/signup', user)).json()
  assert.equal((await post('/api/matches/demo/simulate', {}, token)).status, 403)
  const codes = []
  for (let i = 0; i < 6; i++) codes.push((await post('/api/matches/demo/chat', { text: 'hi' }, token)).status)
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429])
  const { balls } = await (await fetch(API + '/api/matches/demo/balls?since=0')).json()
  balls.forEach((b, i) => assert.equal(b.seq, i + 1))
})
