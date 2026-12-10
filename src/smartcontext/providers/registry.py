"""Declarative provider registry, upstream routing, and SSRF validation."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote, urlsplit

if TYPE_CHECKING:
    from ..config import Settings

_PROVIDER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,39}$")
_ROUTE_PREFIX_RE = re.compile(r"^/[a-z0-9][a-z0-9_-]{0,39}$")
_RESERVED_PREFIXES = {"/_smartcontext", "/v1", "/codex", "/deepseek", "/dashboard"}
_ALLOWED_WIRE_FORMATS = {"anthropic", "openai_chat", "responses", "hook"}
_ALLOWED_MODES = {"inherit", "prune", "shadow"}
_ALLOWED_SCHEMES = {"http", "https"}


@dataclass(frozen=True)
class ProviderSpec:
    """Metadata and routing rules for one upstream AI vendor/provider."""

    id: str
    display_name: str
    wire_format: str
    route_prefixes: tuple[str, ...]
    default_upstream: str
    strip_prefix: bool = True
    model_prefixes: tuple[str, ...] = ()
    pricing_per_m: dict[str, float] = field(default_factory=dict)
    mode_override: str | None = None
    min_block_chars_override: int | None = None
    builtin: bool = True


def parse_extra_providers_json(raw: str | None) -> tuple[dict[str, Any], ...]:
    """Parse ``SMARTCONTEXT_EXTRA_PROVIDERS`` JSON array into raw dicts."""
    if not raw or not raw.strip():
        return ()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"SMARTCONTEXT_EXTRA_PROVIDERS must be valid JSON: {exc}") from exc
    if not isinstance(parsed, list):
        raise ValueError("SMARTCONTEXT_EXTRA_PROVIDERS must be a JSON array of objects")
    out: list[dict[str, Any]] = []
    for item in parsed:
        if not isinstance(item, dict):
            raise ValueError("each entry in SMARTCONTEXT_EXTRA_PROVIDERS must be an object")
        out.append(dict(item))
    return tuple(out)


def _is_loopback_proxy_url(url: str, *, proxy_host: str, proxy_port: int) -> bool:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    port = parts.port
    if port is None:
        port = 443 if parts.scheme == "https" else 80
    proxy_hosts = {"127.0.0.1", "localhost", "::1", proxy_host.lower()}
    return host in proxy_hosts and port == proxy_port


def validate_extra_provider_spec(
    entry: dict[str, Any], *, proxy_host: str, proxy_port: int
) -> ProviderSpec:
    """Validate and normalize one user-configured provider from ``SMARTCONTEXT_EXTRA_PROVIDERS``."""
    pid = str(entry.get("id") or "").strip().lower()
    if not _PROVIDER_ID_RE.fullmatch(pid):
        raise ValueError(f"invalid extra provider id: {pid!r}")

    display_name = str(entry.get("display_name") or pid.title()).strip()[:64] or pid.title()
    wire_format = str(entry.get("wire_format") or "openai_chat").strip().lower()
    if wire_format not in {"anthropic", "openai_chat"}:
        raise ValueError(
            f"extra provider {pid!r} wire_format must be 'anthropic' or 'openai_chat', got {wire_format!r}"
        )

    prefix = str(entry.get("prefix") or f"/{pid}").strip().rstrip("/")
    if not _ROUTE_PREFIX_RE.fullmatch(prefix) or prefix in _RESERVED_PREFIXES:
        raise ValueError(f"invalid extra provider prefix: {prefix!r}")

    upstream = str(entry.get("upstream") or "").strip().rstrip("/")
    parsed = urlsplit(upstream)
    if parsed.scheme not in _ALLOWED_SCHEMES or not parsed.netloc:
        raise ValueError(f"extra provider {pid!r} upstream must be an http(s) URL, got {upstream!r}")
    if _is_loopback_proxy_url(upstream, proxy_host=proxy_host, proxy_port=proxy_port):
        raise ValueError(f"extra provider {pid!r} upstream points back at this proxy -- that would loop")

    raw_mode = entry.get("mode")
    mode_override: str | None = None
    if raw_mode is not None and str(raw_mode).strip():
        mode_override = str(raw_mode).strip().lower()
        if mode_override not in _ALLOWED_MODES:
            raise ValueError(f"extra provider {pid!r} mode must be 'inherit', 'prune', or 'shadow'")

    raw_min = entry.get("min_block_chars")
    min_chars: int | None = None
    if raw_min is not None:
        if isinstance(raw_min, bool) or not isinstance(raw_min, int) or raw_min < 0:
            raise ValueError(f"extra provider {pid!r} min_block_chars must be an integer >= 0")
        min_chars = raw_min

    raw_prefixes = entry.get("model_prefixes")
    model_prefixes: tuple[str, ...]
    if isinstance(raw_prefixes, list):
        model_prefixes = tuple(
            str(m).strip().lower() for m in raw_prefixes if isinstance(m, str) and m.strip()
        )
    else:
        model_prefixes = (pid,)

    pricing: dict[str, float] = {}
    if entry.get("input_price_per_m") is not None:
        try:
            price = float(entry["input_price_per_m"])
        except (TypeError, ValueError) as exc:
            raise ValueError(f"extra provider {pid!r} input_price_per_m must be numeric") from exc
        if price < 0:
            raise ValueError(f"extra provider {pid!r} input_price_per_m must be >= 0")
        pricing[pid] = price

    return ProviderSpec(
        id=pid,
        display_name=display_name,
        wire_format=wire_format,
        route_prefixes=(prefix,),
        default_upstream=upstream,
        strip_prefix=True,
        model_prefixes=model_prefixes,
        pricing_per_m=pricing,
        mode_override=mode_override,
        min_block_chars_override=min_chars,
        builtin=False,
    )


def build_provider_registry(settings: "Settings") -> tuple[ProviderSpec, ...]:
    """Build the ordered registry of built-in and configured extra providers."""
    builtins: list[ProviderSpec] = [
        ProviderSpec(
            id="codex",
            display_name="Codex (ChatGPT)",
            wire_format="responses",
            route_prefixes=("/codex",),
            default_upstream=settings.codex_upstream,
            strip_prefix=False,
            model_prefixes=("gpt", "o1", "o3", "o4", "codex"),
            builtin=True,
        ),
        ProviderSpec(
            id="deepseek",
            display_name="DeepSeek (Anthropic API)",
            wire_format="anthropic",
            route_prefixes=("/deepseek/anthropic", "/deepseek/v1/messages"),
            default_upstream=settings.deepseek_anthropic_upstream,
            strip_prefix=True,
            model_prefixes=("deepseek",),
            pricing_per_m={
                "deepseek-v4-pro": 0.66,
                "deepseek-reasoner": 0.55,
                "deepseek-flash": 0.15,
                "deepseek": 0.27,
            },
            mode_override=settings.deepseek_mode,
            min_block_chars_override=settings.deepseek_min_block_chars,
            builtin=True,
        ),
        ProviderSpec(
            id="deepseek",
            display_name="DeepSeek (OpenAI API)",
            wire_format="openai_chat",
            route_prefixes=("/deepseek",),
            default_upstream=settings.deepseek_upstream,
            strip_prefix=True,
            model_prefixes=("deepseek",),
            mode_override=settings.deepseek_mode,
            min_block_chars_override=settings.deepseek_min_block_chars,
            builtin=True,
        ),
        ProviderSpec(
            id="antigravity",
            display_name="Antigravity",
            wire_format="hook",
            route_prefixes=("/_smartcontext/prune-text",),
            default_upstream="",
            strip_prefix=False,
            model_prefixes=("gemini", "antigravity"),
            builtin=True,
        ),
        ProviderSpec(
            id="claude",
            display_name="Claude (Anthropic)",
            wire_format="anthropic",
            route_prefixes=("/v1/messages",),
            default_upstream=settings.upstream,
            strip_prefix=False,
            model_prefixes=("claude", "opus", "sonnet", "haiku", "fable"),
            pricing_per_m={"opus": 5.00, "sonnet": 3.00, "haiku": 1.00, "fable": 10.00},
            builtin=True,
        ),
    ]

    seen_prefixes = {prefix for spec in builtins for prefix in spec.route_prefixes}
    seen_extra_ids: set[str] = set()
    extras: list[ProviderSpec] = []
    for raw in settings.extra_providers:
        spec = validate_extra_provider_spec(
            raw, proxy_host=settings.host, proxy_port=settings.port
        )
        if spec.id in seen_extra_ids:
            raise ValueError(f"duplicate extra provider id: {spec.id!r}")
        for p in spec.route_prefixes:
            if p in seen_prefixes:
                raise ValueError(f"extra provider prefix conflicts with existing route: {p!r}")
            seen_prefixes.add(p)
        seen_extra_ids.add(spec.id)
        extras.append(spec)

    # Extra providers precede built-in catch-all routing.
    return (*extras, *builtins)


def _validate_safe_subpath(path: str) -> None:
    """Reject SSRF-prone path constructs before joining onto an upstream base URL."""
    decoded = unquote(path)
    if (
        not path.startswith("/")
        or path.startswith("//")
        or "\\" in path
        or "\\" in decoded
        or "@" in path
        or "@" in decoded
        or "\x00" in decoded
    ):
        raise ValueError("invalid upstream path")
    for candidate in (path, decoded):
        for seg in candidate.split("/"):
            if seg == "..":
                raise ValueError("path traversal not allowed in upstream path")


def resolve_upstream_url(
    settings: "Settings",
    path: str,
    query: str = "",
    registry: tuple[ProviderSpec, ...] | None = None,
) -> tuple[str, ProviderSpec | None]:
    """Resolve an inbound request path to an upstream URL with SSRF guards."""
    _validate_safe_subpath(path)
    reg = registry if registry is not None else build_provider_registry(settings)

    # Special dual-prefix case for DeepSeek Anthropic messages vs /deepseek/anthropic/*:
    # `/deepseek/v1/messages` strips only `/deepseek` so upstream receives `/v1/messages`,
    # whereas `/deepseek/anthropic/v1/messages` strips `/deepseek/anthropic`.
    matched_spec: ProviderSpec | None = None
    base = settings.upstream
    subpath = path

    candidates: list[tuple[str, ProviderSpec, str]] = []
    for spec in reg:
        if not spec.default_upstream:
            continue
        for prefix in spec.route_prefixes:
            if not prefix or prefix == "/v1/messages":
                continue
            strip = "/deepseek" if prefix == "/deepseek/v1/messages" else (prefix if spec.strip_prefix else "")
            candidates.append((prefix, spec, strip))

    # Longest prefix wins so `/deepseek/anthropic` beats `/deepseek`.
    candidates.sort(key=lambda item: len(item[0]), reverse=True)
    for prefix, spec, strip in candidates:
        if path == prefix or path.startswith(prefix + "/"):
            matched_spec = spec
            base = spec.default_upstream
            subpath = (path[len(strip):] or "/") if strip else path
            break

    if matched_spec is None:
        matched_spec = next((s for s in reg if s.id == "claude"), None)
        base = settings.upstream
        subpath = path

    _validate_safe_subpath(subpath)
    url = f"{base.rstrip('/')}{subpath}"
    base_parts = urlsplit(base)
    url_parts = urlsplit(url)
    if url_parts.scheme not in _ALLOWED_SCHEMES or url_parts.netloc != base_parts.netloc:
        raise ValueError("resolved upstream URL does not match configured upstream origin")

    if query:
        url = f"{url}?{query}"
    return url, matched_spec


def detect_provider(
    model: str | None,
    note: str = "",
    registry: tuple[ProviderSpec, ...] | None = None,
) -> str:
    """Determine canonical provider id from request note tag or model name."""
    n = (note or "").strip().lower()
    if n:
        head = n.split("|", 1)[0].strip()
        if head in {"deepseek", "codex", "antigravity", "claude"}:
            return head
        if registry:
            for spec in registry:
                if head == spec.id:
                    return spec.id

    m = (model or "").strip().lower()
    if not m:
        return "claude"
    if m.startswith("deepseek"):
        return "deepseek"
    if m.startswith(("gpt", "codex")) or re.match(r"^o\d", m):
        return "codex"
    if m.startswith("gemini") or "antigravity" in m:
        return "antigravity"

    if registry:
        # Check custom providers and any newly added built-in ProviderSpecs alike,
        # leaving the catch-all "claude" spec for last.
        for spec in registry:
            if spec.id == "claude":
                continue
            for pfx in spec.model_prefixes:
                if pfx and pfx in m:
                    return spec.id
    return "claude"


def serialize_providers(
    settings: "Settings",
    registry: tuple[ProviderSpec, ...] | None = None,
) -> list[dict[str, Any]]:
    """Return non-secret summary of registered providers for discovery endpoints."""
    reg = registry if registry is not None else build_provider_registry(settings)
    items: list[dict[str, Any]] = []
    for spec in reg:
        effective_mode = (
            settings.mode
            if spec.mode_override in {None, "inherit"}
            else spec.mode_override
        )
        items.append(
            {
                "id": spec.id,
                "display_name": spec.display_name,
                "wire_format": spec.wire_format,
                "route_prefixes": list(spec.route_prefixes),
                "upstream": spec.default_upstream or None,
                "mode": effective_mode,
                "min_block_chars": (
                    spec.min_block_chars_override
                    if spec.min_block_chars_override is not None
                    else settings.min_block_chars
                ),
                "builtin": spec.builtin,
            }
        )
    return items
