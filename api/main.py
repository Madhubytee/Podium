"""Podium API. Run from the repo root:  uvicorn api.main:app --reload"""

import logging
import os
import threading
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import json

from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, UploadFile, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from feedback import storage
from preprocessing.ffmpeg import run_ffmpeg

from . import video_store, voice
from .auth import User, auth_enabled, current_user, supabase_url
from .documents import UnsupportedFile, extract_text, guess_kind
from .live import live_session, question_budget
from .pipeline import run_take
from .ratelimit import MAX_PROCESSING_PER_USER, RateLimited, client_ip, limit, limiter
from .video_store import take_dir

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("podium.api")

OCCASIONS = {"interview", "pitch", "presentation", "speech", "debate"}
MODES = {"live", "record"}
OCCASION_TITLES = {"interview": "Job interview", "pitch": "Pitch", "presentation": "Presentation",
                   "speech": "Speech or toast", "debate": "Debate"}
MAX_UPLOAD_MB = 50  # a take's audio is ~2.4 MB for 10 minutes (the host caps requests at 4.5 MB)
MAX_VISION_SAMPLES = 10_000  # 5 a second for 10 minutes is 3,000
MAX_FILE_MB = 20
# ElevenLabs bills per minute, so voice has a budget. Over it, live mode uses the browser voice.
VOICE_MAX_MINUTES = 10                                                           # one take
VOICE_USER_DAILY = float(os.getenv("PODIUM_VOICE_MINUTES_PER_USER_DAY", "30"))   # per person, last 24 h
VOICE_MONTHLY = float(os.getenv("PODIUM_VOICE_MINUTES_PER_MONTH", "300"))        # everyone, last 30 days


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # A setup problem (say, the database is unreachable) shouldn't stop the server from starting:
    # it's logged here, and GET /api/health reports it.
    try:
        storage.init_db()
        from preprocessing.transcribe import warm_up
        threading.Thread(target=warm_up, name="whisper-warm-up", daemon=True).start()
        if n := storage.fail_interrupted_takes():
            log.warning("%d take(s) were mid-analysis when the server stopped; marked as failed.", n)
        if not auth_enabled():
            log.warning("SUPABASE_URL is not set: login is OFF and everyone shares the demo account.")
        days = int(os.getenv("PODIUM_VIDEO_RETENTION_DAYS", "30"))
        for take in storage.expire_videos(days):
            video_store.delete(take["id"], take["playback_key"])
    except Exception:
        log.exception("startup problem")
    yield


app = FastAPI(title="Podium", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o.strip() for o in os.getenv("PODIUM_CORS_ORIGIN", "http://localhost:5173").split(",")],
    allow_methods=["*"], allow_headers=["*"],
)


@app.middleware("http")
async def per_ip_limit(request: Request, call_next):
    if request.url.path.startswith("/api/") and request.url.path != "/api/health":
        try:
            limiter.hit("ip", f"ip:{client_ip(request)}")
        except RateLimited as exc:
            return JSONResponse({"detail": str(exc)}, status_code=429,
                                headers={"Retry-After": str(exc.retry_after)})
    return await call_next(request)


# --- ownership helpers --------------------------------------------------------

def owned_rehearsal(rid: int, user: User) -> dict:
    r = storage.get_rehearsal(rid)
    if not r or r["user_id"] != user.id:  # someone else's looks the same as missing
        raise HTTPException(404, "Rehearsal not found")
    return r


def owned_take(tid: int, user: User) -> dict:
    take = storage.get_take(tid)
    if not take:
        raise HTTPException(404, "Take not found")
    owned_rehearsal(take["rehearsal_id"], user)
    return take


@app.get("/api/health")
def health():
    """What's set up, and anything that isn't (no secrets in here: names and states only)."""
    problems = []
    database = "supabase" if storage.using_postgres() else "local file"
    if os.getenv("VERCEL") and database != "supabase":
        problems.append("SUPABASE_DB_URL isn't set, so nothing is saved for long on Vercel.")
    try:
        storage.get_user(storage.DEMO_USER)
    except Exception as exc:  # just the error type: the message can contain the database link
        problems.append(f"Can't reach the database ({type(exc).__name__}). Check SUPABASE_DB_URL.")
    if os.getenv("VERCEL") and not auth_enabled():
        problems.append("NEXT_PUBLIC_SUPABASE_URL isn't set, so login is off.")
    return {"ok": not problems, "oli": bool(os.getenv("OPENAI_API_KEY")), "voice": voice.enabled(),
            "auth": auth_enabled(), "database": database, "problems": problems}


