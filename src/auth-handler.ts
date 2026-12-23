import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { FAVICON_ICO, ICON_PNG } from "./icon";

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

// Check the signed Access assertion on both the approval form and submission.
const issuer = "https://dry-hall-9d79.cloudflareaccess.com";
const keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
app.use("/authorize", async (c, next) => {
	const token = c.req.header("Cf-Access-Jwt-Assertion");
	if (!token) return c.text("Microsoft sign-in required", 401);
	try {
		const { payload } = await jwtVerify(token, keys, {
			issuer, audience: "9000a3ce77d2a5765f23d37a94599526bea69b7afdb802d43dafcb4ce89eae20",
			algorithms: ["RS256"], requiredClaims: ["exp", "sub"],
		});
		if (payload.email !== "owner@chandelle-signin.invalid" || payload.common_name) {
			return c.text("Owner account required", 403);
		}
	} catch {
		return c.text("Could not verify Microsoft sign-in", 403);
	}
	await next();
});

app.get("/authorize", async (c) => {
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
			description: "Read-only access to your Garmin health and activity data. Signed in with Microsoft through Cloudflare Access.",
		},
		setCookie,
		state: { stateToken },

	});
});

app.post("/authorize", async (c) => {
	try {
		const form = await c.req.raw.formData();
		const { clearCookie } = validateCSRFToken(form, c.req.raw);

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

function htmlMessage(message: string, status: number) {
	const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Garmin MCP</title>
<link rel="icon" type="image/png" href="/icon.png">
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 16px;line-height:1.5">
<h1 style="font-size:1.2rem">Couldn't connect</h1><p>${sanitizeText(message)}</p></body>`;
	return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export { app as AuthHandler };
