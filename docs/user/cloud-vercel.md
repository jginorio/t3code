# Cloud agents on Vercel Sandbox

A cloud thread runs T3 Code inside a [Vercel Sandbox](https://vercel.com/docs/sandbox) on your Vercel account. The desktop app creates the sandbox. There is no extra server and no database. Web and mobile reach it the same way they reach any other paired environment.

## Set up

1. Install the desktop app and open **Settings → Connections → Cloud machines**.
2. Create a Vercel access token that can manage Sandboxes for one team and project.
3. Save the access token, team ID, and project ID. They are encrypted with the operating system's safe storage. The fields never show a saved value back.
4. Optionally save credentials for the agents you want to run in the sandbox:
   - Claude Code with an API key: an `ANTHROPIC_API_KEY`. T3 does not ask for, store, or send a Claude subscription token. [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) say a product may not collect or intermediate Claude.ai credentials, and sign-in has to finish through Anthropic's own flow. The key is written into the sandbox and loaded by its T3 server. Saving a key again updates sandboxes that are already running and restarts that server. An API key counts as signed in, even when Claude has no subscription login.
   - Claude Code with a Claude subscription: after the sandbox is up, choose **Sign in to Claude in this sandbox**. T3 runs unmodified `claude auth login` in the sandbox and opens the URL Claude prints. Paste the one-time code Claude shows. That code is written to the login process and then discarded. The login stays in the sandbox and is never read back.
   - Codex: an OpenAI API key, sent as `OPENAI_API_KEY` and `CODEX_API_KEY`, or the contents of your own `~/.codex/auth.json`. The file is written as mode `600`. Don't paste a shared login. If you save an API key, Codex uses that and ignores the file.
   - Cursor: a `CURSOR_API_KEY`. The sandbox's T3 already includes the Cursor provider and its SDK. The `cursor-agent` CLI is not installed. That provider stays off until this key is saved. Saving it turns the provider on in the sandbox and restarts the server there, so the thread's model list can include Cursor models.

## Start a thread

In a new thread, set the composer to **Cloud** and send. The thread and your message show up immediately. The sandbox starts in the background. You can cancel, retry, or switch back to Local. The message is not sent until the sandbox is paired, and it is sent once.

Each thread has one sandbox. Closing the app and opening the thread again starts that same sandbox instead of a second one.

A Vercel sandbox URL is public. Pairing, and the bearer token it issues, are what stop anyone else from using the thread. Do not share the sandbox URL.

## What Vercel allows

Checked against `@vercel/sandbox` 5.3.1 and the current Sandbox docs:

- A session lasts at most **45 minutes on Hobby** and **24 hours on Pro and Enterprise**. The default timeout is 5 minutes. T3 asks for 45 minutes at create, which every plan accepts, and extends a running session by 10 minutes while the thread is open. Extending past the plan cap fails and is ignored.
- **15 ports** can be exposed. They have to be declared when the sandbox is created, or replaced as a full list later. Port 3773 is the T3 server. Preview uses another port in 3000–9999.
- vCPUs are 1 or an even number, with 2 GB of memory each. New sandboxes use 2 vCPUs. Disk is 64 GB. Hobby concurrency is 10 sandboxes. Pro and Enterprise concurrency is 10,000.
- The SDK has no `runtime` option. The base image is `vercel/sandbox/node:24` (linux x64). If that image is rejected, the next tries are `node:26`, then `universal`.
- Listing can filter by **one tag**. T3 tags sandboxes with `app=t3` and a thread id. There is no general metadata filter.
- Stopping a persistent sandbox snapshots the filesystem and **stops every process**. The next open boots a new session from that snapshot and starts T3 again. Snapshots last 30 days after they were last used, unless you keep them.
- If the snapshot is gone, Vercel cannot resume the stopped machine. The thread says the sandbox expired. **Start a new one** deletes that name and creates a fresh sandbox. `Sandbox.getOrCreate` is what deletes a name whose snapshot is missing; the SDK has no separate delete-by-name for that case.
- The first sandbox for an account builds a toolchain snapshot (T3, Claude Code, Codex, and `gh`) and reuses it. If that snapshot cannot be saved, the tools are installed into the thread sandbox instead.
- Pause, resume of a running VM, and a desktop or VNC session are not available. GitHub SSH is rewritten to HTTPS, because sandboxes often block port 22.
- Claude subscription sign-in uses the code Claude prints, because the browser on your computer cannot reach the sandbox's localhost callback. T3 does not save that login.

## Limits to expect

Download traffic is free. Egress and traffic to an exposed port are billed by Vercel. A cloud thread left open keeps extending its session until the plan cap. After that, the next message needs the snapshot, or a new sandbox if the snapshot has expired.