@app.get("/api/me")
def me(user: User = Depends(current_user)):
    row = storage.get_user(user.id) or {}
    return {"id": user.id, "email": user.email, "name": row.get("name"), "auth": auth_enabled()}


class MeIn(BaseModel):
    name: str | None = Field(None, max_length=60)


@app.patch("/api/me")
def update_me(body: MeIn, user: User = Depends(current_user)):
    """Settings: the name shown in the sidebar."""
    name = " ".join((body.name or "").split()) or None  # tidy spaces; blank clears it
    storage.set_user_name(user.id, name)
    return me(user)


@app.delete("/api/me")
def delete_me(user: User = Depends(current_user)):
    """Privacy: delete the account and everything in it (rehearsals, takes, videos, feedback)."""
    for take in storage.delete_user(user.id):
        video_store.delete(take["id"], take["playback_key"])
    login_removed = False
    service_key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    if user.auth_id and service_key:
        try:
            httpx.delete(f"{supabase_url()}/auth/v1/admin/users/{user.auth_id}", timeout=15,
                         headers={"apikey": service_key, "Authorization": f"Bearer {service_key}"}).raise_for_status()
            login_removed = True
        except httpx.HTTPError as exc:
            log.warning("couldn't delete Supabase login for user %s: %s", user.id, exc)
    return {"deleted": True, "login_removed": login_removed}


# --- rehearsals ---------------------------------------------------------------

class RehearsalIn(BaseModel):
    occasion: str
    mode: str = "record"
    title: str | None = Field(None, max_length=120)
    details: str | None = Field(None, max_length=5000)
    audience: str | None = Field(None, max_length=80)
    time_limit: int | None = Field(None, ge=1, le=10, description="minutes (sessions are capped at 10)")


@app.post("/api/rehearsals")
def create_rehearsal(body: RehearsalIn, user: User = Depends(limit("rehearsal"))):
    if body.occasion not in OCCASIONS:
        raise HTTPException(400, f"occasion must be one of {sorted(OCCASIONS)}")
    if body.mode not in MODES:
        raise HTTPException(400, f"mode must be one of {sorted(MODES)}")
    title = body.title or _title_from(body.details) or OCCASION_TITLES[body.occasion]
    return storage.create_rehearsal(title, body.occasion, body.mode, body.time_limit, body.audience,
                                    body.details, user_id=user.id)


def _title_from(details: str | None) -> str | None:
    if not details or not details.strip():
        return None
    first = details.strip().split("\n")[0]
    return first if len(first) <= 60 else first[:57].rsplit(" ", 1)[0] + "..."


@app.get("/api/rehearsals")
def list_rehearsals(user: User = Depends(current_user)):
    return storage.list_rehearsals(user.id)


@app.get("/api/rehearsals/{rid}")
def get_rehearsal(rid: int, user: User = Depends(current_user)):
    r = owned_rehearsal(rid, user)
    r["files"] = [{"id": f["id"], "filename": f["filename"], "kind": f["kind"], "chars": len(f["extracted_text"] or "")}
                  for f in storage.list_files(rid)]
    r["takes"] = [{k: v for k, v in t.items() if k != "metrics"} for t in storage.list_takes(rid)]
    return r


@app.delete("/api/rehearsals/{rid}")
def delete_rehearsal(rid: int, user: User = Depends(current_user)):
    """Privacy: delete a rehearsal, its videos, and everything computed from them."""
    owned_rehearsal(rid, user)
    for take in storage.delete_rehearsal(rid):
        video_store.delete(take["id"], take["playback_key"])
    return {"deleted": rid}


@app.post("/api/rehearsals/{rid}/files")
async def upload_files(rid: int, files: list[UploadFile] = File(...), user: User = Depends(limit("files"))):
    owned_rehearsal(rid, user)
    # Read every file first, so one bad file doesn't leave the others half saved.
    extracted = []
    for f in files:
        data = await f.read(MAX_FILE_MB * 1024 * 1024 + 1)
        if len(data) > MAX_FILE_MB * 1024 * 1024:
            raise HTTPException(413, f"{f.filename} is over {MAX_FILE_MB} MB.")
        try:
            text = extract_text(f.filename, data)
        except UnsupportedFile as exc:
            raise HTTPException(400, str(exc))
        except Exception:
            log.exception("couldn't read %s", f.filename)
            raise HTTPException(400, f"Couldn't read {f.filename}. It may be damaged or password protected.")
        if not text.strip():
            raise HTTPException(400, f"{f.filename} has no text Oli can read (a scanned PDF?). Try a text or Word version.")
        extracted.append((f.filename, text))
    return [storage.add_file(rid, name, guess_kind(name, text), text) for name, text in extracted]


