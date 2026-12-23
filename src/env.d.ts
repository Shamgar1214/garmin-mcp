// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them. Declare them here.
interface __BaseEnv_Env {
	/** Garmin Connect Personal API key (connect.garmin.com/app/settings/personalApiToken). */
	GARMIN_API_KEY: string;
}
