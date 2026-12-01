import { Link } from 'react-router-dom'
import Wordmark from '../components/Wordmark'

// /privacy: what Podium records, where it goes, how long it stays, and how to delete it.
// Keep this in step with the code: retention is PODIUM_VIDEO_RETENTION_DAYS (30 by default).
export default function Privacy() {
  return (
    <div className="login-page">
      <header className="topnav">
        <div className="wrap"><Wordmark to="/" /></div>
      </header>
      <div className="body">
        <article className="settings privacy">
          <h1>Your recordings and your privacy</h1>
          <p className="muted">The short version: your camera never leaves your browser, your audio is deleted once Oli has gone over it, and you can delete the rest at any time.</p>

          <section>
            <h2>What Podium keeps</h2>
            <ul>
              <li><b>Your account:</b> your email address, if you sign in.</li>
              <li><b>Each rehearsal:</b> what you told Oli about it, and the text of any resume, slides, or script you add (not the file itself).</li>
              <li><b>Each take:</b> a transcript of what you said, and the scores and feedback Oli gave you. In live mode, the lines you and Oli said. No video or audio is kept.</li>
              <li><b>Your settings</b> (Oli's voice, timing, camera) stay in your browser, not on our server.</li>
            </ul>
          </section>

          <section>
            <h2>Where it goes</h2>
            <ul>
              <li><b>Your camera</b> is analyzed right in your browser while you talk (eye contact, posture, gestures). The video is never uploaded; only numbers like "looking at the camera" are.</li>
              <li><b>Audio</b> is uploaded once you finish and transcribed by OpenAI's Whisper service. Live answers also go to OpenAI so Oli can reply quickly.</li>
              <li><b>Live mode:</b> Oli's questions are written by OpenAI, using your rehearsal details and the conversation so far. With Oli's real voice on, the conversation runs through ElevenLabs, which hears your voice live.</li>
              <li><b>Live captions</b> while you talk come from your browser's speech recognition. In Chrome, that means Google processes the audio.</li>
            </ul>
            <p className="hint">OpenAI and ElevenLabs handle this data under their own privacy policies. OpenAI doesn't train its models on data sent through its API.</p>
          </section>

          <section>
            <h2>How long it stays</h2>
            <ul>
              <li>The audio is <b>deleted as soon as Oli finishes</b> going over it.</li>
              <li>Your transcript, scores, and feedback stay so you can track progress, until you delete them. They're stored in Podium's database at Supabase.</li>
            </ul>
          </section>

          <section>
            <h2>Deleting your data</h2>
            <ul>
              <li>One rehearsal: hover over it in the sidebar and click the bin.</li>
              <li>Everything: <Link className="text-btn inline" to="/practice/settings">Settings</Link> → Delete all rehearsals.</li>
              <li>Your account and everything in it: <Link className="text-btn inline" to="/practice/settings">Settings</Link> → Delete my account.</li>
            </ul>
            <p className="hint">Deleted means deleted: there's no recycle bin and we can't bring it back.</p>
          </section>

          <section>
            <h2>About Podium</h2>
            <p>Podium is a student project by Group 21 at the University of Florida, not a commercial service. Please don't record anything you wouldn't want stored on a class project's server.</p>
          </section>
        </article>
      </div>
    </div>
  )
}
