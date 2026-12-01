"""Live mode with real voice: an ElevenLabs agent plays Oli.

ElevenLabs runs the conversation itself (listening, turn taking, interruptions,
Oli's voice). Our server only:
  1. builds Oli's prompt for this rehearsal (same role as api/oli.py),
  2. asks ElevenLabs for a one-time signed link, so the API key never reaches the browser.
The browser then talks to ElevenLabs directly and posts each finished line back
to /api/takes/{id}/turns, so the report still knows who said what, and when.

Needs ELEVENLABS_API_KEY and ELEVENLABS_AGENT_ID. Without them, live mode falls
back to the OpenAI flow in api/live.py.
"""

import os

import httpx

from . import oli

API = "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url"

FIRST_LINES = {
    "interview": "Hi, I'm Oli. Thanks for coming in today. Ready when you are: tell me a little about yourself.",
    "pitch": "Hi, I'm Oli. I've got a few minutes and I'm listening. Go ahead with your pitch.",
    "presentation": "Hi, I'm Oli, I'll be in your audience today. Whenever you're ready, take it away.",
    "speech": "Hi, I'm Oli. Everyone's settled in. The floor is yours whenever you're ready.",
    "debate": "Hi, I'm Oli, and I'll be arguing the other side today. Open with your position.",
}


class VoiceUnavailable(RuntimeError):
    pass


def enabled() -> bool:
    return bool(os.getenv("ELEVENLABS_API_KEY") and os.getenv("ELEVENLABS_AGENT_ID"))


def prompt(rehearsal: dict, files: list[dict], n_questions: int) -> str:
    base = oli.system_prompt(rehearsal, files, n_questions)
    # The text version ends turns with a tag; out loud, Oli ends the call instead.
    base = base.replace(
        f"After about {n_questions} questions, thank them, say the session is over, and end your message with {oli.END_TAG}.",
        f"After about {n_questions} questions, thank them warmly in one sentence, say the session is over, "
        "and then end the call.",
    ).replace(
        f"If they ask to stop, wrap up politely and end with {oli.END_TAG}.",
        "If they ask to stop, wrap up politely in one sentence and end the call.",
    )
    return base + (
        "\n\nThis is a live spoken conversation. Keep every turn short. Let them finish: if they pause to "
        "think, wait rather than jumping in. Never read out notes, symbols, or brackets."
    )


def first_message(rehearsal: dict) -> str:
    return FIRST_LINES.get(rehearsal["occasion"], FIRST_LINES["interview"])


def signed_url() -> str:
    if not enabled():
        raise VoiceUnavailable("ElevenLabs isn't set up (ELEVENLABS_API_KEY / ELEVENLABS_AGENT_ID).")
    try:
        resp = httpx.get(API, params={"agent_id": os.environ["ELEVENLABS_AGENT_ID"]},
                         headers={"xi-api-key": os.environ["ELEVENLABS_API_KEY"]}, timeout=10)
    except httpx.HTTPError as exc:
        raise VoiceUnavailable(f"Couldn't reach ElevenLabs: {exc}") from exc
    if resp.status_code != 200:
        # Don't echo the body: it can include account details. The status is enough to debug.
        raise VoiceUnavailable(f"ElevenLabs refused the session (HTTP {resp.status_code}). "
                               "Check the API key's Agents permission and the agent ID.")
    return resp.json()["signed_url"]
