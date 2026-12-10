"""Configuration, all env-driven so the proxy can be reconfigured without edits."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DEFAULT_UPSTREAM = "https://api.anthropic.com"
# Where Codex sends ChatGPT-plan traffic. Codex appends `/codex/...` to its
# provider base URL, so `/codex/responses` arriving here forwards to
# `<this>/codex/responses`.
DEFAULT_CODEX_UPSTREAM = "https://chatgpt.com/backend-api"
DEFAULT_DEEPSEEK_ANTHROPIC_UPSTREAM = "https://api.deepseek.com/anthropic"
DEFAULT_DEEPSEEK_UPSTREAM = "https://api.deepseek.com"

# Ollama's real port; 4700 is the local usage dashboard that proxies to it.
OLLAMA_PORTS = ("http://localhost:4700", "http://localhost:11434")


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw)
    except ValueError:
        return default


@dataclass
class Settings:
    """Runtime settings.

    ``mode`` controls runtime behavior:
      prune   - filter oversized tool results in the final user turn.
      shadow  - never modify a request; only measure.
    """

    mode: str = "prune"
    upstream: str = DEFAULT_UPSTREAM
    codex_upstream: str = DEFAULT_CODEX_UPSTREAM
    deepseek_anthropic_upstream: str = DEFAULT_DEEPSEEK_ANTHROPIC_UPSTREAM
    deepseek_upstream: str = DEFAULT_DEEPSEEK_UPSTREAM
    deepseek_mode: str = "prune"
    deepseek_min_block_chars: int = 4000
    host: str = "127.0.0.1"
    port: int = 4711

    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("SMARTCONTEXT_DATA_DIR", Path.home() / ".smartcontext")))

    # Minimum block size to consider for filtering. Set to 0 for no floor.
    min_block_chars: int = 0
    # Target size for the kept portion of a filtered block.
    keep_budget_chars: int = 1500
    chunk_chars: int = 900

    local_model: str = "gemma4:12b"
    # A model that spills into system RAM is slower but may judge better;
    # SMARTCONTEXT_LOCAL_TIMEOUT_S trades latency for that.
    local_timeout_s: float = 20.0
    local_num_ctx: int = 32768
    ollama_base: str | None = None

    # Admin API key (sk-ant-admin01-...) for the real Usage & Cost Admin API --
    # distinct from a regular API key. Optional: without it, the dashboard's
    # "actual billing" card just shows a setup hint instead of real numbers.
    admin_api_key: str | None = None

    upstream_timeout_s: float = 600.0

    # Off by default: writes every raw request payload to disk, unredacted.
    # Only for building fixtures to feed `smart-context sweep` offline.
    capture: bool = False

    # Off by default: trim oversized `tools` catalogs before forwarding.
    trim_tools: bool = False
    max_tools: int = 64
    trim_tools_retry_missing: bool = True

    # Which messages are eligible for filtering:
    #   "tail" -- only the newest user turn. Earlier bytes never change, so
    #             the upstream prefix stays cacheable (reads bill at 0.1x).
    #   "full" -- every message. Far more reduction, but rewriting an earlier
    #             message changes the prefix, turning downstream cache reads
    #             into writes (1.25x). Whether that trade wins depends on how
    #             much of the history is actually filterable -- watch
    #             `relative_input_cost` in `smart-context stats` to judge it.
    scan_scope: str = "tail"

    # Off by default: plain `text` blocks in a user turn are the user's own
    # prompt, pasted material, and client-injected instructions (CLAUDE.md,
    # system reminders). Letting the local model elide those can cut the very
    # task being asked. Tool results are the target; this widens it on purpose.
    filter_text_blocks: bool = False
    control_token: str | None = None
    max_request_bytes: int = 32 * 1024 * 1024
    extra_providers: tuple[dict[str, Any], ...] = ()

    @property
    def db_path(self) -> Path:
        return self.data_dir / "context.db"

    @property
    def captures_dir(self) -> Path:
        return self.data_dir / "captures"

    @classmethod
    def from_env(cls) -> "Settings":
        return cls(
            mode=os.environ.get("SMARTCONTEXT_MODE", "prune").strip().lower(),
            upstream=os.environ.get("SMARTCONTEXT_UPSTREAM", DEFAULT_UPSTREAM).rstrip("/"),
            codex_upstream=os.environ.get("SMARTCONTEXT_CODEX_UPSTREAM", DEFAULT_CODEX_UPSTREAM).rstrip("/"),
            deepseek_anthropic_upstream=os.environ.get(
                "SMARTCONTEXT_DEEPSEEK_ANTHROPIC_UPSTREAM", DEFAULT_DEEPSEEK_ANTHROPIC_UPSTREAM
            ).rstrip("/"),
            deepseek_upstream=os.environ.get(
                "SMARTCONTEXT_DEEPSEEK_UPSTREAM", DEFAULT_DEEPSEEK_UPSTREAM
            ).rstrip("/"),
            deepseek_mode=os.environ.get("SMARTCONTEXT_DEEPSEEK_MODE", "prune").strip().lower(),
            deepseek_min_block_chars=_env_int("SMARTCONTEXT_DEEPSEEK_MIN_BLOCK_CHARS", 4000),
            host=os.environ.get("SMARTCONTEXT_HOST", "127.0.0.1"),
            port=_env_int("SMARTCONTEXT_PORT", 4711),
            min_block_chars=_env_int("SMARTCONTEXT_MIN_BLOCK_CHARS", 0),
            keep_budget_chars=_env_int("SMARTCONTEXT_KEEP_BUDGET_CHARS", 1500),
            chunk_chars=_env_int("SMARTCONTEXT_CHUNK_CHARS", 900),
            local_model=os.environ.get("SMARTCONTEXT_LOCAL_MODEL", "gemma4:12b"),
            local_timeout_s=float(_env_int("SMARTCONTEXT_LOCAL_TIMEOUT_S", 20)),
            local_num_ctx=_env_int("SMARTCONTEXT_LOCAL_NUM_CTX", 32768),
            ollama_base=os.environ.get("SMARTCONTEXT_OLLAMA_BASE") or None,
            # Ecosystem-standard name as fallback, so a key already exported
            # for other Anthropic tooling (e.g. the cookbook examples) just works.
            admin_api_key=(
                os.environ.get("SMARTCONTEXT_ADMIN_API_KEY")
                or os.environ.get("ANTHROPIC_ADMIN_KEY")
                or None
            ),
            capture=_env_bool("SMARTCONTEXT_CAPTURE", False),
            trim_tools=_env_bool("SMARTCONTEXT_TRIM_TOOLS", False),
            max_tools=_env_int("SMARTCONTEXT_MAX_TOOLS", 64),
            trim_tools_retry_missing=_env_bool("SMARTCONTEXT_TRIM_TOOLS_RETRY_MISSING", True),
            scan_scope=os.environ.get("SMARTCONTEXT_SCAN_SCOPE", "tail").strip().lower(),
            filter_text_blocks=_env_bool("SMARTCONTEXT_FILTER_TEXT_BLOCKS", False),
            control_token=(os.environ.get("SMARTCONTEXT_CONTROL_TOKEN") or "").strip() or None,
            max_request_bytes=_env_int("SMARTCONTEXT_MAX_REQUEST_BYTES", 32 * 1024 * 1024),
            extra_providers=cls._parse_extra_providers(),
        )

    @staticmethod
    def _parse_extra_providers() -> tuple[dict[str, Any], ...]:
        from .providers.registry import parse_extra_providers_json

        return parse_extra_providers_json(os.environ.get("SMARTCONTEXT_EXTRA_PROVIDERS"))

    def validate(self) -> None:
        if self.mode not in {"shadow", "prune"}:
            raise ValueError(f"SMARTCONTEXT_MODE must be 'shadow' or 'prune', got {self.mode!r}")
        for name, url in (
            ("upstream", self.upstream),
            ("codex upstream", self.codex_upstream),
            ("deepseek upstream", self.deepseek_upstream),
            ("deepseek anthropic upstream", self.deepseek_anthropic_upstream),
        ):
            if url.rstrip("/").startswith(f"http://{self.host}:{self.port}"):
                raise ValueError(f"{name} points back at this proxy -- that would loop forever")
        if self.deepseek_mode not in {"inherit", "prune", "shadow"}:
            raise ValueError(
                f"SMARTCONTEXT_DEEPSEEK_MODE must be 'inherit', 'prune', or 'shadow', got {self.deepseek_mode!r}"
            )
        if self.deepseek_min_block_chars < 0:
            raise ValueError("SMARTCONTEXT_DEEPSEEK_MIN_BLOCK_CHARS must be >= 0")
        if self.max_tools < 1:
            raise ValueError("SMARTCONTEXT_MAX_TOOLS must be >= 1")
        if self.scan_scope not in {"tail", "full"}:
            raise ValueError(
                f"SMARTCONTEXT_SCAN_SCOPE must be 'tail' or 'full', got {self.scan_scope!r}"
            )
        if self.max_request_bytes < 1024:
            raise ValueError("SMARTCONTEXT_MAX_REQUEST_BYTES must be >= 1024")
        from .providers.registry import build_provider_registry

        build_provider_registry(self)
