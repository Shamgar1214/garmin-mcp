/**
 * Read a secret by name, also accepting the dashed spelling (GARMIN-API-KEY for GARMIN_API_KEY),
 * since the Cloudflare dashboard happily stores either and secrets can't be renamed there.
 */
export function secret(env: object, name: "GARMIN_API_KEY" | "OWNER_SECRET"): string | undefined {
	const e = env as Record<string, unknown>;
	const v = e[name] ?? e[name.replace(/_/g, "-")];
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}
