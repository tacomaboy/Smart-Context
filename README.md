# Smart Context

Smart Context makes your AI coding tools cheaper to run.

When Claude Code or Codex runs a command or reads a file, the whole output is sent
back to the AI on every later turn. Most of that output is noise. Smart Context sits
between your tool and the AI company. A small AI model on your own computer reads
each big output and removes the parts that don't matter for what you're doing. The
AI company then gets a shorter request, so you use less of your plan.

Nothing is lost. Everything it removes is kept on your computer, and the AI can ask
for it back.

It works with:

| Tool | Works? | How |
| --- | --- | --- |
| Claude Code in a terminal (`claude`) | Yes | Step 4 |
| Claude desktop app, Code tab | Yes | Step 5 |
| Codex (terminal and desktop app) | Yes | Step 6 |
| Anything else that talks to the Anthropic API (SDKs, scripts) | Yes | Step 4 |
| Plain chat in the Claude app or on claude.ai | No | Those don't use the API |
| Gemini | No | Not supported yet |

Tested on Windows 11. The steps show Windows (PowerShell) commands; macOS and Linux
notes are at the end.

---

## What you need

- **An NVIDIA GPU with 12 GB of memory or more** works best. A Mac with Apple
  Silicon works too. Without one, trimming still works, just slowly.
