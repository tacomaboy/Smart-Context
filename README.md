# Smart Context

Smart Context makes your AI coding tools cheaper to run.

When Claude Code or Codex runs a command or reads a file, the whole output is sent
back to the AI on every later turn. Most of that output is noise. Smart Context sits
between your tool and the AI company. A small AI model on your own computer reads
each big output and removes the parts that don't matter for what you're doing. The
AI company then gets a shorter request, so you use less of your plan or budget.

Nothing is lost. Everything it removes is kept on your computer, and the AI can ask
for it back.

| Tool | Works? |
| --- | --- |
| Claude Code in a terminal (`claude`) | Yes |
| Anything else that uses the Anthropic API (SDKs, scripts) | Yes |
| Codex (terminal and desktop app) | Yes |
| Claude desktop app, Code tab | Yes, with an extra step (advanced) |
| Plain chat in the Claude app or on claude.ai | No. They don't use the API. |
| Claude through Amazon Bedrock or Google Vertex | No. Not supported yet. |

## What to expect

In one person's daily use over a week:

- **About 10% fewer tokens sent** by Claude Code, and about 14% fewer by Codex.
- **About 3 to 8% lower cost.** The saving is smaller than the token cut because
  Anthropic and OpenAI already charge less for text they've seen before (prompt
  caching). Smart Context is built so that keeps working.

Long sessions that read big files and logs save the most. Short chats save little.
For one person that is a few dollars a week. **For a company spending heavily on
API usage, 3 to 8% adds up quickly.**

Each trim takes a few seconds on the local model. If the local model is slow, busy
or off, your request goes through untouched. Smart Context never blocks your work.

## Before you use it

- This is an independent, unofficial tool. It is not made or endorsed by Anthropic
  or OpenAI. It comes with no warranty (MIT licence).
- **If you sign in with a subscription** (Claude Pro or Max, or ChatGPT), your
  requests pass through software that changes them. Check that your provider's terms
  allow this before you rely on it. With an API key, or your company's own API
  account, this question doesn't come up.
- Copies of your tool outputs, which can include source code, are stored on your
  computer in `~/.smartcontext/context.db`. Treat that file like your code.

---

## Setup on a Mac (Apple Silicon)

Any M-series Mac with 16 GB of memory or more works. The more memory, the better
the model it can run:

| Memory | Local model | Notes |
| --- | --- | --- |
| 36 GB or more | `qwen3.8:27b` | Best trimming in our tests |
| 24 to 32 GB | `qwen2.5:14b` | Trims a bit less |
| 16 GB | `gemma3:12b` | Trims the least. Close other big apps. |

