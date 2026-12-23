# garmin-mcp

A remote [Model Context Protocol](https://modelcontextprotocol.io) server that gives Claude **read-only** access to Garmin Connect health and activity data, through Garmin's official Connect Personal API. It runs as a single Cloudflare Worker.

Ask Claude "how did I sleep this week compared with last month?" or "what was my HRV trend before that race?" and it pulls the numbers itself.

<!-- Screenshot: add docs/screenshot.png showing Claude answering a sleep/HRV question with this connector, then replace this comment with ![Claude using garmin-mcp](docs/screenshot.png) -->

## Architecture

```
Claude ──(MCP over HTTP, OAuth 2.1)──► Cloudflare Worker ──(API key → 24 h bearer)──► Garmin Connect Personal API
                                          │
                                          └── Workers KV: OAuth grants, cached bearer token
```

- **Transport**: MCP streamable HTTP served by `agents/mcp`, with tools defined on the official `@modelcontextprotocol/server` SDK and validated with Zod.
- **Auth to the client**: `@cloudflare/workers-oauth-provider` implements OAuth 2.1 with dynamic client registration, so Claude can add it as a custom connector. The consent page is gated by Microsoft sign-in through Cloudflare Access (signed owner assertion, CSRF token, single-use state).
- **Auth to Garmin**: the long-lived Personal API key is exchanged for a short-lived JWT bearer, cached in KV until shortly before it expires and refreshed once on a 401.
- **Response shaping**: Garmin returns large per-minute arrays and null-padded objects. Tools trim those by default so replies stay small enough for a model's context, with a `detail: true` option for the raw series.
- **Safety**: every tool is annotated `readOnlyHint`; there is no write path to Garmin.

## Tools

| Tool | Returns |
|---|---|
| `garmin_status` | Connection check and profile settings |
| `day_overview` | One day: summary, sleep, HRV and SpO2 together |
| `daily_summaries` | Daily summaries over a range (up to a year) |
| `sleep`, `hrv` | One night in full, or per-night summaries over a range |
| `body_battery`, `stress_trend`, `steps_trend` | Daily trends |
| `heart_rate`, `spo2` | One day's detail |
| `list_activities`, `get_activity` | Workouts and their detail |
| `wellness_activities`, `body_and_nutrition`, `fitness_profile` | Wellness, weight, hydration, food logs, HR zones |
| `garmin_api_get` | Escape hatch: GET any other Personal API path |

## Deploy your own

1. In Garmin Connect, create a Personal API key (Settings → Personal API Token).
2. Deploy the Worker: `npm install && npm run type-check && npx wrangler deploy` (or import the repo in Cloudflare Workers Builds). Wrangler creates the KV namespace on first deploy; pin its id in `wrangler.jsonc` afterwards.
3. Configure GARMIN_API_KEY and protect /authorize with the linked owner Microsoft Access policy. The issuer and audience in src/auth-handler.ts must match this Access app.
4. Set `TIME_ZONE` in `wrangler.jsonc` to your own.
5. In Claude, add a custom connector pointing at `https://garmin-mcp.<your-subdomain>.workers.dev/mcp` and sign in with Microsoft and approve the connection.

Garmin keys expire (30 days to a year); when one does, create a new key and replace the secret. The key is for your own use with tools you run yourself, per Garmin's terms.

## Stack

TypeScript · Cloudflare Workers · Workers KV · Hono · MCP SDK · OAuth 2.1 · Zod
