import http from 'node:http'
import crypto from 'node:crypto'
import express from 'express'
import cors from 'cors'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import webpush from 'web-push'
import { MongoClient, ObjectId } from 'mongodb'
import { createClient } from 'redis'
import { WebSocketServer } from 'ws'

const env = process.env
const SECRET = env.JWT_SECRET || crypto.randomBytes(32).toString('hex')
const OVERS = Number(env.OVERS || 5)
const SIM = env.SIMULATOR !== '0'
if (env.VAPID_PRIVATE) webpush.setVapidDetails('mailto:admin@example.com', env.VAPID_PUBLIC, env.VAPID_PRIVATE)

const mongo = await new MongoClient(env.MONGO_URL || 'mongodb://localhost:27017').connect()
const db = mongo.db(env.DB_NAME || 'krikbuzz')
const [users, balls, preds, chats, subs, meta, summaries] =
  ['users', 'balls', 'preds', 'chats', 'subs', 'meta', 'summaries'].map((n) => db.collection(n))
await users.createIndex({ email: 1 }, { unique: true })
await balls.createIndex({ seq: 1 }, { unique: true })
await preds.createIndex({ user: 1, game: 1, innings: 1, over: 1 }, { unique: true })
const clean = { projection: { _id: 0 } }
const ballsAfter = (seq) => balls.find({ seq: { $gt: seq } }, clean).sort({ seq: 1 }).toArray()

// realtime
const clients = new Set()
const fanOut = (raw) => clients.forEach((c) => c(JSON.parse(raw)))
let redis
if (env.REDIS_URL) {
  redis = createClient({ url: env.REDIS_URL })
  redis.on('error', (e) => console.error(e.message))
  const sub = redis.duplicate()
  sub.on('error', (e) => console.error(e.message))
  // after a Redis drop, force fans to reconnect so they replay
  sub.on('reconnecting', () => wss.clients.forEach((s) => s.close(1013)))
  await redis.connect()
  await sub.connect()
  await sub.subscribe('krik', fanOut)
}
const publish = (msg) => (redis ? redis.publish('krik', JSON.stringify(msg)).catch(console.error) : fanOut(JSON.stringify(msg)))

