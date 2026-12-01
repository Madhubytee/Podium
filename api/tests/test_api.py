import io
import json

import pytest
from fastapi.testclient import TestClient

from preprocessing.ffmpeg import run_ffmpeg

WORDS = "Um, so, hi everyone. Today I want to talk about, uh, our app. I think maybe it could, like, help. Thank you."


def fake_transcript(*_a, **_k):
    words, t = [], 0.5
    for token in WORDS.split():
        words.append({"text": token, "start": round(t, 2), "end": round(t + 0.3, 2), "conf": 0.95})
        t += 0.45 if not token.endswith(".") else 1.4
    return {"text": WORDS, "language": "en", "segments": [{"start": 0.5, "end": t, "text": WORDS}], "words": words}


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("PODIUM_STORAGE_DIR", str(tmp_path / "storage"))
    monkeypatch.setattr("preprocessing.pipeline.transcribe", fake_transcript)
    monkeypatch.setenv("PODIUM_VIDEO_STORE", "local")  # the playback tests below need a kept copy
    from api.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="module")
def recording(tmp_path_factory):
    path = tmp_path_factory.mktemp("media") / "take.webm"
    run_ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=12",
                "-f", "lavfi", "-i", "sine=frequency=180:duration=12",
                "-shortest", "-c:v", "libvpx", "-c:a", "libopus", str(path)])
    return path.read_bytes()


def make_docx(text: str) -> bytes:
    import docx

    d = docx.Document()
    d.add_paragraph(text)
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def test_full_record_flow(client, recording):
    r = client.post("/api/rehearsals", json={"occasion": "pitch", "mode": "record", "time_limit": 1,
                                              "details": "Seed pitch for our study app"}).json()
    assert r["title"] == "Seed pitch for our study app"

    files = client.post(f"/api/rehearsals/{r['id']}/files",
                        files=[("files", ("my_script.docx", make_docx("We help students find notes."), "application/octet-stream"))])
    assert files.status_code == 200 and files.json()[0]["kind"] == "script"

    take = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    assert take["number"] == 1 and take["status"] == "recording"

    up = client.post(f"/api/takes/{take['id']}/upload", files={"file": ("take.webm", recording, "video/webm")})
    assert up.status_code == 200

    done = client.get(f"/api/takes/{take['id']}").json()  # TestClient runs the background job before returning
    assert done["status"] == "done", done["error"]
    report = done["report"]
    assert 0 <= report["score"] <= 100
    keys = [d["key"] for d in report["focus"] + report["secondary"]]
    assert "no_call_to_action" in keys and "filler_heavy" in keys
    assert any("filler" in w["tags"] for w in report["transcript"])

    filler = next(d for d in report["focus"] + report["secondary"] if d["key"] == "filler_heavy")
    facts = client.get(f"/api/takes/{take['id']}/facts", params={"ids": ",".join(map(str, filler["fact_ids"]))}).json()
    assert {f["name"] for f in facts} >= {"filler_per_min", "filler"}

    moment = filler["moments"][0]
    clip = client.get(f"/api/takes/{take['id']}/clip", params={"start": moment["start"], "end": moment["end"]})
    assert clip.status_code == 200 and clip.headers["content-type"] == "video/mp4"
    assert client.get(f"/api/takes/{take['id']}/video").status_code == 200

    again = client.post(f"/api/takes/{take['id']}/upload", files={"file": ("take.webm", recording, "video/webm")})
    assert again.status_code == 409

    take2 = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    client.post(f"/api/takes/{take2['id']}/upload", files={"file": ("take.webm", recording, "video/webm")})
    second = client.get(f"/api/takes/{take2['id']}").json()["report"]
    assert second["progress"]["previous_take"] == 1

    prog = client.get(f"/api/rehearsals/{r['id']}/progress").json()
    assert [p["take"] for p in prog] == [1, 2]

    sidebar = client.get("/api/rehearsals").json()
    assert sidebar[0]["take_count"] == 2 and sidebar[0]["last_score"] == second["score"]

    assert client.delete(f"/api/rehearsals/{r['id']}").status_code == 200
    assert client.get(f"/api/rehearsals/{r['id']}").status_code == 404


