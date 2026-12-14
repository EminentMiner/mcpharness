# Usage and features

[Back to the README](../README.md) · [Installation and configuration](INSTALLATION.md)

## Start with a small request

In Gemini Web, select the mcpharness connector with `@`. Use plain language. Give Gemini a folder, app, or page to work with, say what it can change, and tell it what you want to see at the end. The same examples work in other compatible MCP clients.

> In this workspace, find the main entry point and the command that runs the tests. Tell me what you found and leave the files as they are.

Keep the dashboard open for requests that could modify files, launch jobs, drive a desktop app, or transfer files. The client connection and a tool approval are separate decisions. When a tool approval is pending, check the requested action and its target before approving it. If it expires, ask your client to retry after you’ve reviewed the action.

## Project files and Git

`code_query` reads files, searches text, finds files by pattern, shows a source outline, and inspects Git status, diffs, and history. It can also query a workspace SQLite database in read-only mode. `host` can inspect file metadata and switch the active project within your configured roots.

`code_patch` previews or applies changes across files. For an existing file, the assistant should read it before editing. mcpharness checks the observed version against the file on disk so an edit based on stale content can be detected. The assistant can reread the file and prepare a fresh patch if you changed it in the meantime.

> Review the current Git diff. Explain the changes, then show a preview of any fix you propose so I can review it before the files are written.

## Terminal, checks, and background jobs

`exec` runs PowerShell commands by default. An assistant can run checks concurrently, start a development server, read later output from a background job, and stop jobs it started. Long output can be read in pages when you need more context. It can also send input to a command started with its input stream open. If a command leaves another program running behind it, the result names the program that was stopped. Background jobs can also be followed with the read-only `code_query` tool, so clients that ask before each `exec` call don't need to ask for that.

> Run the project’s lint and typecheck commands. Give me the result of each check and show the first useful error for any failure.

## Browser and desktop

Use the **browser** tool for websites, including local development pages. It opens Chrome in a dedicated profile. Your assistant can navigate tabs, inspect page elements, click or type, resize the viewport, take screenshots, and read console errors and failed requests.

Use **look** for screenshots and a list of open windows on Windows, macOS, and Linux, plus Windows accessibility controls. Use **desktop** when the task calls for input in a Windows app (interactive `desktop` input is Windows-only). It supports mouse, keyboard, scrolling, and interaction with Windows accessibility controls where the app exposes them. Some controls or screens may be unavailable because of Windows access restrictions.

On Windows, `look` lists each control's name, current value and state, hides password values, and can filter by text with `query`. Prefer control actions over mouse clicks: they work while the window is covered. A mouse click aimed at a window brings it to the front first, and is refused if something else still covers that spot.

> Open my local app when it’s ready. Check the homepage at desktop and mobile widths, capture both views, and tell me whether the console reports errors.

## System diagnostics and workspace context

`host` reports system information, installed toolchains, running processes, listening ports, and recent event logs. It also supports basic network diagnostics, opening a path or URL, and clipboard access. These tools help answer practical questions like whether a development server is listening or which project folder is active.

> Check which process is using the port my dev server needs. Report the process and leave it running.

## Planning and reusable instructions

`workflow` supports Plan Mode, a saved plan and list of steps, and finding or loading reusable skills. Plan Mode blocks patching and desktop input. Regular shell commands still go through tool policy. For a review that should only inspect files, make that limit explicit in your request. Ask to see the plan before leaving Plan Mode and approving work.

mcpharness can load workspace instructions and discover `SKILL.md` files. Set up `skillDirs` if you keep instructions for repeatable tasks, such as running your project checks or preparing a local demo.

## File transfers and Code Mode

- **Artifacts.** Use `artifact` to request temporary upload or download links for files such as logs, screenshots, or build output. File contents travel directly through the link. Treat the link as private while it works, and use the route supplied by the connected MCP client or proxy. In ChatGPT, files from its sandbox are passed to `artifact` directly and mcpharness saves them, so no upload link is needed.
- **Finishing work.** Before its final answer, the client can call `workflow` with `finish`. It reports steps still open and commands whose last run failed, so the model keeps working instead of stopping early.
- **Secrets stay on the PC.** API keys, tokens, private keys and secret settings in tool results are replaced with a marker such as `[OpenAI key hidden by mcph]` before they reach the chat. Your files keep the real values.
- **Code Mode.** Enabled by default. The client can group tool calls in a short JavaScript or TypeScript script. This helps Gemini gather several results and return a concise summary. The same policy checks and approvals apply to the underlying calls. Scripts can also work through a desktop app by its visible labels, for example `const app = ui('Invoice'); await app.set('Customer', 'Acme'); await app.click('Save'); await app.wait('Saved')`.

## Work while your PC is offline

If the job can start from a brief or files you've already supplied, ask Gemini Tasks to work in its remote workspace. [Gemini remote computer](https://support.google.com/gemini/answer/18789153)

1. Give Gemini the brief and any inputs it needs. Ask it to build and test the work in its remote workspace, then save the deliverables together.
2. When the Windows PC is online and mcpharness is reachable, return to the task and ask Gemini to transfer the result into the project. For a direct transfer, approve the requested artifact upload link. The Gemini remote computer needs network access to use that link. You can also download the deliverables from the task and copy them to Windows yourself. [Access files from a Gemini task](https://support.google.com/gemini/answer/17094507)
3. Ask Gemini to verify the files and run the relevant checks on Windows. Work that requires your live desktop, local tools, or files available only on your PC starts once that connection is back.

> Build and test the tool in your remote workspace. Keep the source and test results together. When I tell you my PC is online, transfer the bundle to my project through mcpharness and run the checks on Windows.

## Dashboard and connection control

Open the local dashboard with `npm run admin-link`. It shows pending client connections, tool approvals, active connections and jobs, recent calls, and an audit trail. You can deny a request, revoke a client’s access, or stop running jobs there.

Strict mode is the release default. It asks for approval on allowed actions above the lowest risk tier. Turbo mode uses the risk classification to decide when to ask. Protected actions can be denied in either mode. Keep workspace roots focused on the project you want the assistant to use. Approved shell commands have the permissions of the Windows account running mcpharness.

In Turbo mode, you can optionally add `"policyBypass"` in `mcph.config.json` (config-file-only; not exposed as a mutable dashboard setting) to skip specific T2 approval guards—for example `"policyBypass": ["ssh_keys", "service_control"]`. Valid feature names are `ssh_keys`, `secret_files`, `service_control`, `os_tampering`, `git_destructive`, `git_config`, `recursive_delete`, `disk_wipe`, `remote_pipe`, `encoded_command`, `bulk_delete`, `clipboard_read`, `elevated_exec`, and `secret_masking`. Hard self-protection (`isSelfProtected` on `dataDir`, the `mcpharness` install directory, and Tailscale state), browser egress filtering, blocked loader env vars (`NODE_OPTIONS`/`LD_PRELOAD`), `strict` mode escalation, and audit logging are never bypassable.
