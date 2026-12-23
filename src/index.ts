/**
 * Personal Garmin Connect MCP server for Claude (read-only).
 *
 * Claude --(OAuth 2.1 via workers-oauth-provider, Microsoft via Cloudflare Access)--> this Worker
 * this Worker --(official Personal API key -> 24 h bearer token)--> personal.connectapi.garmin.com
 */
import { env } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { AuthHandler } from "./auth-handler";
import { Garmin, GarminError } from "./garmin";
import { ICON_URL } from "./icon";
import { secret } from "./secrets";

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function okJson(value: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function fail(err: unknown) {
	const message = err instanceof Error ? err.message : String(err);
	if (!(err instanceof GarminError)) console.error("Tool error:", err);
	return { isError: true, content: [{ type: "text" as const, text: message }] };
}

async function run(fn: () => Promise<unknown>) {
	try {
		return okJson(await fn());
	} catch (err) {
		return fail(err);
	}
}

/**
 * Garmin responses carry big per-minute arrays (heart rate, stress, sleep movement...). Unless detail
 * is requested, replace long arrays of numbers/tuples with a short note so replies stay readable.
 */
function trim(value: unknown, detail: boolean, depth = 0): unknown {
	if (detail || depth > 12) return value;
	if (Array.isArray(value)) {
		const big = value.length > 30;
		const numeric = value.length > 0 && value.every((x) => typeof x !== "object" || Array.isArray(x) || x === null);
		if (big && numeric) return `[${value.length} time-series points omitted; call again with detail=true]`;
		const items = big ? value.slice(0, 30) : value;
		const out = items.map((x) => trim(x, detail, depth + 1));
		if (big) out.push(`[${value.length - 30} more items omitted; call again with detail=true]`);
		return out;
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v === null) continue; // Garmin pads everything with nulls
			out[k] = trim(v, detail, depth + 1);
		}
		return out;
	}
	return value;
}

const tz = () => env.TIME_ZONE || "America/New_York";