You need [Homebrew](https://brew.sh). Then, in Terminal:

```bash
git clone https://github.com/tacomaboy/Smart-Context.git ~/smart-context
cd ~/smart-context
./tools/install-macos.sh
```

The script:

1. installs Ollama (which runs the local model) and uv (which installs Python apps)
2. picks a model that fits your Mac and downloads it
3. installs Smart Context
4. sets it to start at login and to restart if it ever stops
5. prints the exact lines to add to your Claude Code settings

Follow what it prints, then restart Claude Code. To connect Codex too, see
[Connect Codex](#connect-codex).

To use a different model, run `SMARTCONTEXT_LOCAL_MODEL=qwen2.5:14b
./tools/install-macos.sh`. To remove everything, run `./tools/install-macos.sh
--uninstall`.

> The Mac script is new and hasn't been tested on many Macs yet. If something
> fails, please open an issue with the output.

## Setup on Windows

You need an NVIDIA GPU with 12 GB of memory or more for good speed. Pick a model:

| GPU memory | Local model |
| --- | --- |
| 16 GB or more | `qwen3.8:27b` |
| 12 to 16 GB | `qwen2.5:14b` |
| Less than 12 GB | `gemma3:12b` |

In PowerShell:

```powershell
winget install Ollama.Ollama
winget install astral-sh.uv
git clone https://github.com/tacomaboy/Smart-Context.git
cd Smart-Context
ollama pull qwen3.8:27b
uv venv
uv pip install -e ".[mcp]"
```

If you picked a different model, open `start-server.bat` in Notepad and change
`qwen3.8:27b` on the `SMARTCONTEXT_LOCAL_MODEL` line.

Make it start with Windows and restart if it ever stops. Run this inside the
`Smart-Context` folder:

```powershell
$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\SmartContextWatchdog.lnk"); $l.TargetPath = "powershell.exe"; $l.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PWD\tools\watchdog.ps1`""; $l.Save(); Start-Process explorer.exe $l.FullName
```

**Check it worked** (give it about 30 seconds):

```powershell
curl.exe http://127.0.0.1:4711/_smartcontext/health
```

You should see `"ok":true`.

Then connect Claude Code. Open `%USERPROFILE%\.claude\settings.json` in Notepad
(create it if it's missing) and add this, keeping anything already in the file:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711"
  }
}
```

Let Claude fetch trimmed text back when it needs it. Use your full folder path:

```powershell
claude mcp add --scope user smart-context -- uv run --no-sync --directory "C:\path\to\Smart-Context" smart-context mcp
```

Restart Claude Code.

---

## Connect Codex

Open `~/.codex/config.toml` (Windows: `%USERPROFILE%\.codex\config.toml`). Add the
first line near the top, above any line in `[brackets]`, and the rest at the
bottom. Use your own folder path:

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
args = ["run", "--no-sync", "--directory", "/path/to/smart-context", "smart-context", "mcp"]
```

Restart Codex. This route is for Codex signed in with ChatGPT. Codex with an
OpenAI API key isn't supported yet.

## Is it working?

Open <http://127.0.0.1:4711/dashboard>. It shows every request that went through
and how much was removed. Or run `uv run smart-context stats` in the Smart Context
folder.

## Claude desktop app (advanced, optional)

The Claude desktop app ignores the address in your settings and always talks to
Anthropic directly. It does use a standard web proxy, though, so Smart Context
includes one. The proxy opens only your Anthropic traffic and passes everything
else through unread. To read that traffic it needs a security certificate:
- It is made on your computer, and its private key never leaves.
- It works only for `api.anthropic.com`.
- Only Claude Code is told to trust it. Nothing is added to your system's
  certificate store.

**At work, ask your security team first.** Software that decrypts traffic,
however narrowly, is exactly what they want to know about. It also won't work on
networks that force all traffic through a company web proxy.

To turn it on:

- **Mac:** run `./tools/install-macos.sh --desktop`. Then use the settings it prints.
- **Windows:** the watchdog already runs the proxy. Run `uv run smart-context intercept
  --init` to make the certificate. It prints the certificate's path. Then add these
  to the `env` section of your Claude settings, using that path with forward slashes:

  ```json
  "HTTPS_PROXY": "http://127.0.0.1:4712",
  "NO_PROXY": "localhost,127.0.0.1,::1",
  "NODE_EXTRA_CA_CERTS": "C:/Users/you/.smartcontext/intercept/ca.pem"
  ```

Start a new session in the Code tab. It shows up on the dashboard.

> If the desktop app warns that "your organization's settings choose a gateway",
> delete `C:\Program Files\ClaudeCode\managed-settings.json` on Windows, or
> `/Library/Application Support/ClaudeCode/managed-settings.json` on a Mac. This
> setup doesn't use that file.

## For teams and companies

- **Your data stays on your machines.** The local model runs on each laptop.
  Smart Context sends nothing anywhere except the trimmed request, to the same
  Anthropic or OpenAI address your tools already use.
- **Company API gateway:** if your Claude Code already points at a company gateway,
  such as LiteLLM, set `SMARTCONTEXT_UPSTREAM` to the gateway's address. Smart
  Context then sends trimmed requests there instead of straight to Anthropic.
- **Company web proxy:** Smart Context uses `HTTPS_PROXY` from its environment to
  reach the internet, like most tools. The desktop-app proxy above doesn't support
  this yet.
- **Bedrock and Vertex** aren't supported yet.
- **Measure before you roll it out.** Run it for a week on a few machines and read
  the dashboard. Your savings depend on how your team works.

## Turning it off

- **Quick bypass:** remove the lines you added to your Claude and Codex settings,
  then restart them.
- **Fully off, Mac:** `./tools/install-macos.sh --uninstall`.
- **Fully off, Windows:** delete the `SmartContextWatchdog` shortcut (press Win+R,
  type `shell:startup`) and restart your computer.
- **Delete saved data:** delete the `.smartcontext` folder in your home folder.

## When something goes wrong

| Problem | Fix |
| --- | --- |
| Claude or Codex can't connect | Smart Context is down. It restarts itself within about 30 seconds. If not, read `~/.smartcontext/server.log`. |
| Desktop sessions fail with a certificate error | The `NODE_EXTRA_CA_CERTS` path is wrong. It must be the full path to `ca.pem`. |
| Nothing ever gets trimmed | The local model isn't running. Run `ollama list` and `uv run smart-context doctor`. |
| Everything feels slow | The local model is too big for your machine. Pick a smaller one. |

## More detail

[REFERENCE.md](REFERENCE.md) explains how trimming decides what to keep, why it
doesn't break prompt caching, every setting, and the benchmarks.
[CONTRIBUTING.md](CONTRIBUTING.md) explains how to help.