def test_validation(client):
    assert client.post("/api/rehearsals", json={"occasion": "karaoke"}).status_code == 400
    r = client.post("/api/rehearsals", json={"occasion": "debate", "mode": "live"}).json()
    bad = client.post(f"/api/rehearsals/{r['id']}/files", files=[("files", ("a.exe", b"x", "application/octet-stream"))])
    assert bad.status_code == 400
    assert client.get("/api/takes/999").status_code == 404


def test_live_websocket(client, monkeypatch):
    lines = iter([("Nice. What was your biggest win?", False),
                  ("Thanks, that's the interview. Great chatting!", True)])
    monkeypatch.setattr("api.oli.next_line", lambda *a, **k: next(lines))
    monkeypatch.setattr("api.oli.hint", lambda *a, **k: "Mention a result with a number.")

    r = client.post("/api/rehearsals", json={"occasion": "interview", "mode": "live"}).json()
    take = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    with client.websocket_connect(f"/api/takes/{take['id']}/live") as ws:
        ws.send_json({"type": "start"})
        first = ws.receive_json()
        assert first["type"] == "oli" and first["text"].startswith("Hi")
        ws.send_json({"type": "oli_spoken", "turn_id": first["turn_id"], "start": 0.0, "end": 2.5})
        ws.send_json({"type": "hint"})
        assert ws.receive_json() == {"type": "hint", "text": "Mention a result with a number."}
        ws.send_json({"type": "answer_done", "start": 3.0, "end": 20.0, "draft": "I study computer science."})
        # Oli replies from the draft right away; no transcript update when Whisper agrees (short clip here).
        assert ws.receive_json()["text"].startswith("Nice")
        ws.send_json({"type": "end"})
        assert ws.receive_json()["final"] is True

    from feedback import storage
    turns = storage.list_turns(take["id"])
    assert [t["speaker"] for t in turns] == ["oli", "user", "oli", "oli"]
    assert (turns[0]["start"], turns[0]["end"]) == (0.0, 2.5)


def test_voice_session_and_turns(client, monkeypatch):
    from api import voice

    r = client.post("/api/rehearsals", json={"occasion": "pitch", "mode": "live", "time_limit": 5}).json()
    take = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()

    # Not configured: 501 tells the browser to use the fallback voice.
    monkeypatch.delenv("ELEVENLABS_API_KEY", raising=False)
    assert client.get(f"/api/takes/{take['id']}/voice-session").status_code == 501

    monkeypatch.setenv("ELEVENLABS_API_KEY", "test")
    monkeypatch.setenv("ELEVENLABS_AGENT_ID", "agent")
    monkeypatch.setattr(voice, "signed_url", lambda: "wss://example.test/signed")
    s = client.get(f"/api/takes/{take['id']}/voice-session").json()
    assert s["signed_url"] == "wss://example.test/signed" and s["max_seconds"] == 600
    assert "investor" in s["prompt"] and "[END]" not in s["prompt"] and "end the call" in s["prompt"]
    assert s["first_message"].startswith("Hi, I'm Oli")

    assert client.post(f"/api/takes/{take['id']}/turns",
                       json={"speaker": "oli", "text": "Go ahead.", "start": 0.5, "end": 2.0}).status_code == 200
    assert client.post(f"/api/takes/{take['id']}/turns",
                       json={"speaker": "user", "text": "We help people speak.", "start": 2.1, "end": 6.0}).status_code == 200
    assert client.post(f"/api/takes/{take['id']}/turns", json={"speaker": "bot", "text": "x"}).status_code == 422

    from feedback import storage
    turns = storage.list_turns(take["id"])
    assert [(t["speaker"], t["start"]) for t in turns] == [("oli", 0.5), ("user", 2.1)]


def test_voice_budget_falls_back(client, monkeypatch):
    from api import voice
    monkeypatch.setenv("ELEVENLABS_API_KEY", "test")
    monkeypatch.setenv("ELEVENLABS_AGENT_ID", "agent")
    monkeypatch.setattr(voice, "signed_url", lambda: "wss://example.test/signed")
    monkeypatch.setattr("api.main.VOICE_USER_DAILY", 20)  # room for two 10 minute takes

    r = client.post("/api/rehearsals", json={"occasion": "interview", "mode": "live"}).json()
    takes = [client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json() for _ in range(3)]
    assert client.get(f"/api/takes/{takes[0]['id']}/voice-session").status_code == 200
    assert client.get(f"/api/takes/{takes[0]['id']}/voice-session").status_code == 200  # a retry books nothing new
    assert client.get(f"/api/takes/{takes[1]['id']}/voice-session").status_code == 200
    over = client.get(f"/api/takes/{takes[2]['id']}/voice-session")
    assert over.status_code == 429 and "today" in over.json()["detail"]


