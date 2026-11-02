/**
 * Client for Garmin's official Connect Personal API (launched Oct 2026).
 * Mirrors github.com/garmin/connect-personal-api-python (Apache-2.0):
 *   - token: POST {BASE}/personalapitoken-service/personal-api/personal-api-key/token
 *            with "Authorization: ApiKey <key>"; the response body is a JWT valid ~24 h.
 *   - data:  GET {BASE}/<path> with "Authorization: Bearer <jwt>".
 * The API key is the GARMIN_API_KEY secret; the bearer token is cached in KV.
 */

const BASE = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const TOKEN_KEY = "garmin:bearer";
const REFRESH_WINDOW_S = 3600; // same 1-hour early refresh as Garmin's client

export class GarminError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

interface CachedToken {
	token: string;
	exp: number; // seconds since epoch
	keyHash: string; // so a new API key invalidates the cache
}

function jwtExp(token: string): number {
	try {
		const part = token.split(".")[1];
		const b64 = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
		const exp = Number(JSON.parse(atob(b64)).exp);
		if (Number.isFinite(exp)) return exp;
	} catch {
		/* fall through */
	}
	throw new GarminError("Garmin's token endpoint didn't return a JWT with an expiry.");
}

async function sha256(s: string): Promise<string> {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class Garmin {
	private token: CachedToken | null = null;

	constructor(
		private kv: KVNamespace,
		private apiKey: string | undefined,
	) {}

	/** Current bearer token, exchanging the API key for a new one when needed. */
	async bearer(force = false): Promise<CachedToken> {
		const key = this.apiKey?.trim();
		if (!key) {
			throw new GarminError(
				"No Garmin API key. Create one at connect.garmin.com/app/settings/personalApiToken and save it as the GARMIN_API_KEY secret on the Worker.",
				401,
			);
		}
		const keyHash = await sha256(key);
		const now = Date.now() / 1000;
		if (!force) {
			const t = this.token ?? (await this.kv.get<CachedToken>(TOKEN_KEY, "json"));
			if (t && t.keyHash === keyHash && t.exp - now > REFRESH_WINDOW_S) return (this.token = t);
		}
		const r = await fetch(BASE + TOKEN_PATH, {
			method: "POST",
			headers: { Accept: "*/*", Authorization: `ApiKey ${key}` },
		});
		const body = (await r.text()).trim();
		if (!r.ok) {
			throw new GarminError(
				r.status === 401 || r.status === 403
					? `Garmin rejected the API key (HTTP ${r.status}). It may have expired or been deleted; create a new one and update GARMIN_API_KEY.`
					: `Garmin token request failed (HTTP ${r.status}): ${body.slice(0, 200)}`,
				r.status,
			);
		}
		const exp = jwtExp(body);
		this.token = { token: body, exp, keyHash };
		// Expire the KV copy with the token itself.
		await this.kv.put(TOKEN_KEY, JSON.stringify(this.token), { expirationTtl: Math.max(60, Math.floor(exp - now)) });
		return this.token;
	}

	/** GET a Personal API path. Returns parsed JSON, or null when empty. */
	async get(path: string, params?: Record<string, string | number | undefined>): Promise<any> {
		if (!/^\/[A-Za-z0-9_\-./]+$/.test(path) || path.split("/").includes("..")) {
			throw new GarminError(`Invalid API path: ${path}`);
		}
		const url = new URL(BASE + path);
		for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));

		const send = (token: string) => fetch(url, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } });
		let r = await send((await this.bearer()).token);
		if (r.status === 401) r = await send((await this.bearer(true)).token);

		const text = await r.text();
		if (!r.ok) {
			if (r.status === 429) throw new GarminError("Garmin is rate limiting requests (HTTP 429). Try again in a bit.", 429);
			throw new GarminError(`Garmin ${path} returned HTTP ${r.status}: ${text.slice(0, 300)}`, r.status);
		}
		if (!text) return null;
		try {
			return JSON.parse(text);
		} catch {
			throw new GarminError(`Garmin returned non-JSON for ${path}: ${text.slice(0, 200)}`, r.status);
		}
	}

	tokenInfo() {
		return this.token ? { expires: new Date(this.token.exp * 1000).toISOString() } : null;
	}
}
