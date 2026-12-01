import importlib

import pytest

import api  # noqa: F401  loads .env first, so the fixture below wins over it


@pytest.fixture(autouse=True)
def no_real_login(monkeypatch):
    """Tests run with login off, whatever the developer's .env says (tests that need it turn it on)."""
    # Also never the real database: tests use a throwaway SQLite file.
    for name in ("SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "PODIUM_TRUSTED_PROXIES", "SUPABASE_DB_URL", "DATABASE_URL"):
        monkeypatch.setenv(name, "")


@pytest.fixture(autouse=True)
def no_network_warmup(monkeypatch):
    """Live sessions pre-open the OpenAI connection; tests shouldn't touch the network."""
    monkeypatch.setattr("api.oli.warm", lambda: None)


@pytest.fixture(autouse=True)
def no_model_warmup(monkeypatch):
    """The server preloads Whisper at startup; tests use a fake transcript instead."""
    # By module object: the package re-exports a function named `transcribe`, which a dotted path would hit.
    module = importlib.import_module("preprocessing.transcribe")
    monkeypatch.setattr(module, "warm_up", lambda: None)