@app.get("/api/rehearsals/{rid}/progress")
def progress(rid: int, user: User = Depends(current_user)):
    owned_rehearsal(rid, user)
    return [{"take": t["number"], "take_id": t["id"], "score": t["score"],
             **((t["metrics"] or {}).get("summary") or {})}
            for t in storage.list_takes(rid) if t["status"] == "done"]


# --- takes --------------------------------------------------------------------

class TakeIn(BaseModel):
    mode: str | None = None


@app.post("/api/rehearsals/{rid}/takes")
def create_take(rid: int, body: TakeIn | None = None, user: User = Depends(limit("take"))):
    r = owned_rehearsal(rid, user)
    mode = (body.mode if body and body.mode else None) or r["mode"]
    if mode not in MODES:
        raise HTTPException(400, f"mode must be one of {sorted(MODES)}")
    return storage.create_take(rid, mode)


@app.post("/api/takes/{tid}/upload")
async def upload_take(tid: int, file: UploadFile = File(...), vision: str | None = Form(None),
                      user: User = Depends(limit("upload"))):
    """The take's audio plus the body language measured in the browser during it (JSON list of
    samples, see analyzers/vision.py summarize_samples). Analysis runs before this returns: hosted
    servers stop working once they've answered, so it can't run in the background."""
    take = owned_take(tid, user)
    if take["status"] in ("processing", "done"):
        raise HTTPException(409, "This take was already uploaded. Start a new take to try again.")
    if storage.processing_count(user.id) >= MAX_PROCESSING_PER_USER:
        raise HTTPException(429, "Oli is still working on your other takes. Try again when one finishes.")
    ext = Path(file.filename or "").suffix.lower()
    ext = ext if ext in {".webm", ".mp4", ".mov", ".m4a", ".mp3", ".wav", ".ogg", ".mkv"} else ".webm"
    samples = None
    if vision:
        try:
            samples = json.loads(vision)
            assert isinstance(samples, list) and len(samples) <= MAX_VISION_SAMPLES
            assert all(isinstance(s, dict) and isinstance(s.get("t"), (int, float)) for s in samples)
        except (ValueError, AssertionError):
            raise HTTPException(400, "The camera measurements didn't come through. Try recording again.")
    path = take_dir(tid) / f"raw{ext}"
    size = 0
    with open(path, "wb") as out:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > MAX_UPLOAD_MB << 20:
                out.close()
                path.unlink(missing_ok=True)
                raise HTTPException(413, f"Recordings can be up to {MAX_UPLOAD_MB} MB.")
            out.write(chunk)
    if samples is not None:
        (take_dir(tid) / "vision.json").write_text(json.dumps(samples), encoding="utf-8")
    storage.update_take(tid, video_path=str(path), status="processing", step="queued", error=None)
    ends = [t["end"] for t in storage.list_turns(tid) if t["end"] is not None]
    if ends:  # a voice take books 10 minutes up front; charge only what it really ran
        storage.settle_voice_usage(tid, round(max(ends) / 60, 2))
    await run_in_threadpool(run_take, tid)
    done = storage.get_take(tid)
    return {"id": tid, "status": done["status"] if done else "deleted"}


@app.get("/api/takes/{tid}")
def get_take(tid: int, user: User = Depends(current_user)):
    take = owned_take(tid, user)
    for private in ("metrics", "video_path", "playback_key"):
        take.pop(private, None)
    return take


@app.get("/api/takes/{tid}/facts")
def take_facts(tid: int, ids: str = Query("", description="comma separated fact ids"),
               user: User = Depends(current_user)):
    """'Why this feedback?': the facts behind a diagnosis."""
    owned_take(tid, user)
    wanted = [int(i) for i in ids.split(",") if i.strip().isdigit()]
    return storage.get_facts(tid, wanted or None)


def _playback_file(take: dict) -> Path:
    path = video_store.local_copy(take["id"], take.get("playback_key"))
    if not path:
        raise HTTPException(404, "Recordings aren't kept, so there's nothing to play back.")
    return path


@app.get("/api/takes/{tid}/video")
def take_video(tid: int, user: User = Depends(limit("media"))):
    path = _playback_file(owned_take(tid, user))
    return FileResponse(path, media_type="video/mp4" if path.suffix == ".mp4" else "audio/mp4")