/** YYYY-MM-DD in the owner's time zone. */
function today(offsetDays = 0): string {
	const d = new Date(Date.now() + offsetDays * 86400_000);
	return new Intl.DateTimeFormat("en-CA", { timeZone: tz(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function addDays(date: string, n: number): string {
	const d = new Date(date + "T12:00:00Z");
	d.setUTCDate(d.getUTCDate() + n);
	return d.toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
	return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400_000);
}

const DATE = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
	.optional()
	.describe("Date (YYYY-MM-DD). Defaults to today in the owner's time zone.");
const DETAIL = z.boolean().default(false).describe("Include raw per-minute time series (large).");

function range(start: string | undefined, end: string | undefined, maxDays: number, defaultDays = 7) {
	const e = end ?? today();
	const s = start ?? addDays(e, -(defaultDays - 1));
	const span = daysBetween(s, e);
	if (span < 0) throw new GarminError("start must be on or before end.");
	if (span >= maxDays) throw new GarminError(`Range too long: ${span + 1} days (max ${maxDays}).`);
	return { s, e };
}

/** Run a call, returning {error} instead of throwing, so one missing metric doesn't sink an overview. */
async function soft<T>(p: Promise<T>): Promise<T | { error: string }> {
	try {
		return await p;
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

// ---------------------------------------------------------------------------
// MCP server
// ---------------------------------------------------------------------------

function createServer() {
	const server = new McpServer({
		name: "Personal Garmin Connect",
		version: "0.2.0",
		// Shown next to this connector in Claude's connector list.
		icons: [{ src: ICON_URL, mimeType: "image/png", sizes: ["256x256"] }],
	});
	const props = getMcpAuthContext()?.props as { owner?: boolean } | undefined;
	if (!props?.owner) return server;

	const g = new Garmin(env.OAUTH_KV, secret(env, "GARMIN_API_KEY"));

	/** Register a read-only tool whose handler returns data (errors become tool errors). */
	const tool = <S extends z.ZodObject<any>>(
		name: string,
		title: string,
		description: string,
		schema: S,
		fn: (args: z.infer<S>) => Promise<unknown>,
	) =>
		server.registerTool(name, { title, description, inputSchema: schema, annotations: READ_ONLY }, ((args: z.infer<S>) =>
			run(() => fn(args))) as any);

	tool(
		"garmin_status",
		"Garmin link status",
		"Check the connection to Garmin's Personal API: gets a token and reads profile settings. Use first if other tools fail.",
		z.object({}),
		async () => {
			const settings = await g.get("/userprofile-service/userprofile/settings");
			return { linked: true, token: g.tokenInfo(), timeZone: tz(), profileSettings: trim(settings, false) };
		},
	);

	tool(
		"day_overview",
		"Day overview",
		"One-call snapshot of a day: daily summary (steps, calories, heart rate, stress, Body Battery, intensity minutes), sleep for the night ending that date, overnight HRV, and SpO2. Best starting point for 'how did I sleep / recover' questions.",
		z.object({ date: DATE }),
		async ({ date }) => {
			const d = date ?? today();
			const [summary, sleep, hrv, spo2] = await Promise.all([
				soft(g.get("/usersummary-service/v2/dailysummaries", { startDate: d, endDate: d })),
				soft(g.get("/sleep-service/sleep/dailySleep", { date: d })),
				soft(g.get(`/hrv-service/hrv/${d}`)),
				soft(g.get(`/wellness-service/wellness/daily/spo2acclimation/${d}`)),
			]);
			return trim({ date: d, summary, sleep, hrv, spo2 }, false);
		},
	);

	tool(
		"daily_summaries",
		"Daily summaries (trend)",
		"Daily summaries (steps, calories, resting HR, stress, Body Battery, intensity minutes...) for each day in a range. Default last 7 days, max 366. Good for trends and correlations.",
		z.object({ start: DATE, end: DATE }),
		async ({ start, end }) => {
			const { s, e } = range(start, end, 366);
			return trim(await g.get("/usersummary-service/v2/dailysummaries", { startDate: s, endDate: e }), false);
		},
	);

	tool(
		"sleep",
		"Sleep detail",
		"Full sleep record for the night ending on a date: stages, scores, respiration, SpO2, restlessness. With start+end instead: per-night sleep summaries (max 31 nights).",
		z.object({ date: DATE, start: DATE, end: DATE, detail: DETAIL }),
		async ({ date, start, end, detail }) => {
			if (start || end) {
				const { s, e } = range(start, end, 31);
				return trim(await g.get("/sleep-service/sleep/dailySleepSummariesByDate", { startDate: s, endDate: e }), detail);
			}
			return trim(await g.get("/sleep-service/sleep/dailySleep", { date: date ?? today() }), detail);
		},
	);

	tool(
		"hrv",
		"Heart rate variability",
		"Overnight HRV. With date: that night's summary and readings. With start+end: daily HRV summaries across the range (max 31 days).",
		z.object({ date: DATE, start: DATE, end: DATE, detail: DETAIL }),
		async ({ date, start, end, detail }) => {
			if (start || end) {
				const { s, e } = range(start, end, 31);
				return trim(await g.get(`/hrv-service/hrv/daily/${s}/${e}`), detail);
			}
			return trim(await g.get(`/hrv-service/hrv/${date ?? today()}`), detail);
		},
	);

	tool(
		"body_battery",
		"Body Battery",
		"Daily Body Battery reports (charged, drained, highs/lows, events) for a range. Default last 7 days, max 31.",
		z.object({ start: DATE, end: DATE, detail: DETAIL }),
		async ({ start, end, detail }) => {
			const { s, e } = range(start, end, 31);
			return trim(await g.get("/wellness-service/wellness/bodyBattery/reports/daily", { startDate: s, endDate: e }), detail);
		},
	);

	tool(
		"stress_trend",
		"Daily stress",
		"Daily stress statistics for a range. Default last 7 days, max 28.",
		z.object({ start: DATE, end: DATE }),
		async ({ start, end }) => {
			const { s, e } = range(start, end, 28);
			return trim(await g.get(`/usersummary-service/stats/stress/daily/${s}/${e}`), false);
		},
	);

	tool(
		"steps_trend",
		"Daily steps",
		"Steps, distance and step goal per day for a range. Default last 7 days, max 28.",
		z.object({ start: DATE, end: DATE }),
		async ({ start, end }) => {
			const { s, e } = range(start, end, 28);
			return trim(await g.get(`/usersummary-service/stats/steps/daily/${s}/${e}`), false);
		},
	);

	tool(
		"heart_rate",
		"Heart rate (one day)",
		"Heart rate for one day: resting, min, max, and the all-day curve with detail=true.",
		z.object({ date: DATE, detail: DETAIL }),
		async ({ date, detail }) => trim(await g.get("/wellness-service/wellness/dailyHeartRate", { date: date ?? today() }), detail),
	);

	tool(
		"spo2",
		"Pulse ox (SpO2)",
		"SpO2 and altitude-acclimation data for one day.",
		z.object({ date: DATE, detail: DETAIL }),
		async ({ date, detail }) => trim(await g.get(`/wellness-service/wellness/daily/spo2acclimation/${date ?? today()}`), detail),
	);

	tool(
		"list_activities",
		"List activities",
		"Recorded activities (runs, walks, rides, strength...), newest first. Optional date range and activity type (e.g. running, walking, cycling, strength_training, hiking).",
		z.object({
			start_date: DATE,
			end_date: DATE,
			activity_type: z.string().regex(/^[a-z_]+$/).optional(),
			limit: z.number().int().min(1).max(100).default(20),
			offset: z.number().int().min(0).default(0),
		}),
		async ({ start_date, end_date, activity_type, limit, offset }) => {
			const list = await g.get("/activitylist-service/activities/search/activities", {
				start: offset,
				limit,
				startDate: start_date,
				endDate: end_date,
				activityType: activity_type,
			});
			if (!Array.isArray(list)) return trim(list, false);
			return list.map((a: any) =>
				trim(
					{
						id: a.activityId,
						name: a.activityName,
						type: a.activityType?.typeKey,
						start: a.startTimeLocal,
						durationMin: typeof a.duration === "number" ? Math.round(a.duration / 60) : undefined,
						distanceKm: typeof a.distance === "number" ? +(a.distance / 1000).toFixed(2) : undefined,
						avgHr: a.averageHR,
						maxHr: a.maxHR,
						kcal: a.calories,
						elevGainM: a.elevationGain,
						aerobicTE: a.aerobicTrainingEffect,
						anaerobicTE: a.anaerobicTrainingEffect,
						trainingLoad: a.activityTrainingLoad,
						steps: a.steps,
					},
					false,
				),
			);
		},
	);

	tool(
		"get_activity",
		"Activity detail",
		"Full summary of one activity by id (from list_activities), plus any structured workout attached to it.",
		z.object({ id: z.number().int().positive(), detail: DETAIL }),
		async ({ id, detail }) => {
			const [activity, workouts] = await Promise.all([
				g.get(`/activity-service/activity/${id}`),
				soft(g.get(`/activity-service/activity/${id}/workouts`)),
			]);
			return trim({ activity, workouts }, detail);
		},
	);

	tool(
		"wellness_activities",
		"Wellness activity summaries",
		"Wellness activity summaries (auto-detected movement, etc.) for a range. Default last 7 days, max 31.",
		z.object({ start: DATE, end: DATE }),
		async ({ start, end }) => {
			const { s, e } = range(start, end, 31);
			return trim(await g.get(`/wellnessactivity-service/activity/summary/range/${s}/${e}`), false);
		},
	);

	tool(
		"body_and_nutrition",
		"Weight, hydration and food logs",
		"Weigh-ins and weight goals (range, default last 30 days, max 366), hydration (max 31 days of the range), and food logs for the end date if you log food in Garmin Connect.",
		z.object({ start: DATE, end: DATE }),
		async ({ start, end }) => {
			const { s, e } = range(start, end, 366, 30);
			const hs = daysBetween(s, e) >= 31 ? addDays(e, -30) : s;
			const [weight, weightGoals, hydration, foodLogs] = await Promise.all([
				soft(g.get(`/weight-service/weight/range/${s}/${e}`, { includeAll: "true" })),
				soft(g.get(`/goal-service/goal/user/effective/weightgoal/${s}/${e}`)),
				soft(g.get(`/usersummary-service/stats/hydration/daily/${hs}/${e}`)),
				soft(g.get(`/nutrition-service/food/logs/${e}`)),
			]);
			return trim({ weight, weightGoals, hydration, foodLogs }, false);
		},
	);

	tool(
		"fitness_profile",
		"Fitness age and heart-rate zones",
		"Fitness age for a date and the current heart-rate zone settings.",
		z.object({ date: DATE }),
		async ({ date }) => {
			const [fitnessAge, hrZones] = await Promise.all([
				soft(g.get(`/fitnessage-service/fitnessage/v2/${date ?? today()}`)),
				soft(g.get("/biometric-service/heartRateZones/v2")),
			]);
			return trim({ fitnessAge, hrZones }, false);
		},
	);

	tool(
		"garmin_api_get",
		"Raw Personal API read",
		"Escape hatch: GET any Garmin Personal API path (see developer.garmin.com/gc-developer-program/personal/swagger-docs) when no dedicated tool fits. Read-only. Put query values in params, not the path.",
		z.object({
			path: z.string().regex(/^\/[A-Za-z0-9_\-./]+$/, "A path like /service-name/..."),
			params: z.record(z.string(), z.string()).optional(),
			detail: DETAIL,
		}),
		async ({ path, params, detail }) => trim(await g.get(path, params), detail),
	);

	return server;
}

// ---------------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------------

const mcpHandler = createMcpHandler(createServer);

export default new OAuthProvider({
	apiRoute: "/mcp",
	apiHandler: {
		fetch(request: Request, bindings: Env, ctx: ExecutionContext) {
			return mcpHandler(request, bindings, ctx);
		},
	},
	defaultHandler: AuthHandler as any,
	authorizeEndpoint: "/authorize",
	tokenEndpoint: "/token",
	clientRegistrationEndpoint: "/register",
	allowPlainPKCE: false,
	scopesSupported: ["mcp"],
	// Access tokens rotate hourly; the grant itself doesn't expire, so no forced reconnects.
	refreshTokenTTL: undefined,
	clientRegistrationTTL: undefined,
});
