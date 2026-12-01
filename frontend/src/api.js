// Thin wrapper around the Podium API. Every call throws an Error with the server's message
// (for a 429 that's the "try again in N seconds" line, shown as is).
// With auth on, every request carries the Supabase access token; a 401 signs out and goes to /login.

import { currentToken, freshToken, supabase } from './lib/supabase'

// Where the backend lives. Empty = same site (local dev proxies /api to :8000). On Vercel, set
// VITE_API_URL to the backend's address, e.g. https://podium-api.onrender.com
const BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')

export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

async function signedOut() {
  await supabase?.auth.signOut({ scope: 'local' }).catch(() => {})
  const next = location.pathname + location.search
  if (!location.pathname.startsWith('/login')) location.assign(`/login?next=${encodeURIComponent(next)}`)
}

async function request(path, options = {}) {
  const token = await freshToken()
  const headers = { ...(options.headers ?? {}) }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(`${BASE}/api${path}`, { ...options, headers })
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      message = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail ?? body)
    } catch { /* not JSON */ }
    if (res.status === 401 && supabase) {
      signedOut()
      message = 'Your session ended. Sign in again to keep going.'
    }
    throw new ApiError(message, res.status)
  }
  return res.json()
}

const json = (method, body) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body ?? {}),
})

// URLs the browser opens itself (video tags, the WebSocket) can't send headers, so the token rides along.
function withToken(url) {
  const token = currentToken()
  return token ? `${url}${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}` : url
}

export const api = {
  health: () => request('/health'),
  me: () => request('/me'),
  deleteAccount: () => request('/me', { method: 'DELETE' }),
  updateMe: (body) => request('/me', json('PATCH', body)),
  listRehearsals: () => request('/rehearsals'),
  getRehearsal: (id) => request(`/rehearsals/${id}`),
  createRehearsal: (body) => request('/rehearsals', json('POST', body)),
  deleteRehearsal: (id) => request(`/rehearsals/${id}`, { method: 'DELETE' }),
  uploadFiles: (id, files) => {
    const form = new FormData()
    files.forEach((f) => form.append('files', f))
    return request(`/rehearsals/${id}/files`, { method: 'POST', body: form })
  },
  progress: (id) => request(`/rehearsals/${id}/progress`),
  createTake: (rehearsalId, mode) => request(`/rehearsals/${rehearsalId}/takes`, json('POST', { mode })),
  getTake: (id) => request(`/takes/${id}`),
  facts: (takeId, ids) => request(`/takes/${takeId}/facts?ids=${ids.join(',')}`),
  // Sends the take's audio (and the body language measured during it). The server analyzes it
  // before answering, which can take a minute, so this returns two promises:
  //   sent: the upload finished (safe to move on to the report, which shows progress)
  //   done: the server's answer (rejects with ApiError, e.g. a 429, or a network error)
  uploadTake: async (id, blob, filename, vision) => {
    const token = await freshToken()
    const form = new FormData()
    form.append('file', blob, filename)
    if (vision) form.append('vision', JSON.stringify(vision))
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${BASE}/api/takes/${id}/upload`)
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    const failed = () => new ApiError("Couldn't reach Podium's server. Check your connection.", 0)
    const done = new Promise((resolve, reject) => {
      xhr.onload = () => {
        let body = null
        try { body = JSON.parse(xhr.responseText) } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(body); return }
        if (xhr.status === 401 && supabase) signedOut()
        const detail = body?.detail
        reject(new ApiError(typeof detail === 'string' ? detail : `${xhr.status} ${xhr.statusText}`, xhr.status))
      }
      xhr.onerror = () => reject(failed())
    })
    const sent = new Promise((resolve, reject) => {
      xhr.upload.onload = resolve
      xhr.upload.onerror = () => reject(failed())
    })
    done.catch(() => {}) // callers may stop listening once it's sent
    sent.catch(() => {})
    xhr.send(form)
    return { sent, done }
  },
  clipUrl: (takeId, start, end) => withToken(`${BASE}/api/takes/${takeId}/clip?start=${start}&end=${end}`),
  videoUrl: (takeId) => withToken(`${BASE}/api/takes/${takeId}/video`),
  voiceSession: (takeId) => request(`/takes/${takeId}/voice-session`),
  addTurn: (takeId, turn) => request(`/takes/${takeId}/turns`, json('POST', turn)),
  liveSocket: async (takeId) => {
    await freshToken()
    const origin = BASE ? new URL(BASE) : location
    const proto = origin.protocol === 'https:' ? 'wss' : 'ws'
    return new WebSocket(withToken(`${proto}://${origin.host}/api/takes/${takeId}/live`))
  },
}

// Occasion data (names, Oli's lines, options) lives in config/occasions.js.
