"""WS /api/takes/{id}/live: the live conversation with Oli.

Client -> server (JSON text frames, plus binary audio frames):
  {"type": "start"}                               Oli greets and asks the first question
  {"type": "oli_spoken", "turn_id", "start", "end"}  when Oli's line played, in recording seconds
  <binary>                                        audio chunks (~250 ms) of the current answer
  {"type": "answer_done", "start", "end", "draft"}  answer finished; draft = browser's live transcript
  {"type": "hint"} / {"type": "skip"} / {"type": "end"}

Server -> client:
  {"type": "oli", "turn_id", "text", "final"}     Oli's next line (the browser speaks it)
  {"type": "transcript", "text"}                  Whisper's transcript of the last answer
  {"type": "hint", "text"}
  {"type": "error", "message"}

Each answer's audio goes to the Whisper API for an accurate transcript that
Oli can respond to. The full recording is still uploaded at the end for the
deep analysis, same as record mode.
"""

import asyncio
import json
import logging
import tempfile
import time
from pathlib import Path

from fastapi import HTTPException, WebSocket, WebSocketDisconnect

from feedback import storage
from preprocessing.transcribe import transcribe_openai

from . import oli, voice
from .auth import token_from, user_from_token
from .ratelimit import RateLimited, limiter

# Messages that cost an OpenAI call count against the user's "oli" budget.
PAID = {"start", "answer_done", "skip", "hint", "end"}
MAX_ANSWER_BYTES = 25 * 1024 * 1024  # Whisper API's file limit
MAX_SESSION_S = 11 * 60  # takes are capped at 10 minutes; a minute of slack for the last reply


def question_budget(rehearsal: dict) -> int:
    """About one question per 2.5 minutes, 2 to 4 per take (takes are at most 10 minutes)."""
    minutes = min(rehearsal.get("time_limit") or 10, 10)
    return max(2, min(4, round(minutes / 2.5)))

log = logging.getLogger("podium.live")


