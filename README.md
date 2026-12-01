# Login manager

Paseo plugin that lists Claude Code and [oh-my-pi](https://github.com/can1357/oh-my-pi) (omp) accounts and their authentication status in the sidebar, re-authenticates them with one click, and lets each omp agent pick which account it uses.

## Install

Requires [Paseo](https://paseo.sh) 0.13.0 or later with plugins turned on (Settings > Plugins > Enable plugins). For Claude Code accounts, install [Claude Code](https://claude.com/claude-code).

```sh
paseo plugin install https://github.com/alchemyyy/paseo_omp_login_manager
```

The first time a Paseo window shows the plugin, it sets up omp on its own and shows each step in the sidebar's **Accounts** section:

- It installs omp with omp's official installer (the prebuilt binary, SHA-256 checked, into `%LOCALAPPDATA%\omp`, or `PI_INSTALL_DIR` if set) when omp is missing or older than Paseo's minimum, 16.3.9. This happens on Windows only; on macOS and Linux, install omp first (`curl -fsSL https://omp.sh/install | sh`).
- It turns on Paseo's omp provider and points it at that omp by absolute path, so a daemon started before omp was on `PATH` still finds it. Settings you made stay: a provider you turned off stays off, and a command you set is kept.

Setup runs once and then records itself in `~/.paseo/plugin-data/omp-login-manager/setup.json` (under `PASEO_HOME` if set); delete that file to run it again. A failed step shows as **omp setup failed** (click it for the reason) and runs again within 10 minutes or when the plugin reloads. Once setup is done, press **+** in the **Accounts** section and choose Claude Code or omp to log in.

`paseo plugin update omp-login-manager` updates the plugin, and `paseo plugin remove omp-login-manager` removes it (omp and its logins stay, and so does the account-pin extension described below, which does nothing without the plugin). The [Plugin manager](https://github.com/alchemyyy/paseo_plugin_manager) plugin checks and updates installed plugins from the sidebar.

The `paseo` command comes with the desktop app: Settings > Integrations > Command line puts it on `PATH`, or run `paseo.cmd` from the app's `resources\bin` folder.

To work on the plugin, clone this repository and install the folder instead (`paseo plugin install <folder>`), then run `paseo plugin reload omp-login-manager` after editing it.

## Features

### Accounts sidebar section

- One row per account: `Claude Code · <email>` or `omp <provider> · <label>`. Accounts of a backend whose Paseo provider is disabled are not queried; with both disabled the section is hidden, unless first-run setup is still working or has failed.
- Status icon per row: ok (check), expiring (clock), expired (alert), disabled (cross), signed out (dashed circle). omp Anthropic OAuth grants are flagged expiring within 7 days of their ~30-day lifetime and expired after it; omp accounts disabled by omp show the cause. A live `omp usage --json` check marks accounts as verified. That check calls each provider's usage API, which Anthropic rate-limits, so it runs at most every 30 minutes, plus when omp's stored credentials change or you click the header.
- Clicking a row opens details (source, org, OAuth/API key, status text) with **Log in again** and **Remove**. The refresh icon on a row re-runs that account's login, pre-filling its email for Claude Code.
- **Remove** asks for confirmation, then runs `claude auth logout`, or deletes the single omp credential through omp's RPC mode (`--no-session`). If another source such as an environment variable still provides credentials, a warning says so.
- Header: click it to re-check (shows "Accounts (checking)"); **+** opens a menu to log in to Claude Code or omp (omp then asks which provider) and to reload the Paseo window. Right-click the header (web/desktop) to toggle **Hide email addresses**, a host-scoped setting (default off) that masks emails in rows, details, login output, and the account control.
- Errors appear as "Accounts unavailable" or "<backend> unavailable" rows; click for the message. With no accounts, a "No accounts; log in" row appears. Backends that are not installed are skipped.
- The list re-checks every 60 seconds and when a provider is toggled in Paseo's settings, reading omp's stored credentials locally and reusing the last usage check. When stored credentials change, including logins made in a terminal, the plugin refreshes Paseo's matching provider so models and availability follow.

### Login window

- Runs `omp login [provider]` or `claude auth login [--console] [--email <email>]` with the same binary and environment Paseo's provider uses (`agents.providers.<backend>.command`/`env` in Paseo's config). Only one login runs at a time.
- Shows live output, an **Open sign-in page** link and **Copy link**, a clickable (filterable) provider picker for omp, and a text field for prompts such as a pasted authorization code. **Cancel login** stops the process.
- On success Paseo's provider is refreshed and the window reloads after 1.5 seconds (web/desktop); the app and running agents keep going.

### Switching accounts per agent

omp can hold several logins for the same provider, for example two Claude accounts. Log in to each one with **+** in the sidebar. All Paseo omp agents share the same omp install, so extensions and settings stay the same.

When the provider of an omp agent's model has two or more stored OAuth accounts, an account control appears in that agent's composer toolbar, after the model, thinking, and mode controls. Until you pick an account it reads **Auto**, and omp chooses the account. Choosing an account sends omp's `/session pin <account>` to the agent: the command and omp's confirmation appear in the chat, and the control then shows the chosen account. You can switch only while the agent is idle, because omp refuses to pin during a turn.

A pinned chat is locked to its account. omp's own pin is only a preference: when the pinned account hits its usage limit, is blocked, or fails to refresh, omp moves the session to another stored account. The plugin's omp extension (see below) instead restricts the session to the pinned account through omp's `sessions.restrict`, so a request the account cannot serve fails with omp's "restricted to its OAuth account pool and none of those accounts is available" error rather than spending another account's quota. The chat's subagents are held to the same account. The lock covers every `/session pin <account>` the agent receives, including one typed in the chat, and moves with the next pin; it never returns to **Auto**. If the locked account is removed, the chat fails closed until you log in to it again or pin another account.

The plugin remembers each pick in `~/.paseo/plugin-data/omp-login-manager/account-pins.json` (under `PASEO_HOME` if set) and forgets it when the agent is archived. The lock itself is recorded in the omp session file (as a digest of the account, not its email), so it survives restarts and resumes. omp has no unpin command, so to return an agent to **Auto**, start a new agent.

#### Before the first message

The control also appears in a new thread or on the new-workspace screen while omp is the selected provider, so a new agent can start on a chosen account. Its menu lists **Auto** and the model provider's accounts. The choice applies to the next omp agent created in that workspace (or, on the new-workspace screen, in the workspace that screen creates); it is used once and then shows on that agent's control. Until then it is kept in the daemon's memory, so restarting the daemon returns drafts to **Auto**. If you switch the draft to a model of another provider, the choice is ignored.

Paseo sends the first message as soon as it creates the agent, which leaves no gap for `/session pin`. Instead the plugin starts the agent's omp with the account named in the `PASEO_OMP_ACCOUNT_PIN` environment variable, and a small omp extension the plugin writes to `extensions/paseo-account-pin.ts` in omp's agent folder (`~/.omp/agent`, or that of `OMP_PROFILE`/`PI_CODING_AGENT_DIR`) pins and locks it before the first turn. Reopened agents get their remembered picks the same way, so chats pinned before the lock existed are locked on their next start; a lock already recorded in the session wins. The extension does nothing in omp sessions without a pin.

## Limitations

- Paseo's plugin SDK has no toolbar slot, so the account control finds the toolbar through the app's internal element ids (`combined-model-selector`, `agent-thinking-selector`, `mode-control`) and works on web/desktop only. A Paseo update that renames them hides the control; switching still works by typing `/session pin <account>` in the chat.
- Drafts get no plugin slot at all: the sidebar's **Accounts** section hosts their controls and reads the draft's provider and model from the app's internal component props. Hiding the **Accounts** section in the sidebar settings hides the draft control; a Paseo update that changes those props hides it too.
- Only the first 200 agents get a control at startup; later agents are added as they update.
- Sign-in pages open in the browser on the Paseo host machine.
- The lock holds the chat's own omp session and its subagents. Side requests omp sends under session ids of their own (such as title generation), `/tan` clones, and requests after `/fresh` (which gives the chat a new provider session id) are not held to the account.
- omp is installed automatically only on Windows.
