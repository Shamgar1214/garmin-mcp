# garmin-mcp

Personal, **read-only** remote MCP server that lets Claude read your Garmin Connect health and
activity data through Garmin's official **Connect Personal API** (launched October 2026).

```
Claude --(OAuth 2.1, owner passphrase)--> this Worker --(Personal API key -> 24 h bearer)--> personal.connectapi.garmin.com
```

Same deploy pattern as `outlook-onedrive-mcp`: pushing to `main` auto-deploys through Cloudflare Workers Builds.

## Setup

1. **Garmin key**: sign in at <https://connect.garmin.com/app/settings/personalApiToken>, choose **Create Key**,
   accept the terms, pick an expiry (30 days to 1 year) and copy the key. It is shown only once.
2. **Cloudflare**: Workers & Pages → Create → Import a repository → this repo. After the first deploy, in
   Worker → Settings → Variables and Secrets add two **secrets**:
   - `GARMIN_API_KEY`: the key from step 1
   - `OWNER_SECRET`: a long random passphrase you'll type once when connecting Claude
3. **Claude**: Settings → Connectors → Add custom connector → `https://garmin-mcp.<your-subdomain>.workers.dev/mcp`.
   Approve with the passphrase.
4. Pin the auto-created KV namespace id in `wrangler.jsonc` (Workers & Pages → KV) so it never changes.

## Tools (all read-only)

| Tool | What |
|---|---|
| `garmin_status` | Checks the key works; profile settings |
| `day_overview` | Daily summary + sleep + HRV + SpO2 for one date |
| `daily_summaries` | Daily summaries over a range (≤ 366 days): trends |
| `sleep` | One night in full, or per-night summaries (≤ 31) |
| `hrv` | One night, or daily HRV over a range (≤ 31) |
| `body_battery` | Daily reports (≤ 31) |
| `stress_trend`, `steps_trend` | Daily stats (≤ 28) |
| `heart_rate`, `spo2` | One day |
| `list_activities`, `get_activity` | Activities and their detail |
| `wellness_activities` | Wellness activity summaries (≤ 31) |
| `body_and_nutrition` | Weight, weight goals, hydration, food logs |
| `fitness_profile` | Fitness age, HR zones |
| `garmin_api_get` | GET any other Personal API path |

Large per-minute time series are omitted unless a tool is called with `detail: true`.

## Notes

- **Key expiry**: Garmin emails about a week before the key expires. Create a new one (that deletes the
  old) and replace `GARMIN_API_KEY`. Until then, tools report that the key was rejected.
- Garmin's terms: the key is for your own use with tools you run yourself; don't share it.
- Endpoints mirror Garmin's official client, <https://github.com/garmin/connect-personal-api-python>.
  Swagger: <https://developer.garmin.com/gc-developer-program/personal/swagger-docs/>.
- Training readiness, training status and respiration aren't in the Personal API (as of Nov 2026).