def test_delete_account(client):
    r = client.post("/api/rehearsals", json={"occasion": "pitch"}).json()
    client.post(f"/api/rehearsals/{r['id']}/takes", json={})
    assert client.delete("/api/me").json()["deleted"] is True
    assert client.get("/api/rehearsals").json() == []


def test_forwarded_for_only_trusted_behind_proxy(monkeypatch):
    from types import SimpleNamespace
    from api.ratelimit import client_ip
    req = SimpleNamespace(headers={"x-forwarded-for": "6.6.6.6, 1.2.3.4"}, client=SimpleNamespace(host="10.0.0.1"))
    monkeypatch.delenv("PODIUM_TRUSTED_PROXIES", raising=False)
    assert client_ip(req) == "10.0.0.1"  # a made-up header can't pick your IP
    monkeypatch.setenv("PODIUM_TRUSTED_PROXIES", "1")
    assert client_ip(req) == "1.2.3.4"   # the address our one proxy saw, not the client's claim


def test_take_deleted_mid_analysis_leaves_no_files(client, recording, monkeypatch):
    from api import pipeline
    from api.video_store import take_dir
    from feedback import storage
    r = client.post("/api/rehearsals", json={"occasion": "pitch"}).json()
    take = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    real = pipeline.analyze

    def analyze_then_delete(*a, **k):
        out = real(*a, **k)
        storage.delete_rehearsal(r["id"])  # the user deletes it while Oli is still working
        return out
    monkeypatch.setattr(pipeline, "analyze", analyze_then_delete)
    client.post(f"/api/takes/{take['id']}/upload", files={"file": ("take.webm", recording, "video/webm")})
    assert storage.get_take(take["id"]) is None
    assert not (take_dir(take["id"]).parent / str(take["id"])).exists() or not any(take_dir(take["id"]).iterdir())


def test_name_setting(client):
    assert client.patch("/api/me", json={"name": "  Madhu   Boddu "}).json()["name"] == "Madhu Boddu"
    assert client.get("/api/me").json()["name"] == "Madhu Boddu"
    assert client.patch("/api/me", json={"name": ""}).json()["name"] is None  # blank clears it
    assert client.patch("/api/me", json={"name": "x" * 61}).status_code == 422


def test_audio_upload_with_browser_body_language(client, recording, monkeypatch):
    """The normal path now: audio only, plus body language samples measured in the browser."""
    monkeypatch.setenv("PODIUM_VIDEO_STORE", "none")
    from api.video_store import take_dir
    r = client.post("/api/rehearsals", json={"occasion": "presentation", "mode": "record"}).json()
    take = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    # 12 s at 5 a second: looking at the camera except a 4 s stretch looking away.
    samples = [{"t": i / 5, "f": 1, "l": int(not 10 <= i < 30), "d": 0, "s": 0, "a": 1, "m": int(i % 2 == 0), "x": 0.5}
               for i in range(60)]
    up = client.post(f"/api/takes/{take['id']}/upload",
                     files={"file": ("take.webm", recording, "audio/webm")}, data={"vision": json.dumps(samples)})
    assert up.status_code == 200 and up.json()["status"] == "done"
    facts = client.get(f"/api/takes/{take['id']}/facts").json()
    named = {f["name"]: f["value"] for f in facts}
    assert named["camera_on"] is True and round(named["eye_contact_pct"]) == 67
    assert any(f["name"] == "looking_away" for f in facts)
    assert client.get(f"/api/takes/{take['id']}/video").status_code == 404  # nothing kept
    assert not take_dir(take["id"]).exists() or not any(take_dir(take["id"]).iterdir())

    bad = client.post(f"/api/rehearsals/{r['id']}/takes", json={}).json()
    assert client.post(f"/api/takes/{bad['id']}/upload", files={"file": ("t.webm", recording, "audio/webm")},
                       data={"vision": "not json"}).status_code == 400


def test_upload_mode_is_gone(client):
    assert client.post("/api/rehearsals", json={"occasion": "pitch", "mode": "upload"}).status_code == 400
