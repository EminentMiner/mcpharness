# mcpharness: simple setup guide

This guide gets Gemini (in your browser or phone) working directly on your Windows PC: reading and editing your project files, running commands, testing in a browser. No coding knowledge needed. Plan on about 15 minutes.

**What you need**
- A Windows 10 or 11 PC
- A personal Google account with Gemini (custom connectors currently need a US account aged 18+, with Gemini Apps Activity turned on)
- A free Tailscale account (you'll make it in Step 2)

All commands below go in **PowerShell**. Open it by pressing the Windows key, typing `PowerShell`, and pressing Enter. Copy each command, paste it with a right-click, and press Enter.

---

## Step 1: Install Node.js

```powershell
winget install OpenJS.NodeJS
```

When it finishes, **close PowerShell and open a new one**, then check it worked:

```powershell
node --version
```

You should see `v26.7.0` or higher. If you see an older version, run `winget upgrade OpenJS.NodeJS` and open a new PowerShell again.

## Step 2: Install Tailscale and sign in

Tailscale gives your PC a private, secure web address that Gemini can reach.

```powershell
winget install Tailscale.Tailscale
```

A Tailscale icon appears in the system tray (bottom right, near the clock; you may need to click the `^` arrow). Click it, choose **Log in**, and sign in with your Google account. That creates your free Tailscale account.

## Step 3: Download mcpharness

1. Open [github.com/EminentMiner/mcpharness](https://github.com/EminentMiner/mcpharness), click the green **Code** button, then **Download ZIP**.
2. Right-click the downloaded ZIP and choose **Extract All…**. Extract it to `C:\mcpharness`.
3. Open that folder. You should see `package.json` inside. If you only see another folder, the files are one level deeper; move them up so `package.json` sits directly in `C:\mcpharness`.

## Step 4: Choose the folder Gemini is allowed to work in

Gemini can only touch the folders you allow. Make one for your projects:

```powershell
New-Item -ItemType Directory -Force C:\Projects
```

Then create the settings file. Paste this whole block at once:

```powershell
cd C:\mcpharness
@'
{
  "roots": ["C:/Projects"],
  "publicPort": 7801,
  "adminPort": 7802,
  "fullComputerAccess": false,
  "policyMode": "strict",
  "enableCodeMode": true
}
'@ | Set-Content -Encoding ascii mcph.config.json
```

To let it work in a different folder, change `C:/Projects` (use forward slashes `/`). To allow several folders, list them: `["C:/Projects", "D:/Work"]`.

`"policyMode": "strict"` means mcpharness asks you before anything risky. Once you're comfortable, you can change it to `"turbo"`, which only asks for really dangerous actions, then restart `npm start`.

## Step 5: Start mcpharness

```powershell
cd C:\mcpharness
npm start
```

Wait for the line `MCP Harness started on public port 7801 and admin port 7802`. **Leave this window open.** Closing it turns mcpharness off.

## Step 6: Make it reachable for Gemini (one time only)

Open a **second** PowerShell window and run:

```powershell
tailscale funnel --bg --https=443 http://127.0.0.1:7801
```

- The first time, it may print a `login.tailscale.com` link asking you to enable HTTPS and Funnel. Open that link, click **Enable**, then run the command again.
- When it works, it prints an address like `https://your-pc-name.tail1234.ts.net`. You can see it again any time with:

```powershell
tailscale funnel status
```

Your Gemini link is that address with `/mcp` on the end, for example `https://your-pc-name.tail1234.ts.net/mcp`.

You only do this step once. It keeps working after restarts.

## Step 7: Connect Gemini

1. Go to [gemini.google.com](https://gemini.google.com) and open **Settings**, then **Connected apps** (or **Apps / Connectors**).
2. Choose **Add custom app** (or **Add connector**). Paste your link ending in `/mcp`, give it the name `mcph`, and leave any client ID or secret fields **empty**.
3. Gemini opens a page with a **match code**, for example `RGC83A`. At the same moment a small **window pops up on your PC** asking you to approve.
4. **Check that the code in the popup is exactly the same as the code on the Gemini page.** If it matches, click **Yes**. If it doesn't, or you didn't start this, click **No**.

Nobody can connect to your PC without you clicking Yes on that PC.

## Step 8: Use it

1. In Gemini, start a **new chat** and switch the input to **Task** mode, which is best for real work.
2. Ask for something, mentioning the connector. For example:

   > Use the mcph connector. In C:\Projects\my-first-app (empty), build me a simple to-do web app I can open in my browser. Test it, then tell me how to run it.

3. The first time Gemini uses each tool, it asks permission. Click **Always allow** for `mcph`.
4. Some risky actions, such as deleting lots of files, show an approval popup on your PC. Read it, then approve or deny.

**Switching Google accounts:** if you hit a usage limit and switch to another Google account, connect that account too (Step 7). In a new chat, say *"Continue with what was being done"*. mcpharness keeps a record of the last project, so Gemini can pick up where it left off.

---

## Every time after the first setup

The Tailscale link keeps working, so you only need:

```powershell
cd C:\mcpharness
npm start
```

Leave that window open while you use Gemini.

### Optional: start automatically, with no window

To have mcpharness start by itself every time you sign in to Windows, run this once (close any `npm start` window first):

```powershell
cd C:\mcpharness
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$node = (Get-Command node.exe).Source
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" -Argument ('--headless "' + $node + '" "C:\mcpharness\src\main.ts" start') -WorkingDirectory C:\mcpharness
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName mcpharness -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName mcpharness
```

It runs in the background, so there's no window to close by accident. After that, skip `npm start` (running both gives "port in use"). To stop it, open **Task Scheduler**, find `mcpharness`, and choose **End** (or **Disable** to stop it starting at sign-in).

## Admin dashboard (optional)

To see connected accounts and recent activity, or to approve and deny requests in one place:

```powershell
cd C:\mcpharness
npm run admin-link
```

Open the link it prints, on this PC. Treat that link like a password: it expires and works once.

## How to turn it off

- Turn mcpharness off by pressing **Ctrl+C** in the `npm start` window, or closing that window. If you set it to start automatically, end the `mcpharness` task in Task Scheduler instead.
- To remove the public link completely:

```powershell
tailscale funnel --https=443 off
```

- To disconnect Gemini, remove the app in Gemini's **Connected apps**, or revoke it in the admin dashboard.

## If something doesn't work

| Problem | Fix |
| --- | --- |
| `node` or `winget` is "not recognized" | Close PowerShell, open a new one, and try again. If `winget` is still missing, install **App Installer** from the Microsoft Store. |
| `npm start` says a port is in use | mcpharness is probably already running in another window. Close the extra window. |
| No approval popup appeared | Run `npm run admin-link`, open the link, and approve it under **Needs your decision**. |
| The Gemini page waits forever | Make sure the `npm start` window is still open, then start connecting again. |
| Gemini can't reach the PC | Check that the PC is on and awake, `npm start` is running, and `tailscale funnel status` shows your address. |
| Gemini says a folder isn't allowed | Add that folder to `"roots"` in `mcph.config.json`, then restart `npm start`. |

**Safety note:** mcpharness lets an AI run commands and edit files inside the folders you allow. Only point `roots` at folders you're happy for it to change, keep backups of anything important (or use Git), and only approve connections you started yourself.
