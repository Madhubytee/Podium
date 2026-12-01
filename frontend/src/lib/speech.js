// Live transcript + gentle meters in the browser (Web Speech API, Chrome and Edge).
// The real numbers come from Whisper on the server afterwards; these are just a guide while you talk.

import { getSettings } from './settings'

const SOUND_FILLERS = new Set(['um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'ah', 'hmm', 'mm'])
const PHRASE_FILLERS = ['you know', 'i mean', 'kind of', 'sort of', 'basically', 'actually', 'literally', 'like']

export const speechSupported = () => Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)

export function isFiller(word) {
  return SOUND_FILLERS.has(word.toLowerCase().replace(/[^a-z']/g, ''))
}

export function countFillers(text) {
  const lower = ` ${text.toLowerCase().replace(/[^a-z' ]/g, ' ')} `
  let n = lower.split(/\s+/).filter((w) => SOUND_FILLERS.has(w)).length
  for (const p of PHRASE_FILLERS) n += lower.split(` ${p} `).length - 1
  return n
}

// Calls onUpdate({ finalText, interim, words: [{text, t}] }) as you speak.
export function startTranscriber(onUpdate) {
  const Rec = window.SpeechRecognition || window.webkitSpeechRecognition
  if (!Rec) return { stop() {}, reset() {}, mute() {}, text: () => '' }

  const rec = new Rec()
  rec.continuous = true
  rec.interimResults = true
  rec.lang = 'en-US'
  let finalText = ''
  let words = []
  let stopped = false
  // While Oli talks, the mic hears him through the speakers. Those words aren't yours, so they're
  // dropped: everything heard while muted, plus any result already under way when muting ends
  // (Chrome often finalises the tail of Oli's sentence a beat after he stops).
  let muted = false
  let seen = 0 // results Chrome has reported so far in this recognition session
  let skipBelow = 0

  rec.onresult = (e) => {
    seen = e.results.length
    let interim = ''
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (muted || i < skipBelow) continue
      const r = e.results[i]
      if (r.isFinal) {
        const now = performance.now()
        r[0].transcript.trim().split(/\s+/).filter(Boolean).forEach((w) => words.push({ text: w, t: now }))
        finalText += ' ' + r[0].transcript.trim()
      } else {
        interim += r[0].transcript
      }
    }
    onUpdate({ finalText: finalText.trim(), interim: interim.trim(), words })
  }
  // Chrome ends recognition after silence; keep it going for the whole take.
  rec.onend = () => {
    seen = 0 // a restarted session numbers its results from 0 again
    skipBelow = 0
    if (!stopped) try { rec.start() } catch { /* already running */ }
  }
  rec.onerror = () => {}
  try { rec.start() } catch { /* ignore */ }

  return {
    stop() { stopped = true; rec.stop() },
    reset() { finalText = ''; words = []; onUpdate({ finalText: '', interim: '', words }) },
    mute(on) {
      if (on === muted) return
      muted = on
      if (!on) skipBelow = seen
      onUpdate({ finalText: finalText.trim(), interim: '', words })
    },
    text: () => finalText.trim(),
  }
}

// Words per minute over the last 20 seconds of speech.
export function recentWpm(words, windowMs = 20000) {
  const now = performance.now()
  const recent = words.filter((w) => now - w.t < windowMs)
  if (recent.length < 3) return null
  const span = Math.max((now - recent[0].t) / 60000, 5 / 60)
  return Math.round(recent.length / span)
}

// Oli's voice for the prototype: the browser's free speech synthesis.
// Chrome garbage-collects an utterance nobody references, and then onend never fires.
let current = null
// getVoices() is empty until the browser has loaded them; load early so Oli's first line uses his voice.
if (typeof window !== 'undefined' && window.speechSynthesis) {
  window.speechSynthesis.getVoices()
  window.speechSynthesis.addEventListener?.('voiceschanged', () => window.speechSynthesis.getVoices())
}

export function speak(text, { onStart, onEnd } = {}) {
  if (!window.speechSynthesis) { onStart?.(); onEnd?.(); return () => {} }
  window.speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  current = u
  const { voice, rate } = getSettings()
  const voices = window.speechSynthesis.getVoices()
  u.voice = (voice && voices.find((v) => v.name === voice))
    || voices.find((v) => /en-(US|GB)/.test(v.lang) && /Google|Samantha|Aria|Jenny|Guy/.test(v.name))
    || voices.find((v) => v.lang.startsWith('en')) || null
  u.rate = rate
  u.pitch = 1.15
  let started = false
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    clearTimeout(watchdog)
    if (current === u) current = null
    if (!started) onStart?.()
    onEnd?.()
  }
  // Watchdog: if the browser never reports the end (a known Chrome bug), move on anyway.
  const words = text.split(/\s+/).length
  const watchdog = setTimeout(end, (words / 2.5) * 1000 + 3000)
  u.onstart = () => { started = true; onStart?.() }
  u.onend = end
  u.onerror = end
  window.speechSynthesis.speak(u)
  return () => { ended = true; clearTimeout(watchdog) } // cancel without calling onEnd
}