- **About 20 GB of free disk** for the local model.
- **[Ollama](https://ollama.com)**, which runs the local model.
- **[uv](https://docs.astral.sh/uv/)**, which installs Smart Context.

---

## Step 1: Install Ollama and a local model

```powershell
winget install Ollama.Ollama
```

Pick a model that fits your graphics card:

| GPU memory | Model | Notes |
| --- | --- | --- |
| 16 GB or more | `qwen3.8:27b` | Best trimming in our tests. Slightly too big for 16 GB, but still works. |
| 12 to 16 GB | `qwen2.5:14b` | Fast. Trims a bit less. |
| Less than 12 GB | `gemma3:12b` | The default. Trims the least. |

Download it (this takes a while):

```powershell
ollama pull qwen3.8:27b
```

**Check it worked:** `ollama list` shows the model.

## Step 2: Install Smart Context

Download this folder (or `git clone` it), open PowerShell in it, and run:

```powershell
uv venv
uv pip install -e ".[mcp]"
```

If you picked a model other than `gemma3:12b`, open `start-server.bat` in Notepad
and change `qwen3.8:27b` on the `SMARTCONTEXT_LOCAL_MODEL` line to your model.

**Check it worked:**

```powershell
uv run smart-context doctor
```

It should say the local model is reachable.

## Step 3: Start it, and have it start with Windows

One shortcut does everything. It starts a small watchdog. The watchdog starts
Smart Context and starts it again if it ever stops. Run this from inside the
Smart Context folder:

```powershell
$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\SmartContextWatchdog.lnk"); $l.TargetPath = "powershell.exe"; $l.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PWD\tools\watchdog.ps1`""; $l.Save(); Start-Process explorer.exe $l.FullName
```

**Check it worked** (give it about 30 seconds):

```powershell
curl.exe http://127.0.0.1:4711/_smartcontext/health
```

You should see `"ok":true`.

## Step 4: Connect Claude Code

Open `%USERPROFILE%\.claude\settings.json` in Notepad. Create it if it's missing.
Add this `env` section (keep anything else that's already in the file):

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711"
  }
}
```

Then let Claude ask for trimmed text back when it needs it. Use the full path to
your Smart Context folder:

```powershell
claude mcp add --scope user smart-context -- uv run --no-sync --directory "C:\path\to\Smart Context" smart-context mcp
```

Close and reopen any open `claude` windows.

**Check it worked:** use Claude for a minute, then open
<http://127.0.0.1:4711/dashboard>. Your requests show up there.

## Step 5: Connect the Claude desktop app (Code tab)

The desktop app ignores the address from step 4. It always talks to Anthropic
directly. It does use a standard web proxy, though, so Smart Context includes a
small one (on port 4712). The watchdog from step 3 already runs it.

The proxy can only open your Anthropic traffic, and only Claude Code is set up to
allow that. It does this with a security certificate that is made on your computer
and never leaves it. The certificate works only for `api.anthropic.com`, and
nothing is added to Windows. All other traffic passes through without being read.

1. Make the certificate:

   ```powershell
   uv run smart-context intercept --init
   ```

   It prints a path, such as `C:\Users\you\.smartcontext\intercept\ca.pem`.

2. Add three lines to the `env` section from step 4. Use your own path, written
   with forward slashes:

   ```json
   {
     "env": {
       "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711",
       "HTTPS_PROXY": "http://127.0.0.1:4712",
       "NO_PROXY": "localhost,127.0.0.1,::1",
       "NODE_EXTRA_CA_CERTS": "C:/Users/you/.smartcontext/intercept/ca.pem"
     }
   }
   ```

3. Start a new session in the Code tab.

**Check it worked:** new desktop sessions show up on the dashboard
(<http://127.0.0.1:4711/dashboard>).

> If the desktop app warns that "your organization's settings choose a gateway",
> you have a file at `C:\Program Files\ClaudeCode\managed-settings.json`. Delete
> it. This setup doesn't use it.

## Step 6: Connect Codex

Open `%USERPROFILE%\.codex\config.toml` in Notepad. Add the first line near the
top, above any line in `[brackets]`, and the rest at the bottom:

```toml
model_provider = "smartcontext"

[model_providers.smartcontext]
name = "OpenAI via Smart Context"
base_url = "http://127.0.0.1:4711/codex"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false

[mcp_servers.smart-context]
command = "uv"
args = ["run", "--no-sync", "--directory", 'C:\path\to\Smart Context', "smart-context", "mcp"]
```

Restart Codex.

**Check it worked:** Codex requests show up on the dashboard.

---

## Is it saving me anything?

Open <http://127.0.0.1:4711/dashboard>. It shows how many requests went through
and how much text was removed. You can also run:

```powershell
uv run smart-context stats
```

Over one week on our machine, Smart Context removed about 10% of what Claude Code
sent and about 14% of what Codex sent.

## Turning it off

- **Quick bypass:** remove the lines you added in steps 4 to 6. Then restart your
  tools.
- **Fully off:** also delete the `SmartContextWatchdog` shortcut. To open the
  Startup folder, press Win+R and type `shell:startup`. Then restart your computer.
- **Delete saved data:** delete the `%USERPROFILE%\.smartcontext` folder.

## When something goes wrong

| Problem | Fix |
| --- | --- |
| Claude or Codex says it can't connect | Smart Context is down. Wait 30 seconds for the watchdog to restart it. If it doesn't come back, check `%USERPROFILE%\.smartcontext\server.log`. |
| Desktop sessions fail with a certificate error | The `NODE_EXTRA_CA_CERTS` path in step 5 is wrong. It must point to `ca.pem` and use forward slashes. |
| Nothing ever gets trimmed | The local model isn't running. Run `ollama list` and `uv run smart-context doctor`. |
| Everything feels slow | Your local model is too big for your GPU. Pick a smaller one from step 1. |

If Ollama is down or slow, Smart Context sends your request through without
trimming it. It never blocks your work.

## macOS and Linux

- Install Ollama from [ollama.com](https://ollama.com), and install uv. Steps 1, 2,
  4 and 6 are the same. On those systems the settings live in `~/.claude/` and
  `~/.codex/`.
- Start it with `uv run smart-context serve`. To start it at login, use launchd on
  macOS or systemd on Linux. [REFERENCE.md](REFERENCE.md) has recipes for both.
- Step 5 (the desktop app proxy) has only been tested on Windows.

## More detail

[REFERENCE.md](REFERENCE.md) has the full explanation: how trimming decides what to
keep, why it doesn't break prompt caching, every setting, benchmarks, and privacy
notes. One privacy note matters here: `%USERPROFILE%\.smartcontext\context.db`
holds copies of your tool outputs. Treat it like your source code.
