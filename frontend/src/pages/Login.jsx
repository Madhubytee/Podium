import { useEffect, useState } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../auth'
import Wordmark from '../components/Wordmark'
import { supabase } from '../lib/supabase'

// Only same-site paths, so ?next= can't send anyone off to another site.
const safeNext = (next) => (next && next.startsWith('/') && !next.startsWith('//') ? next : '/practice')

// Google needs the provider switched on in Supabase (Authentication > Providers), so it's opt-in.
const GOOGLE = import.meta.env.VITE_AUTH_GOOGLE === 'on'

const MODES = [
  { id: 'in', name: 'Sign in' },
  { id: 'up', name: 'Create an account' },
]

const COPY = {
  in: { title: 'Welcome back.', lede: 'Sign in and Oli will pick up where you left off.', button: 'Sign in' },
  up: { title: "Let's get you set up.", lede: 'Your rehearsals and takes stay in your account.', button: 'Create account' },
  forgot: { title: 'Forgot your password?', lede: "Add your email and Oli will send a link to pick a new one.", button: 'Send reset link' },
  reset: { title: 'Pick a new password.', lede: "You're nearly back in. Choose something you'll remember.", button: 'Save password' },
}

// Supabase's messages are written for developers; these are the ones people actually hit.
function friendly(e) {
  const m = (e?.message || '').toLowerCase()
  if (m.includes('invalid login')) return "That email and password don't match. Try again, or reset your password."
  if (m.includes('email not confirmed')) return 'Confirm your email first: the link is in your inbox.'
  if (m.includes('already registered')) return 'There is already an account with that email. Sign in instead.'
  if (m.includes('rate limit') || m.includes('security purposes')) return 'Too many tries. Wait a minute and try again.'
  if (m.includes('password should be')) return 'Pick a longer password: at least 6 characters.'
  if (m.includes('provider is not enabled')) return "Google sign-in isn't switched on for this site yet."
  if (m.includes('failed to fetch')) return "Couldn't reach the sign-in service. Check your connection."
  return e?.message || 'Something went wrong. Try again.'
}

