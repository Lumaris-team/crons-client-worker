import { notifyPush } from "./jobs/notify.js";
import { purgeOldTasks } from "./jobs/purge.js";
import { purgeTrash } from "./jobs/trash_purge.js";
import { resetRecurringTasks } from "./jobs/recurrence.js";
import { checkAiModels } from "./jobs/ai_models.js";
import { checkSecurity } from "./jobs/security.js";
import { logInfo, logWarn, logError, errMsg, job } from "./log.js";

// crons-client-worker — internal cron worker for Lumaris.
//
// This worker is NOT meant to be reached from the public internet
// (workers_dev: false). It runs entirely on Cloudflare Cron Triggers:
//
//   "0 * * * *"  hourly  → archive tasks/events >7j vers la corbeille
//   "0 2 * * *"  daily   → trigger update-client-account via service binding
//
// Service bindings used:
//   UPDATER    → update-client-account (worker redeploy trigger)
//   TIMETABLE  → D1 "timetable"        (tasks / events purge + device_tokens)
//   SETTINGS   → D1 "settings"         (workspace_prefs + account_notifications)
//   AI_CLIENT  → ai-client-worker      (live AI model catalogs)
//
// Push secrets (optional until configured): APNS_KEY_ID, APNS_TEAM_ID,
// APNS_AUTH_KEY (+ APNS_TOPIC_* overrides), FCM_SERVICE_ACCOUNT.
// The /run?job=notify endpoint is the push relay used after an ED feed import;
// this worker owns no ED polling or credential storage.

const CRON_MIDNIGHT = "0 0 * * *";
const CRON_HOURLY = "0 * * * *";
const CRON_DAILY = "0 2 * * *";

async function runHourlyJobs(env) {
  const t0 = Date.now();
  // ED change detection now runs only when a device submits a filtered feed.
  // A second server poller would duplicate mirror writes and notifications.
  const purge = await job("purge", () => purgeOldTasks(env)).catch((e) => ({ error: errMsg(e) }));
  // Journal des logins → alertes sécurité dans le centre de notifications.
  const security = await job("security", () => checkSecurity(env)).catch((e) => ({ error: errMsg(e) }));
  logInfo("cron.hourly.done", { ms: Date.now() - t0, purge: !!(purge as any)?.error, security: !!(security as any)?.error });
  return { purge, security };
}

async function runDailyJobs(env) {
  const t0 = Date.now();
  // Recurring reset must run BEFORE the updater trigger so a redeploy of
  // this very worker can't kill it mid-flight.
  let recurrence = null;
  try {
    recurrence = await job("recurrence", () => resetRecurringTasks(env));
  } catch (e) {
    recurrence = { error: errMsg(e) || "recurrence reset failed" };
  }

  // Warns users whose chosen AI model disappeared from its provider catalog.
  const aiModels = await job("ai-models", () => checkAiModels(env)).catch((e) => ({ error: errMsg(e) || "ai model check failed" }));

  // The updater keeps this service-binding request open until its chained
  // deployment pass has a result. Scheduled handlers may wait up to 15 min;
  // the updater's HTTP handler has no wall-time limit while this stays open.
  let updater;
  try {
    const res: any = await job("updater-trigger", () => env.UPDATER.fetch("https://updater.internal/api/internal/all", {
      method: "POST",
    }));
    const report = await res.json().catch(() => ({}));
    updater = { status: res.status, completed: report?.completed === true };
    if (!res.ok || report?.completed === false) {
      updater.error = report?.error || `updater returned HTTP ${res.status}`;
      logWarn("cron.daily.updater_failed", { error: updater.error });
    }
  } catch (e) {
    updater = { error: errMsg(e) || "updater trigger failed" };
    logWarn("cron.daily.updater_failed", { error: updater.error });
  }
  logInfo("cron.daily.done", {
    ms: Date.now() - t0,
    recurrence_error: !!(recurrence as any)?.error,
    ai_models_error: !!(aiModels as any)?.error,
    updater_status: updater?.status ?? null,
  });
  return { recurrence, aiModels, updater };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== "https://crons.internal") return new Response(null, {status:404});

    // Health check — only reachable through bindings / wrangler dev.
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true, worker: "crons-client-worker" });
    }

    // Manual trigger for debugging (internal binding calls only).
    if (url.pathname === "/run" && request.method === "POST") {
      const which = url.searchParams.get("job") || "all";
      const t0 = Date.now();
      try {
        let result;
        if (which === "purge") result = await job("purge", () => purgeOldTasks(env));
        else if (which === "trash") result = await job("trash", () => purgeTrash(env));
        else if (which === "notify") {
          const payload = await request.json().catch(() => ({}));
          result = await job("notify", () => notifyPush(env, payload || {}));
        }
        else if (which === "ai-models") result = await job("ai-models", () => checkAiModels(env));
        else if (which === "security") result = await job("security", () => checkSecurity(env));
        else if (which === "update") result = await runDailyJobs(env);
        else if (which === "all") result = { hourly: await runHourlyJobs(env), daily: await runDailyJobs(env) };
        else return Response.json({ ok:false, error:"unknown_job" }, { status:404 });
        logInfo("cron.manual.done", { job: which, ms: Date.now() - t0 });
        return Response.json({ ok: true, result });
      } catch (e) {
        logError("cron.manual.failed", { job: which, error: errMsg(e) });
        return Response.json({ ok: false, error: errMsg(e) }, { status: 500 });
      }
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  async scheduled(event, env) {
    const cron = event.cron;
    const t0 = Date.now();
    logInfo("cron.scheduled.start", { cron });
    try {
      if (cron === CRON_MIDNIGHT) {
        await job("trash", () => purgeTrash(env));
      } else if (cron === CRON_DAILY) {
        await runDailyJobs(env);
      } else {
        await runHourlyJobs(env);
      }
      logInfo("cron.scheduled.done", { cron, ms: Date.now() - t0 });
    } catch (e) {
      logError("cron.scheduled.failed", { cron, ms: Date.now() - t0, error: errMsg(e) });
      throw e;
    }
  },
};