async def live_session(ws: WebSocket, take_id: int) -> None:
    await ws.accept()
    try:
        user = user_from_token(token_from(ws))
    except HTTPException as exc:
        await ws.send_json({"type": "error", "message": exc.detail, "code": 401})
        await ws.close(code=4401)
        return
    take = storage.get_take(take_id)
    rehearsal = storage.get_rehearsal(take["rehearsal_id"]) if take else None
    if not take or rehearsal["user_id"] != user.id:
        await ws.close(code=4404)
        return
    files = storage.list_files(rehearsal["id"])
    n_questions = question_budget(rehearsal)
    audio = bytearray()
    opened = time.monotonic()
    state = {"over": False}  # set once Oli has said goodbye
    background: set[asyncio.Task] = set()
    warming = asyncio.create_task(asyncio.to_thread(oli.warm))  # ready by the time you've answered
    background.add(warming)
    warming.add_done_callback(background.discard)

    async def greet() -> None:
        """Oli's opening line is fixed per occasion, so it goes out instantly with no model call."""
        text = voice.first_message(rehearsal)
        turn_id = storage.add_turn(take_id, "oli", text)
        await ws.send_json({"type": "oli", "turn_id": turn_id, "text": text, "final": False})

    async def say(instruction: str | None = None) -> None:
        turns = storage.list_turns(take_id)
        text, final = await asyncio.to_thread(oli.next_line, rehearsal, files, turns, n_questions, instruction)
        turn_id = storage.add_turn(take_id, "oli", text)
        state["over"] = state["over"] or final
        await ws.send_json({"type": "oli", "turn_id": turn_id, "text": text, "final": final})

    async def refine(turn_id: int, answer_id, clip: bytes, draft: str) -> None:
        """Whisper's accurate text replaces the browser draft, without holding up the conversation."""
        try:
            text = await _transcribe_answer(clip, draft)
            if text and text != draft:
                storage.update_turn_text(turn_id, text)
                await ws.send_json({"type": "transcript", "turn_id": turn_id, "answer_id": answer_id, "text": text})
        except Exception:  # the socket may be gone by now; the draft stays stored
            log.info("couldn't refine turn %s", turn_id, exc_info=True)

    try:
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes"):
                if len(audio) + len(msg["bytes"]) <= MAX_ANSWER_BYTES:
                    audio.extend(msg["bytes"])
                continue
            data = json.loads(msg.get("text") or "{}")
            kind = data.get("type")
            try:
                if kind in PAID and kind != "end" and time.monotonic() - opened > MAX_SESSION_S:
                    # Hard 10 minute cap on paid calls, even if the browser doesn't stop.
                    await ws.send_json({"type": "error", "code": 408,
                                        "message": "This take has reached the 10 minute limit."})
                    continue
                if kind in PAID:
                    limiter.hit("oli", f"user:{user.id}")
                if kind == "start":
                    # Turns already saved = the real-voice call dropped mid-take and the browser
                    # switched to this fallback: pick the conversation up instead of starting over.
                    resumed = any(t["speaker"] == "oli" for t in storage.list_turns(take_id))
                    if resumed:
                        await say("The call dropped for a moment and you're back. Say so in a few words, then "
                                  "repeat your last question or ask the next one.")
                    else:
                        await greet()
                elif kind == "oli_spoken":
                    storage.update_turn_times(int(data["turn_id"]), data.get("start"), data.get("end"))
                elif kind == "answer_done":
                    draft = (data.get("draft") or "").strip()
                    clip = bytes(audio)
                    audio.clear()
                    if draft:
                        # Reply straight away from the browser's live transcript; Whisper's
                        # more accurate version replaces the stored text when it lands.
                        turn_id = storage.add_turn(take_id, "user", draft, data.get("start"), data.get("end"))
                        task = asyncio.create_task(refine(turn_id, data.get("answer_id"), clip, draft))
                        background.add(task)
                        task.add_done_callback(background.discard)
                        await say()
                    else:
                        text = await _transcribe_answer(clip, "")
                        turn_id = storage.add_turn(take_id, "user", text or "(no answer)", data.get("start"), data.get("end"))
                        await ws.send_json({"type": "transcript", "turn_id": turn_id,
                                            "answer_id": data.get("answer_id"), "text": text})
                        await say()
                elif kind == "skip":
                    audio.clear()
                    storage.add_turn(take_id, "user", "(skipped this question)")
                    await say("The user skipped that question. Move on to a different one.")
                elif kind == "hint":
                    text = await asyncio.to_thread(oli.hint, rehearsal, files, storage.list_turns(take_id))
                    await ws.send_json({"type": "hint", "text": text})
                elif kind == "end" and not state["over"]:
                    await say("The user wants to finish now. Wrap up in one sentence.")
            except WebSocketDisconnect:
                raise
            except RateLimited as exc:
                if kind == "answer_done":
                    audio.clear()
                await ws.send_json({"type": "error", "message": str(exc), "code": 429})
            except oli.OliUnavailable as exc:
                await ws.send_json({"type": "error", "message": str(exc)})
            except Exception as exc:
                log.exception("live session %s", take_id)
                await ws.send_json({"type": "error", "message": f"Oli lost his train of thought: {exc}"})
    except (WebSocketDisconnect, RuntimeError):  # RuntimeError: sending after the client closed
        pass


async def _transcribe_answer(data: bytes, draft: str) -> str:
    """Whisper API transcript of one answer, falling back to the browser's draft."""
    if len(data) < 2000:
        return draft.strip()
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "answer.webm"
        path.write_bytes(data)
        try:
            # No filler prompt here: on a short or quiet clip it makes Whisper invent "um, so, like".
            result = await asyncio.wait_for(asyncio.to_thread(transcribe_openai, str(path), None, False), 20)
            return result["text"] or draft.strip()
        except Exception as exc:
            log.warning("Whisper API failed, using browser transcript: %s", exc)
            return draft.strip()
