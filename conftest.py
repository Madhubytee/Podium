import pytest


@pytest.fixture(autouse=True)
def never_the_real_database(monkeypatch):
    """Whatever .env says, tests never touch the Supabase database: storage falls back to SQLite."""
    monkeypatch.setenv("SUPABASE_DB_URL", "")
    monkeypatch.setenv("DATABASE_URL", "")
