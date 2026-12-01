import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { api } from '../api'
import { useShell } from '../components/app/AppShell'
import Marked from '../components/app/Marked'
import { occasionFor } from '../config/occasions'
import { clock, plural } from '../lib/format'
import { preloadTracking, startTracking } from '../lib/eyeContact'
import { extensionFor, getMedia, startAnswerAudio, startRecording } from '../lib/recorder'
import { getSettings } from '../lib/settings'
import { startVoice } from '../lib/voice'
import { countFillers, recentWpm, speak, speechSupported, startTranscriber } from '../lib/speech'

const MIN_ANSWER_MS = 1500
const ECHO_GUARD_MS = 400
const MAX_TAKE_S = 600 // every take is capped at 10 minutes
const CHECKED_KEY = 'podium.devicesChecked' // the mic check shows on your first take, or when asked

// What went wrong with the mic (or camera), in words that say how to fix it.
function mediaHelp(e, what = 'microphone') {
  switch (e?.name) {
    case 'NotAllowedError': case 'SecurityError':
      return `Your browser blocked the ${what}. Click the icon at the left of the address bar, set ${what === 'microphone' ? 'Microphone' : 'Camera'} to Allow, then try again.`
    case 'NotFoundError': case 'OverconstrainedError':
      return `No ${what} found. Plug one in, or check your computer's sound and camera settings.`
    case 'NotReadableError': case 'AbortError':
      return `Another app is using your ${what} (Zoom, Teams, FaceTime?). Close it and try again.`
    default:
      return `Podium couldn't open your ${what}. Allow access in your browser, then try again.`
  }
}
const wasChecked = () => { try { return localStorage.getItem(CHECKED_KEY) === '1' } catch { return false } }

