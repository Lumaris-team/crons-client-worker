// Generic push relay — ed-client-worker's EDsync posts {title, body, click}
// here after detecting new grades or cancelled courses. This worker owns the
// APNs/FCM secrets and the device_tokens table (TIMETABLE D1), so the send
// stays in one place.

import { sendPush, pushConfigured } from "../push.js";

export async function notifyPush(env, payload: { title?: string; body?: string; click?: string }) {
  if (!env.TIMETABLE) return { skipped: "TIMETABLE binding missing" };
  const title = String(payload?.title || "").slice(0, 120);
  const body = String(payload?.body || "").slice(0, 1000);
  if (!title || !body) return { error: "title and body required" };
  if (!pushConfigured(env)) return { skipped: "push not configured" };

  const { results: tokens } = await env.TIMETABLE.prepare(
    "SELECT platform, push_token FROM device_tokens WHERE disabled = 0"
  ).all();
  if (!tokens || tokens.length === 0) return { skipped: "no registered devices" };

  const push = await sendPush(env, tokens as any, {
    title,
    body,
    click: typeof payload?.click === "string" ? payload.click.slice(0, 200) : undefined,
  });

  // Disable tokens APNs/FCM reported as dead.
  if (push.invalid?.length) {
    const ph = push.invalid.map(() => "?").join(",");
    await env.TIMETABLE.prepare(
      `UPDATE device_tokens SET disabled = 1, last_seen = ? WHERE push_token IN (${ph})`
    ).bind(new Date().toISOString(), ...push.invalid).run();
  }
  return push;
}
