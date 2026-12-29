// Push relay — ed-client-worker's EDsync posts {kind, id, title, body, click}
// here after detecting new grades or cancelled/modified courses. This worker
// owns the APNs/FCM secrets and the device_tokens table (TIMETABLE D1), so the
// send stays in one place.
//
// Student devices follow the account preference `notifications.push` stored in
// settings.workspace_prefs. Parent devices keep their choices locally: they get
// a silent push and decide on the device whether to show it.

import { sendPush, pushConfigured } from "../push.js";
import { logWarn, errMsg } from "../log.js";

export const PUSH_SETTING = "notifications.push";
const KINDS = new Set(["marks", "courses", "homeworks"]);
const PARENT_KINDS = new Set(["marks", "courses"]);

export function studentAllows(value: any, kind: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  if (value.enabled === false) return false;
  return !KINDS.has(kind) || value[kind] !== false;
}

async function studentPreference(env): Promise<any> {
  const db = env.settings || env.SETTINGS;
  if (!db) return null;
  try {
    const row = await db.prepare(
      "SELECT value FROM workspace_prefs WHERE setting = ? AND active != '0' ORDER BY updated_at DESC LIMIT 1"
    ).bind(PUSH_SETTING).first();
    return row?.value ? JSON.parse(row.value) : null;
  } catch (e) {
    logWarn("push.preference.failed", { error: errMsg(e) });
    return null;
  }
}

async function activeDevices(env): Promise<any[]> {
  try {
    const { results } = await env.TIMETABLE.prepare(
      "SELECT platform, push_token, audience FROM device_tokens WHERE disabled = 0"
    ).all();
    return results || [];
  } catch {
    // The audience column is added by update-client-account. Until then only
    // student devices can be registered.
    const { results } = await env.TIMETABLE.prepare(
      "SELECT platform, push_token FROM device_tokens WHERE disabled = 0"
    ).all();
    return results || [];
  }
}

export async function notifyPush(env, payload: {
  title?: string; body?: string; click?: string; kind?: string; id?: string; exclude?: string;
}) {
  if (!env.TIMETABLE) return { skipped: "TIMETABLE binding missing" };
  const title = String(payload?.title || "").slice(0, 120);
  const body = String(payload?.body || "").slice(0, 1000);
  if (!title || !body) return { error: "title and body required" };
  if (!pushConfigured(env)) return { skipped: "push not configured" };

  const kind = KINDS.has(String(payload?.kind)) ? String(payload.kind) : "other";
  const id = /^[A-Za-z0-9._-]{1,64}$/.test(String(payload?.id || "")) ? String(payload.id) : undefined;
  // The device that ran the import shows the alert itself.
  const exclude = typeof payload?.exclude === "string" ? payload.exclude : "";

  const devices = await activeDevices(env);
  const allowed = studentAllows(await studentPreference(env), kind);
  const targets = devices
    .filter((device) => device.push_token !== exclude)
    .filter((device) => device.audience === "parent" ? PARENT_KINDS.has(kind) : allowed)
    .map((device) => ({
      platform: device.platform,
      push_token: device.push_token,
      silent: device.audience === "parent",
    }));
  if (targets.length === 0) return { skipped: "no eligible devices" };

  const push = await sendPush(env, targets, {
    title,
    body,
    kind,
    id,
    click: typeof payload?.click === "string" ? payload.click.slice(0, 200) : undefined,
  });

  // Disable tokens APNs/FCM reported as dead.
  if (push.invalid?.length) {
    const ph = push.invalid.map(() => "?").join(",");
    await env.TIMETABLE.prepare(
      `UPDATE device_tokens SET disabled = 1, last_seen = ? WHERE push_token IN (${ph})`
    ).bind(new Date().toISOString(), ...push.invalid).run();
  }
  return { sent: push.sent, failed: push.failed, disabled: push.invalid.length };
}
