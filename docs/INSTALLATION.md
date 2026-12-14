# Installation and configuration

[Back to the README](../README.md)

## Requirements

- A Windows PC. For desktop tools, start mcpharness from the Windows session you want it to use.
- Node.js **26.7.0 or later**. The server runs its TypeScript directly and has zero npm runtime dependencies. [Download Node.js](https://nodejs.org/en/download)
- The 64-bit .NET Framework C# compiler. mcpharness compiles its Windows helpers when it needs them. Check for it before starting.
- Tailscale with Funnel for the standard Gemini Web setup. If you already run a suitable public HTTPS reverse proxy, use it with the alternate settings below. Same-PC MCP clients can use loopback. [Install Tailscale for Windows](https://tailscale.com/docs/install/windows)

```powershell
node --version
Test-Path "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
```

Install Chrome for browser automation, Git to use repository history, and ripgrep for text search and file globs. You can add these as you need them. [Download ripgrep](https://github.com/BurntSushi/ripgrep/releases)

### On a Mac

mcpharness also runs on macOS. It needs no compiler: the macOS helpers run on the same Node.js as the server. Install the extras with the Xcode command line tools and Homebrew.

```bash
node --version
xcode-select --install
brew install ripgrep
```

The setup steps below work the same in Terminal. Use `cp mcph.config.example.json mcph.config.json`, write roots as POSIX paths such as `"/Users/you/Projects/my-app"`, and use `curl http://127.0.0.1:7801/healthz` to check the server. Tailscale's Mac app includes the `tailscale` command; if Terminal can't find it, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

macOS differences:

- Shell commands run in `bash` by default. `shell: "powershell"` works if `pwsh` is installed; `cmd` is Windows-only.
- Runtime data lives in `~/.mcph`. `"roots": ["*"]` gives access to `/`.
- Approval requests and the connection prompt appear as macOS notifications and dialogs. `elevated` commands ask for your administrator password.
- `event_logs` reads the macOS unified log. Process and port listings cover your user's processes.
- For `look`, allow the app that starts mcpharness (Terminal, iTerm, or your editor) under **System Settings → Privacy & Security**. It needs **Screen Recording** for screenshots and window listing. Interactive `desktop` input and UI control are Windows-only. Restart mcpharness after granting Screen Recording. Without this permission, `look` reports what is missing; it never returns a blank screenshot.
- Commands stop when their job is killed or mcpharness exits. macOS has no per-job memory limit, so a job's memory is not capped.

To start mcpharness at login, create a LaunchAgent from the installation folder:

```bash
cat > ~/Library/LaunchAgents/com.mcpharness.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.mcpharness</string>
  <key>ProgramArguments</key><array><string>$(command -v node)</string><string>src/main.ts</string></array>
  <key>WorkingDirectory</key><string>$(pwd)</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
EOF
launchctl load ~/Library/LaunchAgents/com.mcpharness.plist
```

Stop it with `launchctl unload ~/Library/LaunchAgents/com.mcpharness.plist`. A LaunchAgent has its own privacy permissions, so grant Screen Recording to `node` itself if you use `look` this way.

### On Linux

mcpharness also runs on Linux. It needs Node.js 26.7.0 or later and no compiler: the Linux helpers run on the same Node.js as the server. Install `ripgrep` if you want fast code search and file globs.

Linux notes:

- Runtime data lives in `~/.mcph`. `"roots": ["*"]` gives access to `/`.
- `look` is capture-only on Linux and needs an X11 session with `wmctrl`, plus `maim`, ImageMagick `import`, or `scrot` for screenshots. Interactive `desktop` input is Windows-only.
- Screen and window capture are refused on Wayland, because protected windows cannot be verified there.
- Approval dialogs and notifications use `zenity` or `kdialog` and `notify-send` when available; clipboard access uses `wl-copy`/`wl-paste` (Wayland) or `xclip`/`xsel` (X11).
- Run `npm start` (or use `systemd` to restart automatically on exit; `npm run start:supervised` uses `launcher.exe` on Windows).

## Choose a workspace

Download or extract the project into a folder you control. Open PowerShell there and copy the sample config.

```powershell
Copy-Item mcph.config.example.json mcph.config.json
```

Edit `mcph.config.json` to point at an existing folder for your project. Forward slashes work in Windows paths inside JSON.

```json
{
  "roots": ["C:/Projects/my-app"],
  "publicPort": 7801,
  "adminPort": 7802,
  "policyMode": "strict",
  "fullComputerAccess": false,
  "enableCodeMode": true
}
```

The first root is the initial working directory unless you set `defaultCwd`. Use a project directory outside the mcpharness installation folder so the server can write approved changes there. Restart the server after editing the config.

## Start the server and open the dashboard

Run these from the installation folder.

```powershell
npm start
```

In a second terminal, verify the MCP listener and open the admin dashboard.

```powershell
Invoke-RestMethod http://127.0.0.1:7801/healthz
npm run admin-link
```

Open the URL printed by `admin-link` on the same PC. It signs you in once and expires. Run the command again if you need a fresh link. Keep the dashboard open while you try your first tool call so you can see any approval request.

Leave the server terminal open while you use it. Press `Ctrl+C` in that terminal to shut it down.

## Connect Gemini Web

Google currently requires a personal Google Account, an eligible US user aged 18 or older, and Gemini History enabled for custom MCP connectors. Gemini Web connects from Google's servers, so it needs a reachable HTTPS endpoint for mcpharness. [Google's custom connector requirements](https://support.google.com/gemini/answer/17209137)

1. Install and sign in to Tailscale. In PowerShell, run Funnel on the MCP port. This publishes an HTTPS endpoint on the internet. Keep the admin dashboard on loopback port `7802`.

   ```powershell
   tailscale funnel --bg --https=443 http://127.0.0.1:7801
   tailscale funnel status
   ```

   If PowerShell can't find `tailscale`, use `& "$env:ProgramFiles\Tailscale\tailscale.exe"` in its place.

2. Copy the `.ts.net` hostname shown by Funnel. Check that `https://YOUR-HOST/healthz` responds and that `https://YOUR-HOST/.well-known/oauth-protected-resource` names `https://YOUR-HOST/mcp` as the resource. mcpharness detects its Tailscale hostname at startup. If needed, set `tailscaleHostname` to that exact hostname without `https://` or a path, then restart mcpharness. [Funnel command reference](https://tailscale.com/docs/reference/tailscale-cli/funnel)
3. In Gemini Web, open **Connected Apps** and add a custom app with `https://YOUR-HOST/mcp` as its server URL. Compare the client name, redirect address, and match code with the approval request on your Windows PC before approving.
4. Select the connector with `@` in a Gemini chat and try listing the top-level files in your test workspace.

If you use your own HTTPS proxy, set `devHost` in `mcph.config.json` to the public hostname, for example `"devHost": "mcp.example.com"`. Point the proxy at `http://127.0.0.1:7801`. Preserve the public `Host`, set `X-Forwarded-Proto: https`, and pass through streaming responses. Forward the OAuth and discovery routes alongside `/mcp`. Keep the admin listener private.

Family members with eligible accounts can connect separately using their own Google sign-ins. Approve each connection on the host you intend to share. Connections to the same mcpharness instance use its configured roots and the same Windows desktop. Use separate Windows accounts or machines when family members need separate desktops and file permissions.

## Keep the same connector after a restart

Funnel started with `--bg` restores its route after a restart. Keep the same Tailscale device and hostname so the connector URL stays the same. In the Tailscale tray menu, select **Preferences → Run unattended** to let Tailscale connect before Windows sign-in. You can also run `tailscale set --unattended=true`. [Run Tailscale unattended on Windows](https://tailscale.com/docs/how-to/run-unattended)

Set mcpharness to launch at Windows sign-in too. Paste this into PowerShell from the installation folder. It creates one Task Scheduler entry under your account and opens no extra ports. The server runs in the background with no console window, so it can't be stopped by closing a window by accident.

```powershell
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$root = (Get-Location).Path
$entry = (Resolve-Path -LiteralPath .\src\main.ts).Path
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" -Argument ('--headless "' + $node + '" "' + $entry + '" start') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1))
Register-ScheduledTask -TaskName 'mcpharness' -Action $action -Trigger $trigger -Principal $principal -Settings $settings
```

After the next sign-in, check the same public `/healthz` URL. Before sign-in, Tailscale can be connected while the Windows daemon and desktop tools are still waiting for your session. To stop the server, end the `mcpharness` task in Task Scheduler; disable it there to stop the launch at sign-in. Stop sharing the MCP endpoint with `tailscale funnel --https=443 off` when you intend to take that route offline. [Funnel restart and stop behavior](https://tailscale.com/docs/reference/tailscale-cli/funnel)

## Connect ChatGPT or Codex

In ChatGPT on the web, open **Plugins → Add custom MCP server** and enter the same public `https://YOUR-HOST/mcp` URL used for Gemini. Choose **OAuth** and leave client credentials blank for automatic registration. Select **Connect** on the plugin page, then approve the Windows dialog if its match code agrees with the browser page. You can also approve from the local mcpharness dashboard. Available tools depend on your ChatGPT plan and workspace. [ChatGPT setup and availability](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

To add the same server in Codex, run `codex mcp add mcpharness --url https://YOUR-HOST/mcp` and complete OAuth. [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp)

## Connect a local MCP client

1. Open your client’s MCP or connector settings. Choose a Streamable HTTP connection with OAuth support and enter `http://127.0.0.1:7801/mcp`.
2. Start authorization. mcpharness shows the client name, redirect address, and a short match code. Compare these details with the connection you initiated, then approve from the Windows prompt or the dashboard.
3. Return to your client and confirm the tools are available. Start with a read-only request such as “Show me the top-level files in this workspace.”

## Full computer access

Set `fullComputerAccess` to `true` and replace the workspace roots with `["*"]`. Set `defaultCwd` to the existing directory where sessions should start. It can be a project folder even when drive-wide access is enabled.

```json
{
  "fullComputerAccess": true,
  "roots": ["*"],
  "defaultCwd": "C:/Projects/my-app",
  "policyMode": "strict",
  "enableCodeMode": true
}
```

`"roots": ["*"]` discovers available Windows drive roots. You can also omit `roots` when `fullComputerAccess` is `true`. An explicit list such as `["C:/Projects/my-app"]` still takes precedence even with full computer access enabled. Restart mcpharness to apply the change. Owner approvals and built-in protections still apply. Use this configuration on a host you control and with clients you trust.

## Optional settings

| Setting | When to use it |
| --- | --- |
| `defaultCwd` | Start in a subfolder or in a different configured root. |
| `rgPath` | Set the absolute path to `rg.exe` to enable code search and file globs. |
| `browserAllowedLocalPorts` | Set the loopback ports your browser workflows need for local development. |
| `skillDirs` | Point to extra directories with reusable `SKILL.md` instructions. |
| `enableCodeMode` | Enabled by default. Set to `false` to disable scripted groups of tool calls. |
| `keepAwake` | Set to `true` so the PC does not idle into sleep while a client is working. Sleep makes requests hang and then fail with a 502. The PC may sleep again 10 minutes after the last call, once running commands finish (background servers don't count). Closing the lid or choosing Sleep still works. |
| `publicPort`, `adminPort` | Select different ports if the defaults are busy. Use the new ports in the URLs and commands above. |
| `approvalTimeoutMs` | Approval wait timeout in milliseconds (default `60000`). Unattended approval-required calls fail fast when no owner dashboard or desktop prompt is active. |
| `dataDir` | Move runtime data such as the local database, logs, and compiled helpers. The default is `%LOCALAPPDATA%\mcph` on Windows and `~/.mcph` on macOS/Linux. |

To use a separate configuration file, pass the same file to both commands.

```powershell
npm start -- --config C:/Projects/mcpharness-config.json
npm run admin-link -- --config C:/Projects/mcpharness-config.json
```

## Setup with a coding agent

Give this section and the project folder you want Gemini to access to Codex, Claude Code, or another coding agent running on the Windows PC that will host mcpharness. Ask it to follow these steps.

1. Find the installation folder containing `package.json`, `mcph.config.example.json`, `src/main.ts`, and `native/jobwrap.cs`. Verify the [prerequisites](#requirements). Install missing components as authorized. For Node.js, `winget show --id OpenJS.NodeJS --exact` can confirm whether WinGet provides a compatible version. Recheck `node --version` in a fresh terminal after installation.
2. Preserve any existing `mcph.config.json`. For a new install, set the root to the project folder the owner supplied, or create a dedicated test workspace outside the installation folder. Keep Strict mode and Code Mode enabled. Use [full computer access](#full-computer-access) only if the owner requested it.
3. Start `npm.cmd start` in a persistent terminal or background process from the installation folder. Check local health, OAuth discovery, and that an unauthenticated `/mcp` request returns HTTP 401. Check any occupied ports before starting a second process. Generate the admin link locally with `npm.cmd run admin-link` and treat it as a credential.
4. For an eligible Gemini account, follow the [Gemini Web setup](#connect-gemini-web). Reuse a matching approved background Funnel route and verify HTTPS health and discovery. The owner handles account sign-in, approval of any public route, and OAuth consent. For other setups, prepare the [local MCP client](#connect-a-local-mcp-client) connection.
5. Confirm that the connected client lists `execute_code` and can list files in the test workspace. If the owner asked for automatic startup, verify the [logon task and persistent Funnel route](#keep-the-same-connector-after-a-restart). Leave the requested server running and report the installation folder, workspace, MCP URL, completed checks, and any remaining owner action.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| PowerShell blocks `npm.ps1` | Run `npm.cmd start` or `npm.cmd run admin-link` from the same folder. |
| Startup reports `csc.exe` missing | Run the compiler check above and confirm the 64-bit .NET Framework compiler is available. |
| The server reports that a port is in use | Change the corresponding port in `mcph.config.json`, then restart and update the URL. |
| Health is up but the client cannot connect | Use `/mcp` as the endpoint. Check that the client supports OAuth for Streamable HTTP and that it can reach the address. |
| There is no Windows approval popup | Open the local dashboard with `npm run admin-link` and check its pending requests. |
| A file is outside the workspace | Correct `roots` or `defaultCwd` and restart. The path must exist when you load the config. |
| Text search or file globs fail | Verify that `rgPath` points to the extracted `rg.exe`. |
| The browser cannot reach a local app | Check that the app is running and that its port is allowed for local browser access. |