// /practice/takes/:id/session. The take written as a script: YOU (what you told Oli), OLI with his
// opening question, then the exchange as it happens. The full take records the whole time and
// uploads at the end; live mode also talks to Oli over the WebSocket.
export default function Session() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { refresh, setCrumb } = useShell()
  const [take, setTake] = useState(null)
  const [rehearsal, setRehearsal] = useState(null)
  const [camera, setCamera] = useState(() => getSettings().camera)
  const [phase, setPhase] = useState('ready') // ready | asking | check | countdown | running | uploading
  const [level, setLevel] = useState(0) // mic level during the device check, 0 to 1
  const [count, setCount] = useState(3)
  const [elapsed, setElapsed] = useState(0)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [transcript, setTranscript] = useState({ finalText: '', interim: '', words: [] })
  const [eye, setEye] = useState(null)
  // live mode
  const [turns, setTurns] = useState([]) // [{ who: 'oli'|'you', text, open? , from? }]
  const [oliState, setOliState] = useState('waiting') // waiting | talking | listening | thinking | done
  const [hint, setHint] = useState(null)
  const [voiceMode, setVoiceMode] = useState(false) // Oli is an ElevenLabs agent (real voice, natural turns)

  const videoRef = useRef()
  const r = useRef({}).current // mutable session state the callbacks share

  useEffect(() => {
    let cancelled = false
    api.getTake(id).then(async (t) => {
      if (t.status !== 'recording') { navigate(`/practice/takes/${id}`, { replace: true }); return }
      const reh = await api.getRehearsal(t.rehearsal_id)
      if (cancelled) return
      setTake(t)
      setRehearsal(reh)
      setCrumb({ title: reh.title, sub: `Take ${t.number}`, rehearsalId: reh.id })
    }).catch((e) => !cancelled && setError(e.message))
    return () => { cancelled = true }
  }, [id, navigate, setCrumb])

  // Clean up everything when leaving the page.
  useEffect(() => { r.unmounted = false }, [r]) // StrictMode remounts reuse the same ref
  useEffect(() => () => {
    r.unmounted = true
    clearInterval(r.countdown)
    r.stopAll?.()
    r.stopMeter?.()
    r.stream?.getTracks().forEach((t) => t.stop())
    window.speechSynthesis?.cancel()
  }, [r])

  const live = take?.mode === 'live'
  const now = () => (performance.now() - r.recStart) / 1000

  // --- start: mic (and camera), 3 2 1, record ---------------------------------

  const begin = async (check = !wasChecked()) => {
    setError(null)
    setNotice(null)
    setPhase('asking')
    let withCamera = camera
    try {
      r.stream = await getMedia(withCamera)
    } catch (e) {
      let err = e
      if (withCamera) {
        try {
          r.stream = await getMedia(false)
          withCamera = false
          setCamera(false)
          setNotice(`${mediaHelp(e, 'camera')} For now this take is audio only.`)
        } catch (e2) { err = e2 }
      }
      if (!r.stream) {
        setPhase('ready')
        setError(mediaHelp(err))
        return
      }
    }
    if (r.unmounted) { r.stream?.getTracks().forEach((t) => t.stop()); return } // left while the prompt was open
    r.camera = withCamera
    if (videoRef.current) videoRef.current.srcObject = withCamera ? r.stream : null
    if (check) { deviceCheck(); return }
    countdown()
  }

  // First take (or "Check my mic and camera"): see yourself and watch the mic level move before
  // anything records, so a muted or wrong mic shows up now, not in the report.
  const deviceCheck = () => {
    setPhase('check')
    const ctx = new AudioContext()
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    ctx.createMediaStreamSource(r.stream).connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf)
      const rms = Math.sqrt(buf.reduce((sum, v) => sum + v * v, 0) / buf.length)
      setLevel(Math.min(1, rms * 9))
    }, 80)
    r.stopMeter = () => { r.stopMeter = null; clearInterval(timer); if (ctx.state !== 'closed') ctx.close() }
  }

  const cancelCheck = () => {
    r.stopMeter?.()
    r.stream?.getTracks().forEach((t) => t.stop())
    r.stream = null
    setPhase('ready')
  }

  const countdown = () => {
    r.stopMeter?.()
    if (r.camera) preloadTracking().catch(() => {}) // body language models load during the 3-2-1
    if (take.mode === 'live') {
      r.voicePrefetch = api.voiceSession(take.id).then((session) => ({ session }), (error) => ({ error }))
      import('@elevenlabs/react').catch(() => {})
    }
    try { localStorage.setItem(CHECKED_KEY, '1') } catch { /* fine: it just shows again next time */ }
    setPhase('countdown')
    setCount(3)
    let n = 3
    r.countdown = setInterval(() => {
      n -= 1
      setCount(n)
      if (n === 0) { clearInterval(r.countdown); run() }
    }, 800)
  }

  const run = () => {
    if (r.unmounted) return
    setPhase('running')
    // Only the audio is recorded and uploaded; the camera is watched live, right here in the browser.
    r.recorder = startRecording(new MediaStream(r.stream.getAudioTracks()))
    r.recStart = performance.now()
    const timer = setInterval(() => {
      const t = now()
      setElapsed(t)
      // Hard cap: every take ends at 10 minutes (keeps Whisper and ChatGPT costs bounded).
      if (t >= MAX_TAKE_S && !r.finishing) finish()
      else if (t >= MAX_TAKE_S - 60 && !r.warned) { r.warned = true; setNotice('One minute left. The take ends automatically at 10 minutes.') }
    }, 250)
    r.transcriber = startTranscriber((t) => {
      // New words in *this* answer are the surest sign you're still talking. (Chrome finalising
      // earlier text, or Oli's own voice from before the answer began, doesn't count.)
      const len = t.finalText.length + t.interim.length
      const answerHasWords = t.finalText.length > (r.answerTextStart ?? Infinity) || t.interim.trim()
      if (len !== r.lastTextLen) {
        r.lastTextLen = len
        if (r.stopAnswer && answerHasWords) { r.lastWords = performance.now(); r.heardWords = true }
      }
      setTranscript(t)
    })
    r.tracker = r.camera && videoRef.current ? startTracking(videoRef.current, { clock: now, onEye: setEye }) : null
    r.silenceMs = getSettings().silenceMs // 0 = only the Done answering button ends an answer
    const stopVad = watchVoice()
    r.stopAll = () => {
      r.stopAll = null // runs once: finishing and leaving the page both call it
      clearInterval(timer)
      r.transcriber?.stop()
      r.tracker?.stop()
      stopVad()
      r.ws?.close()
      r.voice?.stop()
      r.stopAnswer?.()
    }
    if (take.mode === 'live') connectOli()
  }

  // --- live conversation with Oli --------------------------------------------

  const connectOli = async () => {
    setOliState('thinking')
    let session = null
    try {
      const pre = await (r.voicePrefetch ?? api.voiceSession(take.id).then((s) => ({ session: s }), (error) => ({ error })))
      if (pre.error) throw pre.error
      session = pre.session
    } catch (e) {
      // 501 = ElevenLabs isn't set up: quietly use the standard voice. 429 = over the voice budget.
      if (e.status === 429) setNotice(`${e.message}, so Oli is using his standard voice for this take.`)
      else if (e.status !== 501) { console.warn('voice session:', e); setNotice("Oli's real voice couldn't start, so he's using his standard voice for this take.") }
    }
    if (r.finishing || !r.stopAll) return
    if (session) { connectVoice(session); return }
    connectSocket()
  }

  // The real voice failed (before or during the call): carry on with the standard voice, which
  // picks the conversation up from the lines saved so far.
  const fallBack = (why) => {
    if (r.finishing || !r.stopAll || r.over || r.ws) return
    console.warn('ElevenLabs voice dropped:', why)
    flushOli()
    r.voice?.stop()
    r.voice = null
    r.voiceMode = false
    setVoiceMode(false)
    setTurns((ts) => ts.filter((t) => !t.open))
    setNotice("Oli's real voice dropped, so he's switched to his standard voice. Keep going: your take is still recording.")
    // Let the last lines reach the server first, so Oli knows where you were.
    Promise.race([Promise.allSettled(r.posts ?? []), new Promise((ok) => setTimeout(ok, 2000))]).then(connectSocket)
  }

  const connectSocket = async () => {
    if (r.finishing || !r.stopAll) return
    setOliState('thinking')
    const ws = await api.liveSocket(take.id)
    if (r.finishing || !r.stopAll) { ws.close(); return }
    r.ws = ws
    ws.onopen = () => { setOliState('thinking'); ws.send(JSON.stringify({ type: 'start' })) }
    const lost = () => { if (!r.finishing && r.stopAll && !r.over) lostOli() }
    ws.onerror = lost
    ws.onclose = lost
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data)
      if (msg.type === 'oli') oliSays(msg)
      else if (msg.type === 'hint') setHint(msg.text)
      else if (msg.type === 'transcript') {
        // Whisper's version of an answer replaces the browser's draft of that same answer.
        setTurns((ts) => ts.map((t) => (t.answerId != null && t.answerId === msg.answer_id ? { ...t, text: msg.text } : t)))
      } else if (msg.type === 'error') {
        setError(`Oli hit a snag: ${msg.message} Try answering again, or keep going; your take is still recording.`)
        // Don't leave the conversation stuck: give the floor back so you can answer (or retry).
        if (!r.stopAnswer && !r.over) beginAnswer()
      }
    }
  }

  // --- live conversation, ElevenLabs voice -------------------------------------
  // ElevenLabs decides when you've finished and when Oli speaks. We show the lines as they come,
  // and save each one with its time in the recording so the report can line them up.

  const postTurn = (turn) => {
    const p = api.addTurn(take.id, turn).catch(() => {})
    r.posts = [...(r.posts ?? []), p]
  }

  const flushOli = () => {
    if (!r.pendingOli) return
    const { text, start } = r.pendingOli
    r.pendingOli = null
    postTurn({ speaker: 'oli', text, start, end: now() })
  }

  const connectVoice = async (session) => {
    r.voiceMode = true
    setVoiceMode(true)
    r.youStart = now()
    try {
      r.voice = await startVoice(session, {
        onMode: (mode) => {
          if (mode === 'talking') {
            r.oliStart = now()
            r.transcriber?.mute(true)
            setOliState('talking')
          } else {
            r.transcriber?.mute(false)
            flushOli() // Oli finished (or you cut in): his line ends now
            r.youStart = now()
            setOliState('listening')
            const from = r.transcriber?.text().length ?? 0
            setTurns((ts) => (ts.some((t) => t.open) ? ts : [...ts, { who: 'you', text: '', open: true, from }]))
          }
        },
        onLine: ({ who, text }) => {
          if (who === 'oli') {
            r.pendingOli = r.pendingOli
              ? { ...r.pendingOli, text: `${r.pendingOli.text} ${text}` }
              : { text, start: r.oliStart ?? now() }
            // Drop an empty "answering" line if Oli carried on without you saying anything.
            setTurns((ts) => [...ts.filter((t) => !t.open), { who: 'oli', text, final: false }])
          } else {
            postTurn({ speaker: 'user', text, start: r.youStart ?? null, end: now() })
            setTurns((ts) => {
              const i = ts.findLastIndex((t) => t.open)
              return i < 0 ? [...ts, { who: 'you', text }] : ts.map((t, j) => (j === i ? { who: 'you', text } : t))
            })
          }
        },
        onError: (message) => console.warn('ElevenLabs:', message),
        onEnd: (reason, message) => {
          if (r.finishing || !r.stopAll) return
          flushOli()
          if (reason === 'agent') { // Oli wrapped up and hung up
            r.over = true
            setOliState('done')
            setTimeout(finish, 1500)
          } else if (reason === 'error') {
            fallBack(message)
          }
        },
      })
      if (r.finishing || !r.stopAll) r.voice?.stop() // you finished while it was connecting
    } catch (e) {
      fallBack(e?.message || e)
    }
  }

  const oliSays = ({ turn_id: turnId, text, final }) => {
    setHint(null)
    setError(null)
    if (final) r.over = true
    setTurns((ts) => [...ts, { who: 'oli', text, final }])
    let start = null
    r.cancelSpeech = speak(text, {
      onStart: () => { start = now(); r.transcriber?.mute(true); setOliState('talking') },
      onEnd: () => {
        if (r.finishing || !r.stopAll) return // speech was cancelled because the take is ending
        if (r.ws?.readyState === 1) r.ws.send(JSON.stringify({ type: 'oli_spoken', turn_id: turnId, start: start ?? now(), end: now() }))
        if (final) { setOliState('done'); setTimeout(finish, 1200); return }
        // A short beat so the tail of Oli's voice (echo from the speakers) isn't taken as your answer.
        setOliState('listening')
        setTimeout(() => { if (!r.finishing && r.stopAll) beginAnswer() }, ECHO_GUARD_MS)
      },
    })
  }

  const beginAnswer = () => {
    if (r.stopAnswer) return
    r.transcriber?.mute(false)
    setOliState('listening')
    r.answerStart = now()
    r.answerTextStart = r.transcriber?.text().length ?? 0
    r.answerId = (r.answerId ?? 0) + 1
    r.heardWords = false
    r.voiceMs = 0
    setTurns((ts) => [...ts, { who: 'you', text: '', open: true, from: r.answerTextStart, answerId: r.answerId }])
    r.stopAnswer = startAnswerAudio(r.stream, (chunk) => r.ws?.readyState === 1 && r.ws.send(chunk))
  }

  const endAnswer = async (type = 'answer_done') => {
    if (!r.stopAnswer) return
    const stop = r.stopAnswer
    r.stopAnswer = null
    await stop()
    setOliState('thinking')
    const draft = (r.transcriber?.text() ?? '').slice(r.answerTextStart ?? 0).trim()
    setTurns((ts) => ts.map((t) => (t.open ? { ...t, open: false, text: type === 'skip' ? '' : draft, skipped: type === 'skip' } : t)))
    if (r.ws?.readyState !== 1) { lostOli(); return }
    r.ws.send(JSON.stringify(type === 'skip' ? { type } : { type, start: r.answerStart, end: now(), draft, answer_id: r.answerId }))
  }

  const lostOli = () => {
    setError('Lost the connection to Oli. Keep going if you like; your take is still recording, and you still get feedback when you finish.')
    setOliState('waiting')
  }

  // Voice activity on the mic: a live answer ends after a stretch of silence.
  const watchVoice = () => {
    const ctx = new AudioContext()
    ctx.resume?.().catch(() => {}) // created outside the click (after the countdown); Safari starts it suspended
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    ctx.createMediaStreamSource(r.stream).connect(analyser)
    const buf = new Float32Array(analyser.fftSize)
    let lastVoice = performance.now()
    // Backup for browsers without speech recognition: the room's background level is a low
    // percentile of the last ~5 s (not the minimum, which sits below normal room noise and made
    // every frame look like voice), and voice must be clearly above it.
    const recent = []
    const TICK = 100
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(buf)
      const rms = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length)
      const t = performance.now()
      recent.push(rms)
      if (recent.length > 50) recent.shift()
      const floor = [...recent].sort((a, b) => a - b)[Math.floor(recent.length * 0.2)]
      const threshold = Math.min(0.1, Math.max(0.015, floor * 2.5, floor + 0.01))
      const voiced = rms > threshold
      if (voiced) lastVoice = t
      if (!r.stopAnswer) return
      if (voiced) r.voiceMs = (r.voiceMs ?? 0) + TICK
      // Heard you = recognised words in this answer, or ~300 ms of real voice (not one cough).
      const heard = r.heardWords || r.voiceMs >= 300
      // When speech recognition is hearing your words, trust it alone: "no new words for N seconds"
      // is a far better end-of-answer signal than mic loudness, which background noise keeps up.
      const quietSince = r.heardWords ? r.lastWords : lastVoice
      const answering = (t - r.recStart) / 1000 - r.answerStart > MIN_ANSWER_MS / 1000
      if (r.silenceMs && answering && heard && t - quietSince > r.silenceMs) endAnswer()
    }, TICK)
    return () => { clearInterval(timer); if (ctx.state !== 'closed') ctx.close() }
  }

  // --- finishing -------------------------------------------------------------

  const finish = async () => {
    if (r.finishing) return
    r.finishing = true
    setPhase('uploading')
    window.speechSynthesis?.cancel()
    if (r.ws?.readyState === 1) r.ws.send(JSON.stringify({ type: 'end' }))
    if (r.voiceMode) {
      flushOli()
      await Promise.race([Promise.allSettled(r.posts ?? []), new Promise((ok) => setTimeout(ok, 3000))])
    }
    r.stopAll?.()
    try {
      const blob = r.blob ?? await r.recorder.stop()
      r.blob = blob
      r.stream?.getTracks().forEach((t) => t.stop())
      // Body language measured during the take ([] with the camera off).
      const vision = r.tracker ? r.tracker.samples() : []
      const { sent, done } = await api.uploadTake(take.id, blob, `take${extensionFor(r.recorder.mimeType)}`, vision)
      // Once the audio is up, the report page shows Oli's progress. Wait a moment first, so a quick
      // refusal (say, too many takes at once) shows here instead.
      await Promise.race([done, sent.then(() => new Promise((ok) => setTimeout(ok, 1500)))])
      refresh()
      navigate(`/practice/takes/${take.id}`)
    } catch (e) {
      setError(`Upload failed: ${e.message}. Your recording is still here; try sending it again.`)
      r.finishing = false
      setPhase('failed')
    }
  }

  // --- render ----------------------------------------------------------------

  if (!take || !rehearsal) {
    return (
      <div className="body"><div className="session">
        {error ? <p className="err" role="alert">{error}</p> : <p className="muted">Getting the script ready...</p>}
      </div></div>
    )
  }

  const occ = occasionFor(rehearsal.occasion)
  const limit = Math.min(rehearsal.time_limit ? rehearsal.time_limit * 60 : MAX_TAKE_S, MAX_TAKE_S)
  const running = phase === 'running'
  const started = running || phase === 'uploading' || phase === 'failed'
  const meta = [
    occ.name,
    rehearsal.time_limit && plural(rehearsal.time_limit, 'minute'),
    rehearsal.audience && `talking to ${rehearsal.audience}`,
    ...(rehearsal.files ?? []).map((f) => f.filename),
  ].filter(Boolean).join(' · ')

  // live meters (a guide only; the real numbers come from the server afterwards)
  const wpm = recentWpm(transcript.words)
  const fullText = `${transcript.finalText} ${transcript.interim}`.trim()
  const fillersPerMin = Math.round((countFillers(fullText) / Math.max(elapsed / 60, 0.25)) * 10) / 10
  const liveText = (from) => transcript.finalText.slice(from).trim()

  // Oli's first line carries his picture; later lines are plain script lines (one Oli per screen).
  const first = turns[0]?.who === 'oli' ? turns[0] : null
  const rest = first ? turns.slice(1) : turns
  const lastOli = turns.findLastIndex((t) => t.who === 'oli')
  const firstQ = first?.text
    ?? (live && running && !error ? (oliState === 'waiting' ? 'Connecting...' : 'Hmm, let me think of a good first question...') : occ.q)

  const status = {
    ready: live ? 'Answer out loud when you are ready' : 'Record when you are ready',
    asking: 'Allow your microphone in the browser prompt',
    check: level > 0.12 ? 'Oli can hear you' : 'Say a few words to test your mic',
    countdown: `Starting in ${count || 'now'}`,
    uploading: 'Sending your take to Oli...',
    failed: 'Your take did not send',
  }[phase] ?? (!live ? 'Recording. Give it start to finish.'
    : { talking: 'Oli is talking', listening: 'Your turn. Oli is listening.', thinking: 'Oli is thinking', done: "That's a wrap", waiting: 'Recording' }[oliState])

  return (
    <div className="body">
      <div className="session">
        <div className="line">
          <div className="cue">YOU</div>
          <p className="you">{rehearsal.details || `Practicing a ${occ.name.toLowerCase()}.`}</p>
          <div className="meta">{meta}</div>
        </div>

        <div className="line oli oli-line">
          <img src={occ.img} alt="Oli" width="92" height="92" />
          <div>
            <div className="cue">OLI</div>
            <p className="lead">{occ.lead}</p>
            <p className={lastOli <= 0 ? 'q' : 'said'}>{firstQ}</p>
          </div>
        </div>

        {live && rest.map((t, i) => {
          const idx = i + (first ? 1 : 0)
          if (t.who === 'oli') {
            return (
              <div className="line oli" key={idx}>
                <div className="cue">OLI {!t.final && <small>(following up)</small>}</div>
                <p className={idx === lastOli ? 'q' : 'said'}>{t.text}</p>
              </div>
            )
          }
          return (
            <div className="line" key={idx}>
              <div className="cue">YOU {t.open && <small>(answering)</small>}</div>
              <p className="you">
                {t.open ? <Marked text={liveText(t.from)} interim={transcript.interim} />
                  : t.skipped ? <span className="muted">(skipped)</span>
                    : t.text ? <Marked text={t.text} /> : <span className="muted">(no words caught)</span>}
              </p>
            </div>
          )
        })}

        {hint && (
          <div className="margin-note" role="status">
            <div className="cue">HINT</div>
            <p>{hint}</p>
          </div>
        )}

        {!live && started && (
          <div className="line" aria-live="polite">
            <div className="cue">YOU {running && <small>(recording)</small>}</div>
            <p className="you">
              {transcript.finalText || transcript.interim
                ? <Marked text={transcript.finalText} interim={transcript.interim} />
                : <span className="muted">{speechSupported() ? 'Your words show up here as you talk.' : 'The live transcript works in Chrome or Edge. Your full transcript will be in the report.'}</span>}
            </p>
          </div>
        )}

        {error && <p className="err" role="alert">{error}</p>}
        {notice && <p className="field-note">{notice}</p>}

        <div className="rec">
          <video ref={videoRef} className="preview" autoPlay muted playsInline
                 hidden={!(r.camera && camera) || phase === 'ready' || phase === 'asking'} />
          {phase === 'check' && <div className="meter" aria-hidden="true"><span style={{ width: `${Math.round(level * 100)}%` }} /></div>}
          <div className="chk">
            <b>{status}</b>
            {phase === 'ready' && (
              <>
                Your browser will ask for your microphone. The camera is optional.{' '}
                <button type="button" className="text-btn inline" onClick={() => setCamera(!camera)} aria-pressed={camera}>
                  {camera ? 'Camera on, turn it off' : 'Audio only, turn camera on'}
                </button>
              </>
            )}
            {phase === 'check' && (
              <>
                The bar should jump when you talk{r.camera ? ', and you should see yourself' : ''}. Not moving? Check
                your computer is using the right microphone.{' '}
                <button type="button" className="text-btn inline mute" onClick={cancelCheck}>Cancel</button>
              </>
            )}
            {phase === 'countdown' && 'Look up, breathe, and start when it says go.'}
            {running && live && voiceMode && oliState === 'listening' && 'Just talk naturally. Oli replies when you finish, and you can cut in any time.'}
            {running && live && !voiceMode && oliState === 'listening' && (r.silenceMs ? `Pause for ${r.silenceMs / 1000} second${r.silenceMs === 1000 ? '' : 's'} when you finish and Oli will reply.` : 'Click Done answering when you finish.')}
            {running && !live && "Press I'm done when you finish."}
          </div>
          <span className={`timer${limit && elapsed > limit ? ' over' : ''}`}>
            {phase === 'countdown' ? count || 'Go' : clock(elapsed)}{' '}
            {limit && phase !== 'countdown' && <span>/ {clock(limit)}</span>}
          </span>
          {(phase === 'ready' || phase === 'asking' || phase === 'countdown') && (
            <button className="btn primary" type="button" onClick={() => begin()} disabled={phase !== 'ready'}>
              {live ? 'Answer out loud' : 'Start recording'}
            </button>
          )}
          {phase === 'check' && <button className="btn primary" type="button" onClick={countdown}>Sounds good, start</button>}
          {running && <button className="btn primary" type="button" onClick={finish}>I'm done, how'd I do?</button>}
          {phase === 'failed' && <button className="btn primary" type="button" onClick={finish}>Send it again</button>}
        </div>

        {running && live && !voiceMode && (
          <div className="controls">
            <button type="button" className="text-btn" disabled={oliState !== 'listening'} onClick={() => endAnswer()}>Done answering</button>
            <button type="button" className="text-btn" disabled={lastOli < 0 || oliState !== 'listening'} onClick={() => speak(turns[lastOli].text, {
              // Oli's repeated words aren't part of your answer: mute while he talks, start counting again after.
              onStart: () => r.transcriber?.mute(true),
              onEnd: () => { r.transcriber?.mute(false); r.answerTextStart = r.transcriber?.text().length ?? 0; r.heardWords = false; r.voiceMs = 0; r.lastWords = performance.now() },
            })}>Repeat the question</button>
            <button type="button" className="text-btn" disabled={oliState !== 'listening'} onClick={() => r.ws?.send(JSON.stringify({ type: 'hint' }))}>Give me a hint</button>
            <button type="button" className="text-btn mute" disabled={oliState !== 'listening'} onClick={() => endAnswer('skip')}>Skip this one</button>
          </div>
        )}

        {running && (
          <div className="stats live-stats" aria-label="Live meters">
            <div className={`stat${wpm && (wpm > 170 || wpm < 110) ? ' flag' : ''}`}><b>{wpm ?? '...'} <small>wpm</small></b><span>Pace, aim for 130 to 160</span></div>
            <div className={`stat${fillersPerMin > 5 ? ' flag' : ''}`}><b>{fillersPerMin} <small>/min</small></b><span>Filler words</span></div>
            <div className={`stat${eye != null && eye < 60 ? ' flag' : ''}`}><b>{!r.camera ? 'Off' : eye == null ? '...' : `${eye}%`}</b><span>Eye contact</span></div>
          </div>
        )}

        {phase === 'ready' && (
          <p className="fine">
            Oli records your voice to give you feedback; your camera is only watched here in your browser and
            never uploaded. Your audio is transcribed by OpenAI{live && ', and in live mode Oli talks through ElevenLabs'},
            then deleted.{' '}
            {wasChecked() && <><button type="button" className="text-btn inline" onClick={() => begin(true)}>Check my mic and camera</button>{' · '}</>}
            <Link className="text-btn inline" to="/privacy" target="_blank">How your recordings are handled</Link>
          </p>
        )}
      </div>
    </div>
  )
}
