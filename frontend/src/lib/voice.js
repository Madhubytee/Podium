// Live mode with a real voice: Oli is an ElevenLabs agent. ElevenLabs handles listening, turn
// taking, interruptions, and Oli's voice; we only start it with this rehearsal's prompt and
// report each finished line back so the transcript and report know who said what, and when.

// startVoice(session, handlers) -> { stop() }
//   session:  { signed_url, prompt, first_message } from GET /api/takes/:id/voice-session
//   handlers: onLine({ who: 'oli'|'you', text }), onMode('talking'|'listening'),
//             onEnd(reason: 'agent'|'user'|'error', message?), onError(message)
export async function startVoice(session, { onLine, onMode, onEnd, onError }) {
  // Loaded on demand: the SDK is only needed once a live take starts.
  const { Conversation } = await import('@elevenlabs/react')
  let ended = false
  const end = (reason, message) => { if (!ended) { ended = true; onEnd?.(reason, message) } }

  const conversation = await Conversation.startSession({
    signedUrl: session.signed_url,
    connectionType: 'websocket',
    overrides: { agent: { prompt: { prompt: session.prompt }, firstMessage: session.first_message } },
    onMessage: ({ message, role }) => {
      const text = (message || '').trim()
      if (text) onLine?.({ who: role === 'agent' ? 'oli' : 'you', text })
    },
    onModeChange: ({ mode }) => onMode?.(mode === 'speaking' ? 'talking' : 'listening'),
    onError: (message) => onError?.(message),
    onDisconnect: (details) => {
      if (details?.reason === 'agent') end('agent')
      else if (details?.reason === 'error') end('error', details.message || 'The connection to Oli dropped.')
      else end('user')
    },
  })

  return {
    stop: async () => {
      ended = true // we're the ones ending it: don't report it as Oli hanging up
      try { await conversation.endSession() } catch { /* already closed */ }
    },
  }
}
