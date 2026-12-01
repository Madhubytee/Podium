// Per-browser preferences (Settings page). Stored in localStorage; every read falls back to the
// default, so a private window or blocked storage just means the defaults.

export const DEFAULTS = {
  voice: '', // speechSynthesis voice name; '' = pick a good English voice automatically
  rate: 1.02, // Oli's speaking speed
  silenceMs: 2000, // live mode: quiet time before Oli replies; 0 = only when you click "Done answering"
  camera: true, // camera on by default for new takes
}

const KEY = 'podium.settings'

export function getSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch }
  try { localStorage.setItem(KEY, JSON.stringify(next)) } catch { /* storage blocked: keep for this page only */ }
  return next
}
