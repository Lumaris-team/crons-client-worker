// Hourly security check on the login_attempts journal written by
// authentication-client-worker into the shared settings D1.
//
// Three detections, each gated by a user preference stored in
// workspace_prefs (settings → Sécurité, keys `security.alert_*`,
// absent = enabled):
//
//   security.alert_failed_logins  → burst of failed logins over 24 h
//   security.alert_rate_limited   → login attempts rejected by rate-limit
//   security.alert_new_ip         → successful login from a network never
//                                   seen in the last 30 days
//
// Alerts go to the in-app notification centre (account_notifications),
// same format as the AI-model alerts. The network column only holds the
// SHA-256 fingerprint of the IP — no raw address is ever stored.

const KIND_FAILED = "security_failed_logins";
const KIND_RATE_LIMITED = "security_rate_limited";
const KIND_NEW_IP = "security_new_ip";
const DEDUPE_DAYS = 7;

const FAILED_THRESHOLD = 10;   // échecs sur 24 h
const RATE_LIMITED_THRESHOLD = 3; // rejets rate-limit sur 24 h
const KNOWN_IP_WINDOW_DAYS = 30;

const SETTINGS_LINK = "/pages/settings#sec-security";

async function resolveUserId(env): Promise<string | null> {
  const pref = await env.settings.prepare(
    "SELECT user_id FROM workspace_prefs LIMIT 1"
  ).first().catch(() => null);
  if (pref?.user_id) return String(pref.user_id);
  // Repli : le compte est écrit dans le journal dès qu'un secret est lu.
  const att = await env.settings.prepare(
    "SELECT account FROM login_attempts WHERE account IS NOT NULL ORDER BY created_at DESC LIMIT 1"
  ).first().catch(() => null);
  return att?.account ? String(att.account) : null;
}

async function loadPrefs(env, userId): Promise<Record<string, boolean>> {
  const { results } = await env.settings.prepare(
    `SELECT setting, value FROM workspace_prefs
      WHERE user_id = ? AND setting LIKE 'security.alert_%'
        AND (active IS NULL OR active != '0')`
  ).bind(userId).all().catch(() => ({ results: [] }));
  const prefs: Record<string, boolean> = {};
  for (const row of (results || []) as any[]) {
    try { prefs[String(row.setting)] = JSON.parse(row.value) !== false; }
    catch { prefs[String(row.setting)] = true; }
  }
  return prefs;
}

async function alreadyNotified(env, userId, kind): Promise<boolean> {
  const dup = await env.settings.prepare(
    `SELECT 1 AS found FROM account_notifications
      WHERE user_id = ? AND kind = ? AND created_at > datetime('now', ?)
      LIMIT 1`
  ).bind(userId, kind, `-${DEDUPE_DAYS} days`).first();
  return !!dup;
}

async function notify(env, userId, kind, title, body) {
  if (await alreadyNotified(env, userId, kind)) return false;
  await env.settings.prepare(
    `INSERT INTO account_notifications (id, user_id, kind, title, body, link, created_at)
     VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
  ).bind(crypto.randomUUID(), userId, kind, title, body, SETTINGS_LINK).run();
  return true;
}

export async function checkSecurity(env) {
  if (!env.settings) return { skipped: "settings binding missing" };

  // La table est créée paresseusement par l'auth worker au premier login.
  const table = await env.settings.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'login_attempts'"
  ).first().catch(() => null);
  if (!table) return { skipped: "login_attempts table missing" };

  const userId = await resolveUserId(env);
  if (!userId) return { skipped: "user_id unresolved" };
  const prefs = await loadPrefs(env, userId);
  const enabled = (key: string) => prefs[`security.alert_${key}`] !== false;

  const stats: any = {};

  if (enabled("failed_logins")) {
    const row = await env.settings.prepare(
      `SELECT COUNT(*) AS c, COUNT(DISTINCT network) AS nets
         FROM login_attempts
        WHERE outcome != 'success' AND created_at > datetime('now', '-1 day')`
    ).first();
    stats.failed24h = row?.c ?? 0;
    if (stats.failed24h >= FAILED_THRESHOLD) {
      const body = `${stats.failed24h} connexion(s) ont échoué au cours des dernières 24 h depuis ${row?.nets ?? 0} réseau(x) distinct(s). Si ce n'était pas vous, changez votre mot de passe et déconnectez tous les appareils dans Réglages → Sécurité.`;
      if (await notify(env, userId, KIND_FAILED, "Tentatives de connexion échouées", body)) stats.notifiedFailed = true;
    }
  }

  if (enabled("rate_limited")) {
    const row = await env.settings.prepare(
      `SELECT COUNT(*) AS c FROM login_attempts
        WHERE outcome = 'rate_limited' AND created_at > datetime('now', '-1 day')`
    ).first();
    stats.rateLimited24h = row?.c ?? 0;
    if (stats.rateLimited24h >= RATE_LIMITED_THRESHOLD) {
      const body = `${stats.rateLimited24h} tentative(s) de connexion ont été bloquées car trop de requêtes sont arrivées depuis le même réseau. Si vous étiez bloqué vous-même, réessayez dans quelques minutes.`;
      if (await notify(env, userId, KIND_RATE_LIMITED, "Connexions bloquées", body)) stats.notifiedRateLimited = true;
    }
  }

  if (enabled("new_ip")) {
    const rows = await env.settings.prepare(
      `SELECT DISTINCT network, channel FROM login_attempts
        WHERE outcome = 'success' AND created_at > datetime('now', '-1 day')
          AND network NOT IN (
            SELECT DISTINCT network FROM login_attempts
             WHERE outcome = 'success'
               AND created_at <= datetime('now', '-1 day')
               AND created_at > datetime('now', ?)
          )`
    ).bind(`-${KNOWN_IP_WINDOW_DAYS + 1} days`).all().catch(() => ({ results: [] }));
    const fresh = (rows?.results || []) as any[];
    stats.newNetworks24h = fresh.length;
    if (fresh.length > 0) {
      const via = fresh.some((r) => r.channel === "app") ? "application mobile" : "site web";
      const body = `Une connexion réussie a eu lieu depuis un réseau jamais utilisé auparavant (via ${via}). Si ce n'était pas vous, changez votre mot de passe et déconnectez tous les appareils dans Réglages → Sécurité.`;
      if (await notify(env, userId, KIND_NEW_IP, "Connexion depuis un nouvel appareil", body)) stats.notifiedNewIp = true;
    }
  }

  return stats;
}
