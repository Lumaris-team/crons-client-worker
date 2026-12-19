import { checkHomeworks } from "./jobs/homeworks.js";
import { checkGrades } from "./jobs/grades.js";
import { notifyPush } from "./jobs/notify.js";
import { purgeOldTasks } from "./jobs/purge.js";
import { purgeTrash } from "./jobs/trash_purge.js";
import { resetRecurringTasks } from "./jobs/recurrence.js";
import { checkAiModels } from "./jobs/ai_models.js";

// crons-client-worker — internal cron worker for Lumaris.
//
// This worker is NOT meant to be reached from the public internet
// (workers_dev: false). It runs entirely on Cloudflare Cron Triggers:
//
//   "0 * * * *"  hourly  → archive tasks/events >7j vers la corbeille
//                        (ED grades/homeworks sync moved to
//                        ed-client-worker's own 30-min EDsync cycle)
//   "0 2 * * *"  daily   → trigger update-client-account via service binding
//
// Service bindings used:
//   ED_CLIENT  → ed-client-worker      (kept for manual /run?job=* debugging)
//   UPDATER    → update-client-account (worker redeploy trigger)
//   TIMETABLE  → D1 "timetable"        (tasks / events purge + device_tokens)
//   SCHOOL_DATA→ D1 "school_data"      (homeworks + ed_marks tables)
//   SETTINGS   → D1 "settings"         (workspace_prefs + account_notifications)
//   AI_CLIENT  → ai-client-worker      (live AI model catalogs)
//
// Push secrets (optional until configured): APNS_KEY_ID, APNS_TEAM_ID,
// APNS_AUTH_KEY (+ APNS_TOPIC_* overrides), FCM_SERVICE_ACCOUNT.
// The /run?job=notify endpoint is the push relay used by ed-client-worker's
// EDsync — it owns no ED polling anymore.

const CRON_MIDNIGHT = "0 0 * * *";
const CRON_HOURLY = "0 * * * *";
const CRON_DAILY = "0 2 * * *";

async function runHourlyJobs(env) {
  // ED grades/homeworks detection moved into ed-client-worker's EDsync
  // (every 30 min, session-warm). Running both would double-write ed_marks
  // and double-notify — signatures have no unique constraint.
  const purge = await purgeOldTasks(env).catch((e) => ({ error: e?.message }));
  return { purge };
}

async function runDailyJobs(env) {
  // Recurring reset must run BEFORE the updater trigger so a redeploy of
  // this very worker can't kill it mid-flight.
  let recurrence = null;
  try {
    recurrence = await resetRecurringTasks(env);
  } catch (e) {
    recurrence = { error: e?.message || "recurrence reset failed" };
  }

  // Warns users whose chosen AI model disappeared from its provider catalog.
  const aiModels = await checkAiModels(env).catch((e) => ({ error: e?.message || "ai model check failed" }));

  // Fire-and-forget trigger: the updater answers 202 immediately and fans
  // out every job (workers, D1 schema, AI gateways, subjects) as parallel
  // self-requests — each leg runs in its own invocation via ctx.waitUntil.
  let updater;
  try {
    const res = await env.UPDATER.fetch("https://updater.internal/api/internal/all", {
      method: "POST",
    });
    updater = { status: res.status };
  } catch (e) {
    updater = { error: e?.message || "updater trigger failed" };
  }
  return { recurrence, aiModels, updater };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Health check — only reachable through bindings / wrangler dev.
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, worker: "crons-client-worker" });
    }

    // Manual trigger for debugging (internal binding calls only).
    if (url.pathname === "/run" && request.method === "POST") {
      const which = url.searchParams.get("job") || "all";
      try {
        let result;
        if (which === "homeworks") result = await checkHomeworks(env);
        else if (which === "grades") result = await checkGrades(env);
        else if (which === "purge") result = await purgeOldTasks(env);
        else if (which === "trash") result = await purgeTrash(env);
        else if (which === "notify") {
          const payload = await request.json().catch(() => ({}));
          result = await notifyPush(env, payload || {});
        }
        else if (which === "ai-models") result = await checkAiModels(env);
        else if (which === "update") result = await runDailyJobs(env);
        else result = { hourly: await runHourlyJobs(env), daily: await runDailyJobs(env) };
        return Response.json({ ok: true, result });
      } catch (e) {
        return Response.json({ ok: false, error: e?.message }, { status: 500 });
      }
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        if (event.cron === CRON_MIDNIGHT) {
          const result = await purgeTrash(env);
          console.log("[crons-client-worker] midnight trash purge:", JSON.stringify(result));
          return;
        }
        if (event.cron === CRON_DAILY) {
          const result = await runDailyJobs(env);
          console.log("[crons-client-worker] daily updater trigger:", JSON.stringify(result));
          return;
        }
        const result = await runHourlyJobs(env);
        console.log(`[crons-client-worker] hourly (${event.cron}):`, JSON.stringify(result));
      })().catch((e) => {
        console.error("[crons-client-worker] scheduled error:", e?.stack || e);
        throw e;
      })
    );
  },
};
