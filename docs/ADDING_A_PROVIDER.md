# Adding a New Model or Brand (Provider)

Smart Context and LLM Usage Dash use centralized provider registries so you can add new AI vendors either **without touching code** (for proxy pruning + logging) or as a **first-class brand** in the dashboard.

---

## Option A: Zero-Code Custom Provider (Smart Context Proxy Only)

Any vendor that speaks the **OpenAI Chat Completions** (`/v1/chat/completions`) or **Anthropic Messages** (`/v1/messages`) protocol can be added purely via the `SMARTCONTEXT_EXTRA_PROVIDERS` environment variable:

```powershell
$env:SMARTCONTEXT_EXTRA_PROVIDERS = '[{"id":"xai","display_name":"xAI Grok","wire_format":"openai_chat","prefix":"/xai","upstream":"https://api.x.ai","model_prefixes":["grok"],"mode":"prune","min_block_chars":3000,"input_price_per_m":3.0}]'
```

### Supported Fields

| Field | Required | Description |
| --- | --- | --- |
| `id` | Yes | Lowercase identifier (`[a-z0-9_-]+`), e.g. `"xai"`, `"mistral"`. |
| `display_name` | No | Human-readable label shown by `GET /_smartcontext/providers`. |
| `wire_format` | No | `"openai_chat"` (default) or `"anthropic"`. |
| `prefix` | No | Route prefix (default `/{id}`), e.g. `"/xai"`. Exposes `/{prefix}/v1/chat/completions` (or `/v1/messages`). |
| `upstream` | Yes | Upstream `https://` or `http://` base URL (validated against loopback self-loops). |
| `model_prefixes` | No | List of lowercase substrings used to tag `provider` in telemetry. |
| `mode` | No | `"inherit"` (default), `"prune"`, or `"shadow"`. |
| `min_block_chars` | No | Per-provider pruning floor (`int >= 0`). |
| `input_price_per_m` | No | Base uncached input rate (USD per 1M tokens) for rough cost estimates. |

Verify active providers at runtime:

```powershell
curl.exe http://127.0.0.1:4711/_smartcontext/providers
```

---

## Option B: First-Class Brand Across Proxy & Dashboard

To give a new brand dedicated tiers, charts, or quota/balance panels across both Smart Context and LLM Usage Dash:

1. **Python proxy registry (`src/smartcontext/providers/registry.py`)**
   - Add a `ProviderSpec` entry in `build_provider_registry(settings)`.
   - Wire any new upstream env vars in `src/smartcontext/config.py` and matching pricing in `src/smartcontext/tokens.py`.
2. **Dashboard server registry (`dashboard/server/src/providers/registry.js`)**
   - Add the brand metadata (`id`, `label`, `usageSeries`, `wsEvent`, `rateLimitSeries`, `modelPatterns`) to `SERVER_PROVIDERS`.
   - If you poll a new upstream balance/limit endpoint or watch local transcripts, add a service under `dashboard/server/src/services/` and expose GET routes via `dashboard/server/src/routes/api.js` using `clampLimit(...)`.
3. **Dashboard client registry (`dashboard/client/src/lib/providers.js`)**
   - Add the brand entry (`id`, `label`, `tierKey`, `color`, `usageEndpoint`, `wsChannel`, `tiers`, `matchRecord`, `matchModel`, `savedWeight`, `actualWeight`) to `PROVIDERS`, plus `--tier-<id>` in `dashboard/client/src/index.css`.
   - `modelTiers.js`, `smartContext.js`, and the header brand subtitle in `App.jsx` pick up the new entry automatically.
4. **Optional dedicated panels (`dashboard/client/src/lib/panelMeta.js` & `panelRegistry.js`)**
   - Add panel metadata in `panelMeta.js`, attach your React component in `panelRegistry.js`, and add its ID to the next `LAYOUT_VERSION` migration list in `layoutDefaults.js` so existing saved layouts surface it cleanly.
5. **Run all test suites**:
   - Python: `uv run --no-sync pytest -q`
   - Server: `cd dashboard/server && npm test`
   - Client: `cd dashboard/client && npm test && npm run lint && npm run build`
