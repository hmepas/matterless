# matterless

A local proxy in front of any Mattermost server that serves a patched upstream webapp. Your server's data, auth, and plugins stay untouched, while your browser or Mattermost Desktop loads the patched UI from `http://localhost:9005`.

> Using a coding agent? You can skip reading the rest of this page. Give your agent the URL to [`AGENTS.md`](https://github.com/hmepas/matterless/blob/main/AGENTS.md) and tell it to set up matterless or add a feature.

## What the patch series adds

The webapp patches in `patches/` apply on top of upstream Mattermost `release-10.10`.

- **ALL pseudo-team sidebar.** A tile at the top of the team rail puts channels from every team, DMs, and GMs into one list with mini team badges. You can create custom categories, drag channels across teams, sort by unread or by team, and keep unread channels visible inside collapsed categories. The layout syncs to `all-teams-layout.json` on disk so it survives a wiped browser or Electron profile.
- **Cross-team Threads.** In ALL mode, Threads and Unreads show conversations from every team, newest reply first. Shared DMs and group messages appear once. Marking all threads as read applies to every team in this mode.
- **Latest messages panel.** A clock button in the channel header opens the 60 most recent messages in the channel in one chronological list, root posts and thread replies together, newest first.
- **Real server links behind the proxy.** Copied permalinks, forwarded posts, file links, invite URLs, and webhooks use the real server address instead of `http://localhost:9005`. Clicking a real server link in chat or bookmarks opens inside the local app.
- **Visible failed sends.** Upstream silently removes a post on some send errors. The patch keeps every failed send visible with a red error icon and reports failures to the local proxy log.
- **Independent SSO login.** The login screen and `/__auth` exchange a Mattermost `desktop_token` with the real server so the proxy holds its own session. You do not need a second server tab open in Mattermost Desktop.
- **Crash, VPN, and blank-screen telemetry.** A root error boundary catches render crashes and stale lazy-chunk errors, retries transient bootstrap/permalink failures, caps WebSocket backoff on VPN drops, and sends sanitized breadcrumbs, stack traces, heartbeats, and blank-screen watchdog snapshots to the local proxy (`telemetry.jsonl`).

## How it works

```
Mattermost Desktop or browser
        |
        v  http://localhost:9005
    proxy.mjs  (Node stdlib only, zero npm dependencies)
        |-- /static/* and HTML pages  -->  dist/  (falls back to dist.prev/ for old hashed chunks)
        |-- /__all_teams_layout       -->  all-teams-layout.json
        |-- /__auth, /__auth/desktop  -->  SSO desktop_token exchange and cookie helper
        |-- /__client_log             -->  proxy.log  (ids and statuses only, mode 0600)
        |-- /__telemetry              -->  telemetry.jsonl  (stacks, breadcrumbs, heartbeats, mode 0600)
        |-- /api/*, /plugins/*, /oauth/*, WebSocket  -->  real Mattermost server
```

Two details make Mattermost Desktop accept the local proxy without bouncing back to the real host.

1. On `/api/v4/config/client`, `proxy.mjs` copies the real `SiteURL` into `ProxyUpstreamSiteURL` and rewrites `SiteURL` and `WebsocketURL` to `http://localhost:9005` and `ws://localhost:9005`.
2. Before serving `root.html`, `proxy.mjs` probes `/api/v4/system/ping` on the upstream server. If the server or VPN is down, the proxy returns an auto-retrying `502` page instead of booting the webapp with an empty config and wiping the session.

The proxy binds to `localhost` only, rejects requests with a foreign `Host` header, and rejects cross-origin writes and WebSocket upgrades.

## Quick start

Requirements: Git, Node.js matching `src/.nvmrc` for building the webapp, and Node.js 20+ for running `proxy.mjs`.

### 1. Clone and apply the webapp patches

This repo tracks only the proxy, scripts, and `patches/`. Fetch the pinned Mattermost commit into `src/` and apply the patch series:

```bash
BASE=$(cat patches/BASE)
git init src
git -C src remote add origin https://github.com/mattermost/mattermost.git
git -C src fetch --depth 1 --filter=blob:none origin "$BASE"
git -C src checkout -b all-teams FETCH_HEAD
git -C src am ../patches/*.patch
git -C src branch public
```

Install webapp dependencies and build `dist/`:

```bash
cd src/webapp && npm ci --no-audit --no-fund --engine-strict=false
cd ../..
./build.sh
```

`build.sh` compiles the bundle into `dist.new/`, checks that `root.html` exists, moves the old build to `dist.prev/`, and swaps `dist.new/` into `dist/`. A failed build never touches the live `dist/`.

### 2. Configure the upstream server

```bash
cp session.env.example session.env
chmod 600 session.env
```

Set `MM_SERVICESETTINGS_SITEURL` in `session.env` to your Mattermost server URL:

```sh
MM_SERVICESETTINGS_SITEURL=https://mattermost.example.com
```

### 3. Start the proxy and sign in

```bash
./run.sh
```

Open `http://localhost:9005` in a browser or add it as a server in Mattermost Desktop.

**Email, username, or LDAP login.** Sign in directly on `/login`. The proxy strips `Domain` and `Secure` from `Set-Cookie` for localhost and saves the active session in `session.json` with mode `0600`.

**SSO login.** Standard OAuth and SAML providers enabled on your server appear automatically on `/login`. Click the SSO button to authenticate on the real server in your browser, then paste the final `/login/desktop?server_token=...` URL back into the form. You can also visit `http://localhost:9005/__auth` for a one-click browser bookmarklet or manual cookie paste.

**Custom SSO routes.** If your server uses non-standard OAuth paths or you want custom button labels, set `MM_PROXY_SSO_PROVIDERS` in `session.env`:

```sh
MM_PROXY_SSO_PROVIDERS="Corporate SSO=/oauth/openid/login,GitLab=/oauth/gitlab/login"
```

## Configuration

All runtime settings can go in `session.env` or in the process environment.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MM_SERVICESETTINGS_SITEURL` | required | Upstream Mattermost origin, for example `https://mattermost.example.com` |
| `MM_PROXY_PORT` | `9005` | Localhost port for `proxy.mjs` |
| `MM_PROXY_SSO_PROVIDERS` | unset | Comma-separated `Label=/oauth/path` buttons for `/login` and `/__auth` |
| `MM_DIST_DIR` | `./dist` | Built webapp directory |
| `MM_ALL_TEAMS_LAYOUT_FILE` | `./all-teams-layout.json` | Persisted ALL-mode categories and channel order |
| `MM_SESSION_FILE` | `./session.json` | Persisted session cookies updated on login and cleared on logout or 401 |
| `MM_PROXY_LOG` | `./proxy.log` | Audit log for sends, errors, page loads, and WebSocket drops, rotated at 10 MB |
| `MM_PROXY_LOG_STDOUT` | `0` | Set to `1` (or pass `./run.sh --stdout`) to mirror `proxy.log` lines to stdout |
| `MM_TELEMETRY_LOG` | `./telemetry.jsonl` | Structured client telemetry (stacks, breadcrumbs, heartbeats, blank-screen snapshots), mode `0600` |
| `MM_PROXY_POST_TIMEOUT_MS` | `30000` | Timeout for `POST /api/v4/posts` before returning `504` |
| `MM_PROXY_GET_TIMEOUT_MS` | `30000` | Timeout for `GET`/`HEAD` requests before retrying reused sockets or returning `504` |
| `MM_PROXY_PING_TIMEOUT_MS` | `5000` | Timeout for upstream reachability check before serving HTML |
| `MM_SESSION_TOKEN`, `MM_SESSION_USERID`, `MM_SESSION_CSRF` | empty | Optional manual cookie seed if you do not use `/login` or `/__auth` |

## Rewriting `mattermost://` deep links on macOS

Clicking a `mattermost://` link outside the app sends the upstream hostname to Mattermost Desktop, which opens the real server or prompts you to add it instead of routing to `http://localhost:9005`.

If you use [Hammerspoon](https://www.hammerspoon.org/), you can register it as the default `mattermost://` handler, rewrite the upstream host to `localhost:9005`, and forward the link straight to Mattermost Desktop. Save the snippet below as `~/.hammerspoon/mattermost_links.lua`, replace `mattermost.example.com` with your server's host, and add `require("mattermost_links")` near the top of `~/.hammerspoon/init.lua` before anything else loads `hs.urlevent`.

```lua
local SCHEME = "mattermost"
local MATTERMOST_BUNDLE = "Mattermost.Desktop"
local REWRITES = {
  ["mattermost.example.com"] = "localhost:9005",
}

local rewrites = {}
for k, v in pairs(REWRITES) do
  rewrites[string.lower(k)] = v
end

local function rewriteURL(fullURL)
  if type(fullURL) ~= "string" then return fullURL end
  local prefix, host, rest = fullURL:match("^([Mm][Aa][Tt][Tt][Ee][Rr][Mm][Oo][Ss][Tt]://)([^/?#]+)(.*)$")
  if not prefix then return fullURL end
  local lowerHost = host:lower()
  local bareHost = lowerHost:gsub(":443$", ""):gsub(":80$", "")
  local target = rewrites[lowerHost] or rewrites[bareHost]
  if not target then return fullURL end
  return prefix .. target .. rest
end

-- Capture hs.urlevent's default dispatcher before replacing setCallback so
-- hammerspoon://, http(s)://, and mailto: handlers keep working.
local defaultUrlCallback = nil
if not package.loaded["hs.urlevent"] then
  local lib = require("hs.liburlevent")
  local origSetCallback = lib.setCallback
  lib.setCallback = function(fn)
    defaultUrlCallback = fn
    return origSetCallback(fn)
  end
  require("hs.urlevent")
  lib.setCallback = origSetCallback
end

local urlevent = require("hs.urlevent")

local function handleURL(scheme, event, params, fullURL, senderPID)
  if string.lower(scheme or "") == SCHEME then
    local targetURL = rewriteURL(fullURL)
    if not urlevent.openURLWithBundle(targetURL, MATTERMOST_BUNDLE) then
      hs.alert.show("Failed to open Mattermost link")
    end
    return
  end

  if defaultUrlCallback then
    return defaultUrlCallback(scheme, event, params, fullURL, senderPID)
  end

  if (scheme == "http" or scheme == "https" or scheme == "file") and urlevent.httpCallback then
    return urlevent.httpCallback(scheme, event, params, fullURL, senderPID)
  elseif scheme == "mailto" and urlevent.mailtoCallback then
    return urlevent.mailtoCallback(scheme, event, params, fullURL, senderPID)
  end
end

if hs.application.pathForBundleID(MATTERMOST_BUNDLE) then
  urlevent.setCallback(handleURL)
  local ownBundle = hs.processInfo.bundleID
  if string.lower(urlevent.getDefaultHandler(SCHEME) or "") ~= string.lower(ownBundle) then
    urlevent.setDefaultHandler(SCHEME, ownBundle)
  end
end
```

Reload Hammerspoon to apply it. The script skips registration if Mattermost Desktop is not installed. To undo it later, remove the `require` line and run `hs.urlevent.setDefaultHandler("mattermost", "Mattermost.Desktop")` in the Hammerspoon console.

## Read-only agent access

The project-local `mm` skill uses the proxy's active login. No global installation, cookies or CLI config needed. Start the updated proxy normally and run from this repository:

```sh
.agents/skills/mm/mm me
.agents/skills/mm/mm channels search 'billing migration'
.agents/skills/mm/mm search --channel dev/billing --from me 'migration'
.agents/skills/mm/mm people search 'Alice'
.agents/skills/mm/mm search --dm @alice 'oauth' -n 5
.agents/skills/mm/mm thread POST_ID
```

Use `.agents/skills/mm/mm --help` for filters and other commands. Set `MM_PROXY_PORT` in the CLI environment if the proxy uses a non-default port. No webapp rebuild needed.

Name searches return metadata only, for up to 20 joined channels or 10 users. The first content request locks the agent API to one channel for 15 minutes, shared across CLI processes for that account. The window allows 10 searches, 30 content calls in total and 100 returned posts, including repeats. There is no client reset. The lock lives in proxy memory. A DM must already exist. Post searches use Mattermost's index and recheck channel IDs; no local message index is created. The proxy logs operation, channel ID and status, not search terms or messages.

For a user-approved search of your own messages across a fixed shortlist, the proxy operator can set `MM_AGENT_SELF_SEARCH_CHANNELS` to 1–3 comma-separated channel IDs at startup. This replaces the single-channel lock with that fixed list, shares the same budget, and disables all content operations except `search --from me`. The proxy verifies each returned author ID. The CLI cannot change this list.

This limits accidental browsing, not hostile local processes. The `/__agent/` routes accept only local JSON POSTs with a CLI header and no browser origin. Any local process able to call them can use the current login. An agent with unrestricted shell access could also bypass these limits via the regular proxy. Use OS isolation if you need a security boundary.

## Updating Mattermost

`update.sh` fetches the latest commit of `UPSTREAM_BRANCH`, rebases `public` and then the private commits in `all-teams` onto it, runs `npm ci`, type-checks with `tsc`, runs the patch tests, updates `patches/BASE`, and rebuilds `dist/`:

```bash
./update.sh
```

If your Mattermost server upgrades to a newer release branch, edit `UPSTREAM_BRANCH` in `update.sh` before running it. On a rebase conflict, `update.sh` aborts cleanly and leaves `dist/` untouched.

## Tests

Run proxy tests with Node's built-in test runner:

```bash
node --test proxy.test.mjs
```

Run webapp tests through `test.sh`, never plain `npx jest`. Plain Jest spawns a worker per CPU core and can exhaust laptop RAM on Mattermost's monorepo.

```bash
./test.sh src/utils/all_teams_mode src/components/post_send_status src/components/login/proxy_sso_login.test.tsx
```

## Repo map

- `proxy.mjs`, `agent.mjs` and `proxy.test.mjs`: standalone HTTP and WebSocket proxy, read-only agent API and black-box tests.
- `.agents/skills/mm/`: project-local agent instructions and zero-dependency CLI.
- `patches/`: numbered `git format-patch` series plus `patches/BASE`, exported from `src` branch `public`.
- `patches.local/` (ignored): private patches for one specific server, exported from `public..all-teams`.
- `build.sh`: builds `src/webapp/channels`, swaps `dist/`, and re-exports `patches/*.patch`.
- `run.sh`: loads `session.env` and starts `proxy.mjs`.
- `update.sh`: rebases `src/` onto upstream, verifies, and rebuilds.
- `test.sh`: memory-capped Jest wrapper running with `--maxWorkers=2` and `1G` idle worker limit.
- Ignored local runtime files: `src/`, `patches.local/`, `dist/`, `dist.prev/`, `session.env`, `session.json`, `all-teams-layout.json`, `proxy.log`, `telemetry.jsonl`.
