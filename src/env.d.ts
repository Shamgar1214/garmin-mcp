// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them. Declare them here.
interface __BaseEnv_Env {
	/** Owner passphrase: approves Claude's connection on /authorize. */
	OWNER_SECRET: string;
	/** Garmin Connect Personal API key (connect.garmin.com/app/settings/personalApiToken). */
	GARMIN_API_KEY: string;
}
