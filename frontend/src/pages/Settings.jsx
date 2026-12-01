import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { useShell } from '../components/app/AppShell'
import { DEFAULTS, getSettings, saveSettings } from '../lib/settings'
import { speak } from '../lib/speech'

const SILENCE_OPTIONS = [
  [1500, 'Quick (1.5 seconds)'],
  [2000, 'Normal (2 seconds)'],
  [3000, 'Relaxed (3 seconds)'],
  [5000, 'Lots of thinking time (5 seconds)'],
  [0, 'Only when I click "Done answering"'],
]

// /practice/settings: Oli's voice, live-mode timing, camera default, your data, your account.
export default function Settings() {
  const { refresh, setCrumb, me, setMe } = useShell()
  const { enabled, user, signOut } = useAuth()
  const [s, setS] = useState(getSettings)
  const [voices, setVoices] = useState([])
  const [saved, setSaved] = useState(false)
  const [count, setCount] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const savedTimer = useRef()
  const [name, setName] = useState(null) // null until you start typing: shows the saved name
  const [nameMsg, setNameMsg] = useState(null)
  const [nameState, setNameState] = useState(null) // null | 'saving' | 'saved'
  const navigate = useNavigate()

  useEffect(() => { setCrumb({ title: 'Settings' }) }, [setCrumb])

  useEffect(() => {
    const synth = window.speechSynthesis
    if (!synth) return
    const load = () => setVoices(synth.getVoices().filter((v) => v.lang.startsWith('en')))
    load()
    synth.addEventListener?.('voiceschanged', load)
    return () => synth.removeEventListener?.('voiceschanged', load)
  }, [])

  useEffect(() => { api.listRehearsals().then((l) => setCount(l.length)).catch(() => {}) }, [])

  const flashSaved = () => {
    setSaved(true)
    clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSaved(false), 1500)
  }

  const set = (patch) => {
    setS(saveSettings(patch))
    setSaved(true)
    clearTimeout(savedTimer.current)
    savedTimer.current = setTimeout(() => setSaved(false), 1500)
  }

  const nameValue = name ?? me?.name ?? ''
  const nameChanged = name != null && name.trim() !== (me?.name ?? '')
  const saveName = async (e) => {
    e?.preventDefault()
    if (!nameChanged) return
    setNameMsg(null)
    setNameState('saving')
    try {
      const updated = await api.updateMe({ name: name.trim() })
      setMe(updated) // the sidebar shows it straight away
      setName(null)
      setNameState('saved')
      setTimeout(() => setNameState(null), 2500)
    } catch (err) {
      setNameState(null)
      setNameMsg(`Couldn't save your name: ${err.message}`)
    }
  }

  const deleteAll = async () => {
    if (!window.confirm(`Delete all ${count} rehearsals, their takes, videos, and feedback? This can't be undone.`)) return
    setBusy(true)
    setMsg(null)
    try {
      const list = await api.listRehearsals()
      for (const r of list) await api.deleteRehearsal(r.id)
      setCount(0)
      setMsg('Everything is deleted.')
    } catch (e) {
      setMsg(`Couldn't delete everything: ${e.message}`)
    }
    setBusy(false)
    refresh()
  }

  const deleteAccount = async () => {
    const typed = window.prompt(`This deletes your account, every rehearsal, take, video, and all feedback. It can't be undone.\n\nType DELETE to confirm.`)
    if (typed?.trim().toUpperCase() !== 'DELETE') return
    setBusy(true)
    setMsg(null)
    try {
      await api.deleteAccount()
      await signOut()
      navigate('/', { replace: true })
    } catch (e) {
      setMsg(`Couldn't delete your account: ${e.message}`)
      setBusy(false)
    }
  }

  return (
    <div className="body">
      <div className="settings">
        <h1>Settings</h1>
        <p className="muted">Your name saves to your account when you click Save. Everything else saves by itself as you change it, in this browser. {saved && <span className="saved">Saved.</span>}</p>

        <section>
          <h2>You</h2>
          <form className="setting" onSubmit={saveName}>
            <label htmlFor="name">Name</label>
            <span className="name-row">
              <input id="name" type="text" maxLength={60} autoComplete="name" placeholder="What should Oli call you?"
                     value={nameValue} onChange={(e) => { setName(e.target.value); setNameState(null) }} />
              <button type="submit" className="btn primary small" disabled={!nameChanged || nameState === 'saving'}>
                {nameState === 'saving' ? 'Saving...' : 'Save'}
              </button>
            </span>
            <p className="hint">
              {nameState === 'saved' ? <span className="saved">Saved. </span> : null}
              Shown in the sidebar instead of your email. Leave it empty to show your email.
            </p>
          </form>
          {nameMsg && <p className="hint err" role="alert">{nameMsg}</p>}
        </section>

        <section>
          <h2>Oli's voice</h2>
          <div className="setting">
            <label htmlFor="voice">Voice</label>
            <select id="voice" value={s.voice} onChange={(e) => set({ voice: e.target.value })}>
              <option value="">Automatic</option>
              {voices.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
            </select>
            {!voices.length && <p className="hint">Your browser didn't list any English voices, so Oli uses its default.</p>}
          </div>
          <div className="setting">
            <label htmlFor="rate">Speed</label>
            <input id="rate" type="range" min="0.8" max="1.4" step="0.05" value={s.rate}
                   onChange={(e) => set({ rate: Number(e.target.value) })} />
            <p className="hint">{s.rate.toFixed(2)}× {s.rate === DEFAULTS.rate && '(default)'}</p>
          </div>
          <div className="setting">
            <span className="lbl">Try it</span>
            <button type="button" className="text-btn" onClick={() => speak("Hi, I'm Oli. Tell me about a time you led a team.")}>
              Hear Oli
            </button>
          </div>
        </section>

        <section>
          <h2>Live conversation</h2>
          <div className="setting">
            <label htmlFor="silence">Oli replies after</label>
            <select id="silence" value={s.silenceMs} onChange={(e) => set({ silenceMs: Number(e.target.value) })}>
              {SILENCE_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
            <p className="hint">How long you're quiet before Oli takes it as the end of your answer. If he cuts you off while you think, make it longer.</p>
          </div>
        </section>

        <section>
          <h2>Recording</h2>
          <div className="setting">
            <label htmlFor="camera">Camera on by default</label>
            <input id="camera" type="checkbox" checked={s.camera} onChange={(e) => set({ camera: e.target.checked })} />
            <p className="hint">With the camera off you still get feedback on your voice and words, but not eye contact or body language.</p>
          </div>
        </section>

        <section>
          <h2>Your data</h2>
          <div className="setting">
            <span className="lbl">{count == null ? 'Rehearsals' : `${count} rehearsal${count === 1 ? '' : 's'}`}</span>
            <button type="button" className="text-btn danger" disabled={busy || !count} onClick={deleteAll}>
              {busy ? 'Deleting...' : 'Delete all rehearsals'}
            </button>
            <p className="hint">Recordings aren't kept: only transcripts, scores, and feedback. To delete one rehearsal, hover over it in the sidebar and click the bin. <Link className="text-btn inline" to="/privacy">How your recordings are handled</Link></p>
          </div>
          {msg && <p className="hint" role="status">{msg}</p>}
        </section>

        {enabled && (
          <section>
            <h2>Account</h2>
            <div className="setting">
              <span className="lbl">{user?.email}</span>
              <button type="button" className="text-btn" onClick={signOut}>Sign out</button>
            </div>
            <div className="setting">
              <span className="lbl">Delete my account</span>
              <button type="button" className="text-btn danger" disabled={busy} onClick={deleteAccount}>Delete account and all data</button>
              <p className="hint">Removes your login, rehearsals, takes, videos, and feedback for good.</p>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