@app.get("/api/takes/{tid}/clip")
def take_clip(tid: int, start: float = Query(..., ge=0), end: float = Query(..., gt=0),
              user: User = Depends(limit("media"))):
    if end <= start or end - start > 120:
        raise HTTPException(400, "A clip must be between 0 and 120 seconds long.")
    source = _playback_file(owned_take(tid, user))
    clips = take_dir(tid) / "clips"
    clips.mkdir(exist_ok=True)
    out = clips / f"{start:.2f}-{end:.2f}{source.suffix}"
    if not out.exists():
        # Re-encode (clips are short) so the cut lands exactly on the moment, not the nearest keyframe.
        # Write to a temp name first so a failed or concurrent encode never leaves a broken cached clip.
        video = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "28"] if source.suffix == ".mp4" else ["-vn"]
        tmp = out.with_name(f"{out.stem}.{uuid.uuid4().hex[:8]}.part{out.suffix}")
        try:
            run_ffmpeg(["-ss", f"{start:.2f}", "-i", str(source), "-t", f"{end - start:.2f}",
                        *video, "-c:a", "aac", "-movflags", "+faststart", "-f", source.suffix.lstrip(".").replace("m4a", "mp4"), str(tmp)])
            os.replace(tmp, out)
        except Exception:
            tmp.unlink(missing_ok=True)
            log.exception("clip %s %s-%s failed", tid, start, end)
            raise HTTPException(404, "This clip isn't available.")
    return FileResponse(out, media_type="video/mp4" if out.suffix == ".mp4" else "audio/mp4")


@app.get("/api/takes/{tid}/voice-session")
def voice_session(tid: int, user: User = Depends(limit("voice"))):
    """Start Oli's voice for a live take: a one-time ElevenLabs link plus this rehearsal's prompt."""
    if not voice.enabled():
        raise HTTPException(501, "ElevenLabs isn't set up, so live mode uses the text-to-speech fallback.")
    take = owned_take(tid, user)
    if take["status"] != "recording":
        raise HTTPException(409, "This take has already been recorded.")
    if storage.voice_minutes(86400, user.id) + VOICE_MAX_MINUTES > VOICE_USER_DAILY:
        raise HTTPException(429, "You've used today's minutes with Oli's real voice")
    if storage.voice_minutes(30 * 86400) + VOICE_MAX_MINUTES > VOICE_MONTHLY:
        raise HTTPException(429, "Oli's real voice is at its limit for this month")
    rehearsal = storage.get_rehearsal(take["rehearsal_id"])
    files = storage.list_files(rehearsal["id"])
    try:
        url = voice.signed_url()
    except voice.VoiceUnavailable as exc:
        log.warning("voice session for take %s: %s", tid, exc)
        raise HTTPException(502, str(exc))
    storage.start_voice_usage(user.id, tid, VOICE_MAX_MINUTES)
    return {
        "signed_url": url,
        "prompt": voice.prompt(rehearsal, files, question_budget(rehearsal)),
        "first_message": voice.first_message(rehearsal),
        "max_seconds": VOICE_MAX_MINUTES * 60,
    }


class TurnIn(BaseModel):
    speaker: str = Field(..., pattern="^(oli|user)$")
    text: str = Field(..., max_length=5000)
    start: float | None = Field(None, ge=0, le=900)
    end: float | None = Field(None, ge=0, le=900)


MAX_TURNS = 200


@app.post("/api/takes/{tid}/turns")
def add_turn(tid: int, body: TurnIn, user: User = Depends(current_user)):
    """One finished line of a voice conversation, with when it was said (seconds into the take)."""
    take = owned_take(tid, user)
    if take["status"] != "recording":
        raise HTTPException(409, "This take has already been recorded.")
    if len(storage.list_turns(tid)) >= MAX_TURNS:
        raise HTTPException(429, "That's a lot of conversation for one take.")
    return {"id": storage.add_turn(tid, body.speaker, body.text.strip(), body.start, body.end)}


@app.websocket("/api/takes/{tid}/live")
async def live(ws: WebSocket, tid: int):
    await live_session(ws, tid)


# Serve the built frontend (npm run build) from the same server, if it exists.
# Asset files are served as-is; any other path gets index.html so React Router
# can handle deep links like /practice/takes/12.
_dist = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if _dist.exists():
    app.mount("/assets", StaticFiles(directory=_dist / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        if path.startswith("api/"):
            raise HTTPException(404, "Not found")
        file = (_dist / path).resolve()
        if path and file.is_file() and _dist.resolve() in file.parents:
            return FileResponse(file)
        return FileResponse(_dist / "index.html")
