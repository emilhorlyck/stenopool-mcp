# stenopool-mcp (prototype)

Ask natural-language questions about your own diabetes device data in Stenopool. Read-only, with no dosing advice.

> **Unofficial prototype.** Not affiliated with Steno Diabetes Center, Line Systems or Tidepool, and provided as is, with no responsibility taken for its use. See [Disclaimer](#disclaimer).

**Status:** demo mode works on synthetic data. Live mode has never been run against Stenopool. Stenopool has no public API documentation, so its API paths and login are assumptions taken from Tidepool and `minsp-mcp`.

## Try it (demo)

```sh
bun install
claude mcp add --scope user stenopool -- bun "$PWD/src/server-stdio.ts"
```

Then ask, for example: "How have my nights been the last 30 days compared with the month before?"

## Share it as an MCP bundle (Claude Desktop)

```sh
./scripts/build-bundle.sh   # → dist/stenopool.mcpb
```

The recipient double-clicks `stenopool.mcpb` (or drags it into Claude Desktop → Settings → Extensions). It runs on the Node that ships with Claude Desktop, so they don't need Bun. Live mode, the URLs and the MitID username are settings in the extension. Without them it runs in demo mode.

## Remote (Vercel, demo only)

`api/mcp.ts` serves the same tools over Streamable HTTP on Vercel's Bun runtime, stateless, at `/mcp`. It always runs in demo mode: there is no auth in front of it and no per-person session store, so live mode is not available there.

```sh
vercel deploy --prod
claude mcp add --transport http stenopool-demo https://<your-deployment>/mcp
```

## Tools

| Tool | Purpose |
|---|---|
| `get_data_coverage`, `list_devices` | How complete the data is, and from which devices |
| `get_glucose_summary` | Time in range, GMI and variability, with hour, weekday and comparison filters |
| `get_glucose_pattern` | Percentiles by hour or weekday |
| `find_glucose_episodes` | Lows and highs |
| `get_insulin_carb_summary` | Logged insulin and carbs |
| `get_device_events` | Alarms, site and reservoir changes |
| `get_day_timeline` | One day in order |
| `login`, `login_status`, `logout`, `diagnose_connection` | Session and connection checks |

Pump settings are left out on purpose. There's no user id parameter, so a session can only read its own data.

## Live mode (experimental, your own account only)

| Variable | Meaning |
|---|---|
| `STENOPOOL_MODE=live` | Enables live mode |
| `STENOPOOL_API_URL` | Base URL of the API, as seen in your browser's network tab |
| `STENOPOOL_LOGIN_URL` | URL that starts the patient MitID login |
| `STENOPOOL_SESSION_TOKEN` | Optional: `x-tidepool-session-token` from your own signed-in browser session |
| `STENOPOOL_USER_ID` | Optional, if `/auth/user` isn't available |
| `STENOPOOL_MITID_USERNAME` | Optional |

Call `diagnose_connection` first. It reports only status codes.

This automates a login Stenopool hasn't approved, so ask Steno or Line Systems before relying on it, and never use it for anyone else's account. For a real service, get an approved API and identity integration. The session is stored 0600 in `~/.config/stenopool-mcp`. MCP results go to whichever AI model your client uses, so real data leaves your machine when you use a cloud model.

MitID code in `src/vendor/mitid-auth` is adapted from `Casperjuel/aula-mcp` (MIT), via `minsp-mcp`, with its names changed. See its `NOTICE.md`.

## Disclaimer

This is an unofficial, experimental prototype. It is not affiliated with, endorsed by or sponsored by Steno Diabetes Center Copenhagen, Line Systems, Tidepool or any Danish health authority. *Stenopool*, *Tidepool* and *MitID* belong to their respective owners, and the names are used here only to identify what this software talks to.

It is provided "as is", without warranty of any kind, and the authors take no responsibility for how it is used or for any consequence of using it. It is not a medical device and gives no medical advice. Its numbers may be wrong or incomplete, so never base a treatment, dosing or other health decision on them. Talk to your care team instead.
