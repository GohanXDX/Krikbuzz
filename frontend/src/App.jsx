import { useEffect, useState } from 'react'

const API = import.meta.env.VITE_API || 'http://localhost:8000'
const M = '/api/matches/demo'
const box = 'rounded border border-gray-300 px-3 py-2'
const btn = 'rounded bg-green-800 px-3 py-2 text-white disabled:opacity-50'

async function call(path, body, token) {
  const res = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}` },
    body: body && JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Check what you typed')
  return data
}

function useLive() {
  const [balls, setBalls] = useState(() => JSON.parse(localStorage.getItem('balls') || '[]'))
  const [summary, setSummary] = useState('')
  const [chat, setChat] = useState([])
  const [status, setStatus] = useState('Connecting')
  useEffect(() => {
    let ws, timer, last, stopped = false
    async function connect() {
      try {
        if (last === undefined) {
          const [match] = await call('/api/matches')
          last = Math.max(0, match.last_seq - 60)
          setChat((await call(M + '/chat')).messages)
          setSummary((await call('/api/summary')).text)
          setBalls([])
        }
      } catch {
        setStatus('Server unreachable, retrying')
        timer = setTimeout(connect, 2000)
        return
      }
      if (stopped) return
      ws = new WebSocket(`${API.replace('http', 'ws')}/ws?matchId=demo&since=${last}`)
      ws.onopen = () => setStatus('Live')
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.type === 'ball') {
          last = m.seq
          setBalls((b) => [m, ...b.filter((x) => x.seq !== m.seq)].slice(0, 60))
        } else if (m.type === 'commentary') {
          setBalls((b) => b.map((x) => (x.seq === m.seq ? { ...x, commentary: m.text } : x)))
        } else if (m.type === 'summary') setSummary(m.text)
        else if (m.type === 'chat') setChat((c) => [...c, m].slice(-50))
      }
      ws.onclose = () => {
        if (stopped) return
        setStatus('Reconnecting')
        timer = setTimeout(connect, 1000)
      }
    }
    connect()
    return () => { stopped = true; clearTimeout(timer); ws?.close() }
  }, [])
  useEffect(() => localStorage.setItem('balls', JSON.stringify(balls)), [balls])
  return { balls, chat, status, summary }
}

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition

function Form({ label, placeholder, onSend, voice }) {
  const [text, setText] = useState('')
  return (
    <form className="flex gap-2" onSubmit={async (e) => { e.preventDefault(); if (await onSend(text)) setText('') }}>
      <input aria-label={placeholder} placeholder={placeholder} required maxLength={200} value={text}
        onChange={(e) => setText(e.target.value)} className={`${box} min-w-0 flex-1`} />
      {voice && Speech && (
        <button type="button" className={box} onClick={() => {
          const rec = new Speech()
          rec.lang = 'en-IN'
          rec.onresult = (e) => setText(e.results[0][0].transcript)
          rec.start()
        }}>Speak</button>
      )}
      <button className={btn}>{label}</button>
    </form>
  )
}

export default function App() {
  const { balls, chat, status, summary } = useLive()
  const [auth, setAuth] = useState(null)
  const [signup, setSignup] = useState(false)
  const [note, setNote] = useState('')
  const [answer, setAnswer] = useState('')
  const [board, setBoard] = useState([])
  const now = balls[0]

  useEffect(() => {
    call(M + '/leaderboard').then((d) => setBoard(d.leaderboard)).catch(() => {})
  }, [now?.over])

  async function send(path, body, done) {
    try {
      const data = await call(path, body, auth?.token)
      setNote('')
      done?.(data)
      return true
    } catch (e) {
      setNote(e.message)
      return false
    }
  }

  async function alerts() {
    try {
      const { key } = await call('/api/push/key')
      if (!key) return setNote('Alerts are not set up on the server')
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      await send('/api/push/subscribe', sub.toJSON(), () => setNote('Wicket alerts on'))
    } catch {
      setNote('Could not turn on alerts in this browser')
    }
  }

  // the over after the one in progress
  let next = { innings: 1, over: 1 }
  if (now) {
    const over = now.over + 1
    next = over <= 5 ? { innings: now.innings, over } : { innings: now.innings === 1 ? 2 : 1, over: 1 }
  }

  return (
    <main className="mx-auto max-w-3xl space-y-6 p-4 text-gray-900">
      <header className="rounded bg-green-900 p-4 text-white" aria-live="polite">
        <p className="text-sm">Lucknow vs Mumbai. {status}</p>
        {now ? (
          <>
            <h1 className="text-4xl font-bold">{now.team} {now.score}/{now.wickets}</h1>
            <p>{now.overs} overs, run rate {now.run_rate}{now.target ? `, target ${now.target}` : ''}</p>
          </>
        ) : <p>Waiting for the first ball.</p>}
      </header>
      {note && <p role="alert" className="text-red-700">{note}</p>}

      {!auth && (
        <form className="grid gap-2" onSubmit={(e) => {
          e.preventDefault()
          send(`/api/auth/${signup ? 'signup' : 'login'}`, Object.fromEntries(new FormData(e.target)), setAuth)
        }}>
          {signup && <input name="name" aria-label="Name" placeholder="Name" required className={box} />}
          <input name="email" type="email" aria-label="Email" placeholder="Email" required className={box} />
          <input name="password" type="password" minLength={6} aria-label="Password" placeholder="Password" required className={box} />
          <button className={btn}>{signup ? 'Sign up' : 'Log in'}</button>
          <button type="button" className="underline" onClick={() => setSignup(!signup)}>
            {signup ? 'I have an account' : 'Create an account'}
          </button>
        </form>
      )}

      {auth && (
        <section className="space-y-2">
          <button className={btn} onClick={alerts}>Get wicket alerts</button>
          <h2 className="font-semibold">Predict runs in over {next.over}, innings {next.innings}</h2>
          <div className="flex gap-2">
            {['0-5', '6-10', '11+'].map((bucket) => (
              <button key={bucket} className={btn}
                onClick={() => send(M + '/predictions', { ...next, bucket }, () => setNote('Prediction saved'))}>
                {bucket}
              </button>
            ))}
          </div>
          <h2 className="pt-2 font-semibold">Ask the match</h2>
          <Form voice label="Ask" placeholder="Who is the top scorer?"
            onSend={(question) => send(M + '/ask', { question }, (d) => setAnswer(d.answer))} />
          <p aria-live="polite">{answer}</p>
        </section>
      )}

      {summary && <section><h2 className="font-semibold">Last innings</h2><p>{summary}</p></section>}

      <section>
        <h2 className="font-semibold">Ball by ball</h2>
        <ul className="max-h-80 divide-y overflow-y-auto">
          {balls.map((b) => (
            <li key={b.seq} className="flex gap-3 py-2">
              <b className="w-10">{b.over - 1}.{b.ball}</b>
              <b className="w-8">{b.wicket ? 'W' : b.extra ? (b.extra === 'wide' ? 'Wd' : 'Nb') : b.runs}</b>
              <span>{b.commentary || `${b.bowler} to ${b.batter}`}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">Fan chat</h2>
        <ul className="max-h-56 overflow-y-auto">
          {chat.length === 0 && <li className="text-gray-500">No messages yet.</li>}
          {chat.map((c, i) => <li key={i}><b>{c.name}:</b> {c.text}</li>)}
        </ul>
        {auth && <Form label="Send" placeholder="Say something" onSend={(text) => send(M + '/chat', { text })} />}
      </section>

      <section>
        <h2 className="font-semibold">Leaderboard</h2>
        {board.length === 0 && <p className="text-gray-500">No predictions yet.</p>}
        <ol className="list-decimal pl-5">{board.map((r, i) => <li key={i}>{r.name}: {r.points}</li>)}</ol>
      </section>
    </main>
  )
}
