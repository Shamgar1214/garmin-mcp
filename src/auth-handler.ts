/**
 * Browser-facing routes.
 *  - /authorize: the consent screen Claude sends you to. Approving needs the owner passphrase
 *    (OWNER_SECRET). Garmin access itself uses the GARMIN_API_KEY secret, so there's no upstream sign-in.
 */
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { FAVICON_ICO, ICON_PNG } from "./icon";
import { secret } from "./secrets";
import {
	createOAuthState,
	generateCSRFProtection,
	OAuthError,
	renderApprovalDialog,
	sanitizeText,
	validateCSRFToken,
} from "./workers-oauth-utils";

const app = new Hono<{ Bindings: Env & { OAUTH_PROVIDER: OAuthHelpers } }>();

app.get("/", (c) => c.text("Personal Garmin Connect MCP server (read-only). Connect it from Claude at /mcp."));

app.get("/icon.png", () =>
	new Response(ICON_PNG, {
		headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
	}),
);

app.get("/favicon.ico", () =>
	new Response(FAVICON_ICO, {
		headers: { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" },
	}),
);

const PASSPHRASE_HTML = `
<label style="display:block;margin:16px 0">
  Owner passphrase:
  <input type="password" name="passphrase" required autocomplete="current-password"
         style="display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:8px">
</label>`;

app.get("/authorize", async (c) => {
	if (!secret(c.env, "OWNER_SECRET")) return htmlMessage("This server isn't set up yet: the OWNER_SECRET secret is missing.", 503);

	let oauthReqInfo: AuthRequest;
	try {
		oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	} catch {
		return htmlMessage("That isn't a valid sign-in link. Start the connection from Claude's connector settings.", 400);
	}
	if (!oauthReqInfo.clientId) return c.text("Invalid request", 400);

	// The request is kept server-side; the form only carries an opaque one-time token.
	const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
	const { token: csrfToken, setCookie } = generateCSRFProtection();
	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId),
		csrfToken,
		server: {
			name: "Personal Garmin Connect",
			description: "Read-only access to your Garmin health and activity data. Enter the owner passphrase to approve.",
		},
		setCookie,
		state: { stateToken },
		extraFormHtml: PASSPHRASE_HTML,
	});
});

app.post("/authorize", async (c) => {
	try {
		const form = await c.req.raw.formData();
		const { clearCookie } = validateCSRFToken(form, c.req.raw);

		if (!(await safeEqual(String(form.get("passphrase") ?? ""), secret(c.env, "OWNER_SECRET") ?? ""))) {
			await new Promise((r) => setTimeout(r, 1500)); // slow down guessing
			return htmlMessage("Wrong passphrase. Go back and try again.", 403);
		}

		let stateToken: string | undefined;
		try {
			stateToken = JSON.parse(atob(String(form.get("state") ?? ""))).stateToken;
		} catch {
			/* fall through */
		}
		if (!stateToken || !/^[0-9a-f-]{36}$/.test(stateToken)) return c.text("Invalid state", 400);
		const key = `oauth:state:${stateToken}`;
		const stored = await c.env.OAUTH_KV.get(key);
		if (!stored) return htmlMessage("This approval page expired. Start the connection again from Claude.", 400);
		await c.env.OAUTH_KV.delete(key);
		const oauthReqInfo = JSON.parse(stored) as AuthRequest;

		const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
			metadata: { label: "owner" },
			props: { owner: true },
			request: oauthReqInfo,
			scope: oauthReqInfo.scope,
			userId: "owner",
		});
		return new Response(null, { status: 302, headers: { Location: redirectTo, "Set-Cookie": clearCookie } });
	} catch (error) {
		if (error instanceof OAuthError) return error.toResponse();
		console.error("POST /authorize error:", error);
		return c.text("Internal server error", 500);
	}
});

async function safeEqual(a: string, b: string): Promise<boolean> {
	if (!a || !b) return false;
	const enc = new TextEncoder();
	const [ha, hb] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(a)),
		crypto.subtle.digest("SHA-256", enc.encode(b)),
	]);
	return (crypto.subtle as any).timingSafeEqual(ha, hb);
}

function htmlMessage(message: string, status: number) {
	const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Garmin MCP</title>
<link rel="icon" type="image/png" href="/icon.png">
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;line-height:1.5">
<h1 style="font-size:1.2rem">Couldn't connect</h1><p>${sanitizeText(message)}</p></body>`;
	return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export { app as AuthHandler };