// /login: email and password, a magic link, Google, and password reset. Plain paper, one Oli.
export default function Login() {
  const { enabled, ready, session } = useAuth()
  const [params] = useSearchParams()
  const next = safeNext(params.get('next'))
  const [mode, setMode] = useState(params.get('mode') === 'reset' ? 'reset' : 'in')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [sent, setSent] = useState(null)

  // The reset link signs you in with a recovery session: stay here to set the new password.
  useEffect(() => {
    if (!supabase) return
    const { data } = supabase.auth.onAuthStateChange((event) => { if (event === 'PASSWORD_RECOVERY') setMode('reset') })
    return () => data.subscription.unsubscribe()
  }, [])

  if (enabled && ready && session && mode !== 'reset') return <Navigate to={next} replace />

  const go = (m) => { setMode(m); setError(null); setSent(null); setPassword(''); setConfirm('') }
  const back = `${location.origin}/login?next=${encodeURIComponent(next)}`

  const run = async (fn) => {
    setBusy(true)
    setError(null)
    setSent(null)
    try { await fn() } catch (e) { setError(friendly(e)) }
    setBusy(false)
  }

  const submit = (e) => {
    e.preventDefault()
    if (!enabled) return
    const addr = email.trim()
    if (mode === 'forgot') {
      if (!addr) { setError('Add your email first.'); return }
      return run(async () => {
        const { error: err } = await supabase.auth.resetPasswordForEmail(addr, { redirectTo: `${back}&mode=reset` })
        if (err) throw err
        setSent(`If ${addr} has an account, a reset link is on its way.`)
      })
    }
    if (mode === 'reset') {
      if (password.length < 6) { setError('Pick a password with at least 6 characters.'); return }
      if (password !== confirm) { setError("Those two passwords don't match."); return }
      return run(async () => {
        const { error: err } = await supabase.auth.updateUser({ password })
        if (err) throw err
        location.assign(next) // signed in with the new password
      })
    }
    if (!addr || !password) { setError('Add your email and a password.'); return }
    run(async () => {
      if (mode === 'in') {
        const { error: err } = await supabase.auth.signInWithPassword({ email: addr, password })
        if (err) throw err
      } else {
        const { data, error: err } = await supabase.auth.signUp({ email: addr, password, options: { emailRedirectTo: back } })
        if (err) throw err
        if (!data.session) setSent(`Almost there. Check ${addr} for a link to confirm your account.`)
      }
    })
  }

  const magic = () => {
    if (!email.trim()) { setError('Add your email first and Oli will send the link there.'); return }
    run(async () => {
      const { error: err } = await supabase.auth.signInWithOtp({ email: email.trim(), options: { emailRedirectTo: back } })
      if (err) throw err
      setSent(`Sent. Open the link in ${email.trim()} on this device to sign in.`)
    })
  }

  const google = () => run(async () => {
    const { error: err } = await supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: back } })
    if (err) throw err
  })

  const copy = COPY[mode]
  const needsPassword = mode !== 'forgot'
  const needsEmail = mode !== 'reset'

  return (
    <div className="login-page">
      <header className="topnav">
        <div className="wrap"><Wordmark to="/" /></div>
      </header>
      <div className="body">
        <form className="setup login" noValidate onSubmit={submit}>
          <div className="ask">
            <img src="/oli-presentation.webp" alt="Oli" width="104" height="104" />
            <div>
              <h1>{copy.title}</h1>
              <p>{copy.lede}</p>
            </div>
          </div>

          {!enabled && (
            <p className="sent" role="status">
              Accounts are off on this server, so everyone shares one demo account.
              Add the Supabase keys to <code>.env</code> to turn sign-in on.{' '}
              <Link className="text-btn inline" to={next}>Continue to Podium</Link>
            </p>
          )}

          {(mode === 'in' || mode === 'up') && (
            <div className="tabs" role="tablist" aria-label="Sign in or create an account">
              {MODES.map((m) => (
                <button key={m.id} type="button" role="tab" className="occ" aria-selected={mode === m.id} onClick={() => go(m.id)}>
                  {m.name}
                </button>
              ))}
            </div>
          )}

          <fieldset className="fields" disabled={!enabled || busy}>
            {needsEmail && (
              <label className="field">
                <span className="label">Email</span>
                <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@school.edu" />
              </label>
            )}
            {needsPassword && (
              <label className="field">
                <span className="label">
                  {mode === 'reset' ? 'New password' : 'Password'}
                  {mode !== 'in' && <small>at least 6 characters</small>}
                </span>
                <span className="pw">
                  <input type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)}
                         autoComplete={mode === 'in' ? 'current-password' : 'new-password'} />
                  <button type="button" className="text-btn small mute" onClick={() => setShow((s) => !s)}
                          aria-label={show ? 'Hide password' : 'Show password'}>
                    {show ? 'Hide' : 'Show'}
                  </button>
                </span>
              </label>
            )}
            {mode === 'reset' && (
              <label className="field">
                <span className="label">Type it again</span>
                <input type={show ? 'text' : 'password'} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
              </label>
            )}
          </fieldset>

          {error && <p className="err" role="alert">{error}</p>}
          {sent && <p className="sent" role="status">{sent}</p>}

          <div className="start-row">
            <button className="btn primary" type="submit" disabled={!enabled || busy}>{busy ? 'One moment...' : copy.button}</button>
            {(mode === 'in' || mode === 'up') && (
              <>
                <span>or</span>
                <button className="text-btn" type="button" disabled={!enabled || busy} onClick={magic}>Email me a magic link</button>
              </>
            )}
          </div>

          {GOOGLE && (mode === 'in' || mode === 'up') && (
            <button className="btn google" type="button" disabled={!enabled || busy} onClick={google}>
              <GoogleMark /> Continue with Google
            </button>
          )}

          <p className="login-foot">
            {mode === 'in' && <button className="text-btn mute" type="button" onClick={() => go('forgot')}>Forgot your password?</button>}
            {mode === 'forgot' && <button className="text-btn mute" type="button" onClick={() => go('in')}>Back to sign in</button>}
          </p>
        </form>
      </div>
    </div>
  )
}

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z" />
      <path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.7l7.9-6.1z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z" />
    </svg>
  )
}
