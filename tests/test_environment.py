"""
Tests for agent/environment.py config loading and the Dynatrace webhook secret.

Dynatrace settings are optional: without them the agent runs in demo mode, and
an empty webhook secret must make the webhook endpoint reject every request.
"""
from __future__ import annotations

import hashlib
import hmac
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).parent.parent
AGENT_DIR = REPO_ROOT / "agent"
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

DT_VARS = ("DT_TENANT_URL", "DT_API_TOKEN", "DT_MCP_SERVER_URL", "DT_WEBHOOK_SECRET")


@pytest.fixture
def fresh_env(monkeypatch):
    """A clean Environment singleton with GCP set and every Dynatrace variable unset."""
    from environment import Environment

    for name in DT_VARS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("GCP_PROJECT_ID", "test-project")
    monkeypatch.setattr(Environment, "_instance", None)
    monkeypatch.setattr(Environment, "_config", None)
    return Environment


@pytest.mark.parametrize("env_name", ["dev", "staging", "prod"])
def test_loads_without_any_dynatrace_settings(fresh_env, monkeypatch, env_name):
    monkeypatch.setenv("ENV", env_name)
    assert fresh_env.name() == env_name
    assert fresh_env.get("dynatrace.tenant_url") == ""
    assert fresh_env.get("dynatrace.api_token") == ""
    assert fresh_env.get("dynatrace.webhook_secret") == ""


def test_dev_defaults_mcp_server_to_localhost(fresh_env, monkeypatch):
    monkeypatch.setenv("ENV", "dev")
    assert fresh_env.get("dynatrace.mcp_server_url") == "http://localhost:3001"


def test_dynatrace_settings_are_used_when_set(fresh_env, monkeypatch):
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.setenv("DT_TENANT_URL", "https://abc123.live.dynatrace.com")
    monkeypatch.setenv("DT_API_TOKEN", "dt0c01.example")
    monkeypatch.setenv("DT_WEBHOOK_SECRET", "s3cret")
    assert fresh_env.get("dynatrace.tenant_url") == "https://abc123.live.dynatrace.com"
    assert fresh_env.get("dynatrace.api_token") == "dt0c01.example"
    assert fresh_env.get("dynatrace.webhook_secret") == "s3cret"


def test_required_settings_still_fail_loudly(fresh_env, monkeypatch):
    monkeypatch.setenv("ENV", "dev")
    monkeypatch.delenv("GCP_PROJECT_ID")
    with pytest.raises(RuntimeError, match="GCP_PROJECT_ID"):
        fresh_env.name()


@pytest.mark.parametrize("env_name", ["dev", "staging", "prod"])
def test_no_placeholder_webhook_secret(env_name):
    text = (REPO_ROOT / "config" / "environments" / f"{env_name}.yaml").read_text()
    assert "change-me" not in text


# ── Webhook signature validation ─────────────────────────────────────────────

def _sign(secret: str, body: bytes) -> str:
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


@pytest.fixture
def webhook(monkeypatch):
    """webhook_handler with Secret Manager unavailable, so DT_WEBHOOK_SECRET decides."""
    import webhook_handler

    def unavailable(name):
        raise RuntimeError("Secret Manager unavailable in tests")

    monkeypatch.setattr(webhook_handler.Secrets, "get", staticmethod(unavailable))
    return webhook_handler


def test_webhook_rejected_without_a_secret(webhook, monkeypatch):
    monkeypatch.delenv("DT_WEBHOOK_SECRET", raising=False)
    body = b'{"ProblemID": "P-1"}'
    # Even a request signed with an empty key, or a guessed placeholder, is refused.
    assert webhook.validate_signature(body, _sign("", body)) is False
    assert webhook.validate_signature(body, _sign("change-me", body)) is False


def test_webhook_accepted_with_correct_signature(webhook, monkeypatch):
    monkeypatch.setenv("DT_WEBHOOK_SECRET", "s3cret")
    body = b'{"ProblemID": "P-1"}'
    assert webhook.validate_signature(body, _sign("s3cret", body)) is True
    assert webhook.validate_signature(body, _sign("wrong", body)) is False
    assert webhook.validate_signature(body, "") is False