// AI service, with fallbacks so the match never waits on it
async function ai(path, text) {
  try {
    const res = await fetch(`${env.AI_URL || 'http://localhost:8001'}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-ai-key': env.AI_KEY || '' },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(5000),
    })
    return res.ok ? (await res.json()).out : null
  } catch {
    return null
  }
}

// simulator
let s
const start = (game, innings, target = null) => {
  s = { game, innings, target, runs: 0, wickets: 0, legal: 0, overRuns: 0, striker: 0, other: 1 }
}
const saveOpen = (game, innings, over) => meta.updateOne({ _id: 'live' }, { $set: { game, innings, over } }, { upsert: true })

function tally(list) {
  const runs = {}, wk = {}
  for (const b of list) {
    runs[b.batter] = (runs[b.batter] || 0) + (b.extra ? 0 : b.runs)
    wk[b.bowler] = (wk[b.bowler] || 0) + (b.wicket ? 1 : 0)
  }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1])[0]
  return { runs, bat: top(runs), bowl: top(wk) }
}

async function summarise(game, innings) {
  const list = await balls.find({ game, innings }).sort({ seq: 1 }).toArray()
  const { bat, bowl } = tally(list)
  const end = list.at(-1)
  const facts = `${end.team} made ${end.score}/${end.wickets}. ${bat[0]} scored ${bat[1]}. ${bowl[0]} took ${bowl[1]} wickets. Sixes: ${list.filter((b) => b.runs === 6).length}.`
  const text = (await ai('summary', facts)) || facts
  await summaries.insertOne({ text })
  publish({ type: 'summary', text })
}

async function commentate(b) {
  const what = b.wicket ? 'OUT' : b.extra || `${b.runs} run(s)`
  const facts = `${b.bowler} to ${b.batter}, ${what}.`
  const text = (await ai('commentary', facts)) || facts
  await balls.updateOne({ seq: b.seq }, { $set: { commentary: text } })
  publish({ type: 'commentary', seq: b.seq, text })
}

async function push(body) {
  for (const sub of await subs.find().toArray()) {
    webpush.sendNotification(sub.data, body, { timeout: 5000 }).catch((e) => {
      if ([404, 410].includes(e.statusCode)) subs.deleteOne({ _id: sub._id }).catch(console.error)
    })
  }
}

async function bowlOne() {
  const { game, innings } = s
  const over = Math.floor(s.legal / 6) + 1
  const [team, opp] = innings === 1 ? ['Lucknow', 'Mumbai'] : ['Mumbai', 'Lucknow']
  const roll = ['0', '0', '0', '1', '1', '1', '1', '2', '4', '6', 'W', 'wide'][crypto.randomInt(12)]
  const extra = roll === 'wide' ? 'wide' : null
  const wicket = roll === 'W'
  const runs = extra ? 1 : wicket ? 0 : Number(roll)
  const batter = `${team} ${s.striker + 1}`
  s.runs += runs
  s.overRuns += runs
  s.wickets += wicket ? 1 : 0
  s.legal += extra ? 0 : 1
  const last = await balls.findOne({}, { sort: { seq: -1 } })
  const ball = {
    type: 'ball', seq: (last?.seq || 0) + 1, game, innings, over,
    ball: extra ? (s.legal % 6) + 1 : ((s.legal - 1) % 6) + 1,
    team, batter, bowler: `${opp} ${11 - ((over - 1) % 5)}`, runs, extra, wicket,
    score: s.runs, wickets: s.wickets, overs: `${Math.floor(s.legal / 6)}.${s.legal % 6}`,
    run_rate: s.legal ? Number(((s.runs * 6) / s.legal).toFixed(2)) : 0,
    target: s.target, commentary: null,
  }
  await balls.insertOne({ ...ball })
  const overDone = !extra && s.legal % 6 === 0
  const done = s.wickets === 10 || s.legal === OVERS * 6 || (s.target && s.runs >= s.target)
  const next = done
    ? innings === 1 ? [game, 2, 1] : [game + 1, 1, 1]
    : [game, innings, over + 1]
  await saveOpen(...next) // lock this over before fans see the ball
  publish(ball)
  commentate(ball).catch(console.error)
  if (wicket && env.VAPID_PRIVATE) push(`Wicket! ${team} ${s.runs}/${s.wickets}`).catch(console.error)

  if (wicket) s.striker = Math.max(s.striker, s.other) + 1
  else if (!extra && runs % 2) [s.striker, s.other] = [s.other, s.striker]
  if (overDone || done) {
    const hit = s.overRuns <= 5 ? 0 : s.overRuns <= 10 ? 1 : 2
    for (const [i, bucket] of ['0-5', '6-10', '11+'].entries()) {
      const gap = Math.abs(i - hit)
      await preds.updateMany({ game, innings, over, bucket }, { $set: { points: gap === 0 ? 10 : gap === 1 ? 3 : 0 } })
    }
    s.overRuns = 0
    ;[s.striker, s.other] = [s.other, s.striker]
  }
  if (done) {
    summarise(game, innings).catch(console.error)
    innings === 1 ? start(game, 2, s.runs + 1) : start(game + 1, 1)
  }
}
let queue = Promise.resolve() // one ball at a time
const bowl = () => (queue = queue.then(bowlOne).catch(console.error))

// API
const app = express()
app.use(cors(), express.json({ limit: '10kb' }))
const fail = (res, code, detail) => res.status(code).json({ detail })
const text = (v, max) => typeof v === 'string' && v.trim() && v.length <= max
const session = (u) => ({
  token: jwt.sign({ sub: String(u._id) }, SECRET, { expiresIn: '1d' }),
  user: { id: u._id, email: u.email, name: u.name, role: u.role },
})
async function auth(req, res, next) {
  try {
    const { sub } = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET)
    req.user = await users.findOne({ _id: new ObjectId(sub) })
  } catch {}
  return req.user ? next() : fail(res, 401, 'Please log in')
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }))
app.post('/api/auth/signup', async (req, res) => {
  const { email, password, name } = req.body || {}
  if (!text(email, 100) || !email.includes('@') || !text(password, 64) || password.length < 6 || !text(name, 30))
    return fail(res, 400, 'Check email, name and password (6+ characters)')
  const u = { email: email.toLowerCase(), name, role: 'fan', pw: await bcrypt.hash(password, 10) }
  try {
    await users.insertOne(u)
  } catch (e) {
    if (e.code === 11000) return fail(res, 409, 'Email already registered')
    throw e
  }
  res.json(session(u))
})
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {}
  const u = text(email, 100) && (await users.findOne({ email: email.toLowerCase() }))
  if (!u || !text(password, 64) || !(await bcrypt.compare(password, u.pw))) return fail(res, 401, 'Wrong email or password')
  res.json(session(u))
})
app.get('/api/matches', async (req, res) => {
  const last = await balls.findOne({}, { sort: { seq: -1 } })
  res.json([{ id: 'demo', name: 'Lucknow vs Mumbai', status: 'live', last_seq: last?.seq || 0 }])
})

const match = express.Router({ mergeParams: true })
app.use('/api/matches/:id', (req, res, next) => (req.params.id === 'demo' ? next() : fail(res, 404, 'Match not found')), match)
match.get('/balls', async (req, res) => res.json({ balls: await ballsAfter(Number(req.query.since) || 0) }))
match.post('/predictions', auth, async (req, res) => {
  const { innings, over, bucket } = req.body || {}
  if (!['0-5', '6-10', '11+'].includes(bucket)) return fail(res, 400, 'Unknown bucket')
  const open = await meta.findOne({ _id: 'live' })
  if (!open || open.innings !== innings || open.over !== over) return fail(res, 409, 'That over is locked or not open yet')
  try {
    await preds.insertOne({ user: req.user._id, game: open.game, innings, over, bucket, points: 0 })
  } catch (e) {
    if (e.code === 11000) return fail(res, 409, 'You already predicted this over')
    throw e
  }
  res.json({ ok: true })
})
match.get('/leaderboard', async (req, res) => {
  const rows = await preds.aggregate([
    { $group: { _id: '$user', points: { $sum: '$points' } } },
    { $sort: { points: -1 } },
    { $limit: 20 },
  ]).toArray()
  const names = await users.find({ _id: { $in: rows.map((r) => r._id) } }).toArray()
  res.json({ leaderboard: rows.map((r) => ({ name: names.find((u) => u._id.equals(r._id))?.name, points: r.points })) })
})
match.get('/chat', async (req, res) => {
  const list = await chats.find({}, clean).sort({ _id: -1 }).limit(50).toArray()
  res.json({ messages: list.reverse() })
})
const hits = new Map()
match.post('/chat', auth, async (req, res) => {
  const msg = req.body?.text
  if (!text(msg, 200)) return fail(res, 400, 'Message must be 1 to 200 characters')
  const now = Date.now()
  const key = `rate:${req.user._id}`
  let count
  if (redis) {
    const out = await redis.multi().zRemRangeByScore(key, 0, now - 10000)
      .zAdd(key, { score: now, value: crypto.randomUUID() }).zCard(key).expire(key, 10).exec()
    count = out[2]
  } else {
    const list = [...(hits.get(key) || []).filter((t) => now - t < 10000), now]
    hits.set(key, list)
    count = list.length
  }
  if (count > 5) return fail(res, 429, 'Slow down: 5 messages per 10 seconds')
  const verdict = await ai('moderate', msg)
  if (verdict ?? /\b(idiot|stupid|moron|bastard|fuck\w*)\b/i.test(msg)) return fail(res, 422, 'Message blocked by moderation')
  await chats.insertOne({ name: req.user.name, text: msg })
  publish({ type: 'chat', name: req.user.name, text: msg })
  res.json({ ok: true })
})
match.post('/ask', auth, async (req, res) => {
  const q = req.body?.question
  if (!text(q, 200)) return fail(res, 400, 'Ask a short question')
  const kind = await ai('intent', q)
  const last = await balls.findOne({}, { sort: { seq: -1 } })
  const list = last ? await balls.find({ game: last.game, innings: last.innings }).toArray() : []
  let answer = "I can't answer that from this innings' data."
  if (list.length) {
    const { runs, bat, bowl } = tally(list)
    const player = Object.keys(runs).sort((a, b) => b.length - a.length).find((n) => q.toLowerCase().includes(n.toLowerCase()))
    const count = (v) => list.filter((b) => !b.extra && b.runs === v).length
    const answers = {
      top_scorer: () => `${bat[0]}: ${bat[1]} runs.`,
      top_wickets: () => (bowl[1] ? `${bowl[0]}: ${bowl[1]} wicket(s).` : 'No wickets yet.'),
      score: () => `${last.team} are ${last.score}/${last.wickets} after ${last.overs} overs.`,
      run_rate: () => `The run rate is ${last.run_rate}.`,
      sixes: () => `${count(6)} sixes this innings.`,
      fours: () => `${count(4)} fours this innings.`,
      player_runs: () => player && `${player} has ${runs[player]} runs.`,
    }
    answer = answers[kind]?.() || answer
  }
  res.json({ answer })
})
match.post('/simulate', auth, async (req, res) => {
  if (req.user.role !== 'admin') return fail(res, 403, 'Admins only')
  if (!SIM) return fail(res, 409, 'Call the simulator instance')
  await bowl()
  res.json({ ok: true })
})
app.get('/api/push/key', (req, res) => res.json({ key: env.VAPID_PUBLIC || '' }))
app.post('/api/push/subscribe', auth, async (req, res) => {
  const data = req.body
  if (!data?.endpoint?.startsWith?.('https://')) return fail(res, 400, 'Bad subscription')
  await subs.updateOne({ _id: data.endpoint }, { $set: { data } }, { upsert: true })
  res.json({ ok: true })
})
app.get('/api/summary', async (req, res) => {
  const row = await summaries.findOne({}, { sort: { _id: -1 } })
  res.json({ text: row?.text || '' })
})

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/ws' })
wss.on('connection', async (sock, req) => {
  const params = new URL(req.url, 'http://x').searchParams
  if ((params.get('matchId') || 'demo') !== 'demo') return sock.close(1008)
  let last = Number(params.get('since')) || 0
  let waiting = [] // live messages held while replaying
  const send = (m) => {
    if (m.type === 'ball') {
      if (m.seq <= last) return
      last = m.seq
    }
    if (sock.readyState === 1) sock.send(JSON.stringify(m))
  }
  const client = (m) => (waiting ? waiting.push(m) : send(m))
  clients.add(client)
  sock.on('close', () => clients.delete(client))
  try {
    ;(await ballsAfter(last)).forEach(send)
    waiting.forEach(send)
    waiting = null
  } catch {
    sock.close(1011)
  }
})

if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD) {
  await users.updateOne({ email: env.ADMIN_EMAIL.toLowerCase() },
    { $setOnInsert: { name: 'Admin', role: 'admin', pw: await bcrypt.hash(env.ADMIN_PASSWORD, 10) } }, { upsert: true })
}
if (SIM) {
  const last = await balls.findOne({}, { sort: { seq: -1 } })
  start((last?.game || 0) + 1, 1)
  await saveOpen(s.game, 1, 1)
  setInterval(bowl, Number(env.TICK || 2.5) * 1000)
}
server.listen(env.PORT || 8000)
