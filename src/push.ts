// Native push sender — APNs (iOS/macOS/watchOS) + FCM HTTP v1 (Android).
//
// Secrets (wrangler secret put on crons-client-worker):
//   APNS_KEY_ID        Apple key ID (.p8)
//   APNS_TEAM_ID       Apple Developer team ID
//   APNS_AUTH_KEY      contents of the .p8 file (PEM, may contain \n escapes)
//   APNS_TOPIC_IOS     optional override — defaults to the app bundle IDs
//   APNS_TOPIC_MACOS
//   APNS_TOPIC_WATCHOS
//   FCM_SERVICE_ACCOUNT  Firebase service-account JSON (client_email,
//                        private_key, project_id)
//   FCM_PROJECT_ID       optional override — defaults to SA project_id
//
// sendPush(env, tokens, {title, body}) routes each token by platform and
// returns { sent, failed, invalid } — invalid tokens should be disabled in
// device_tokens by the caller.

import { logWarn, errMsg } from "./log.js";

const APNS_HOST = "https://api.push.apple.com";
// Builds run from Xcode get sandbox tokens, refused by the production host.
const APNS_SANDBOX_HOST = "https://api.sandbox.push.apple.com";

type PushPayload = { title: string; body: string; click?: string; kind?: string; id?: string };
const APNS_JWT_TTL_S = 50 * 60; // Apple requires < 60 min
const FCM_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

const BUNDLE_BY_PLATFORM: Record<string, string> = {
  ios: "com.danielersen.lumaris",
  ipados: "com.danielersen.lumaris",
  macos: "com.danielersen.lumaris",
  watchos: "com.danielersen.lumaris.watchkitapp",
};

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data)
    : data instanceof Uint8Array ? data
    : new Uint8Array(data);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const body = String(pem)
    .replace(/\\n/g, "\n")
    .replace(/-----[^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function jwtSign(key: CryptoKey, header: object, payload: object): Promise<string> {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${b64url(sig)}`;
}

async function rsaJwtSign(key: CryptoKey, claims: object): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const sig = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    new TextEncoder().encode(input)
  );
  return `${input}.${b64url(sig)}`;
}

// ---------- APNs ----------

let apnsTokenCache: { token: string; keyId: string; exp: number } | null = null;

async function apnsProviderToken(env): Promise<string | null> {
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_AUTH_KEY) return null;
  // Apple rejects provider tokens renewed more than once every 20 minutes.
  if (apnsTokenCache && apnsTokenCache.keyId === env.APNS_KEY_ID && apnsTokenCache.exp > Date.now()) {
    return apnsTokenCache.token;
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(env.APNS_AUTH_KEY) as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const now = Math.floor(Date.now() / 1000);
  const token = await jwtSign(key, { alg: "ES256", kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: now });
  apnsTokenCache = { token, keyId: env.APNS_KEY_ID, exp: (now + APNS_JWT_TTL_S) * 1000 };
  return token;
}

function apnsTopic(env, platform: string): string | null {
  const override = { ios: env.APNS_TOPIC_IOS, ipados: env.APNS_TOPIC_IOS, macos: env.APNS_TOPIC_MACOS, watchos: env.APNS_TOPIC_WATCHOS }[platform];
  return override || BUNDLE_BY_PLATFORM[platform] || null;
}

async function sendApns(env, token: string, platform: string, payload: PushPayload, silent = false): Promise<{ ok: boolean; invalid?: boolean }> {
  const jwt = await apnsProviderToken(env);
  const topic = apnsTopic(env, platform);
  if (!jwt || !topic) return { ok: false };
  if (!/^[0-9a-f]{32,200}$/i.test(token)) return { ok: false, invalid: true };
  const lumaris: Record<string, string> = { url: payload.click || "lumaris://", kind: payload.kind || "other" };
  if (payload.id) lumaris.id = payload.id;
  const headers: Record<string, string> = {
    authorization: `bearer ${jwt}`,
    "apns-topic": topic,
    "apns-push-type": silent ? "background" : "alert",
    "apns-priority": silent ? "5" : "10",
    "content-type": "application/json",
  };
  // Same id as the local notification: Apple merges both into one.
  if (payload.id) headers["apns-collapse-id"] = payload.id;
  const init = {
    method: "POST",
    headers,
    body: JSON.stringify(silent
      ? { aps: { "content-available": 1 }, lumaris: { ...lumaris, title: payload.title, body: payload.body } }
      : { aps: { alert: { title: payload.title, body: payload.body }, sound: "default" }, lumaris }),
  };
  let status = 0;
  let reason = "";
  for (const host of [APNS_HOST, APNS_SANDBOX_HOST]) {
    const res = await fetch(`${host}/3/device/${token}`, init);
    if (res.status === 200) return { ok: true };
    status = res.status;
    const data: any = await res.json().catch(() => null);
    reason = String(data?.reason || "");
    if (reason !== "BadDeviceToken") break;
  }
  // Only a token refused by both hosts, or unregistered, is dead. Other 400s
  // are configuration errors and must not disable the device.
  if (status === 410 || reason === "BadDeviceToken" || reason === "Unregistered") return { ok: false, invalid: true };
  logWarn("push.apns.failed", { status, detail: reason.slice(0, 200) });
  return { ok: false };
}

// ---------- FCM v1 ----------

let fcmKeyCache: { key: CryptoKey } | null = null;
let fcmTokenCache: { token: string; exp: number } | null = null;

function fcmConfig(env): { clientEmail: string; privateKey: string; projectId: string } | null {
  let sa: any = null;
  try { sa = typeof env.FCM_SERVICE_ACCOUNT === "string" ? JSON.parse(env.FCM_SERVICE_ACCOUNT) : env.FCM_SERVICE_ACCOUNT; } catch { return null; }
  if (!sa?.client_email || !sa?.private_key) return null;
  const projectId = env.FCM_PROJECT_ID || sa.project_id;
  if (!projectId) return null;
  return { clientEmail: sa.client_email, privateKey: sa.private_key, projectId };
}

async function fcmAccessToken(env): Promise<string | null> {
  const cfg = fcmConfig(env);
  if (!cfg) return null;
  if (fcmTokenCache && fcmTokenCache.exp > Date.now() + 60_000) return fcmTokenCache.token;
  if (!fcmKeyCache) {
    fcmKeyCache = {
      key: await crypto.subtle.importKey(
        "pkcs8",
        pemToDer(cfg.privateKey) as BufferSource,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"]
      ),
    };
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = await rsaJwtSign(fcmKeyCache.key, {
    iss: cfg.clientEmail,
    scope: FCM_SCOPE,
    aud: FCM_TOKEN_URL,
    iat: now,
    exp: now + 3600,
  });
  const res = await fetch(FCM_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${assertion}`,
  });
  const data: any = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    logWarn("push.fcm.token_failed", { status: res.status });
    return null;
  }
  fcmTokenCache = { token: data.access_token, exp: now * 1000 + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

async function sendFcm(env, token: string, payload: PushPayload, silent = false): Promise<{ ok: boolean; invalid?: boolean }> {
  const cfg = fcmConfig(env);
  const accessToken = await fcmAccessToken(env);
  if (!cfg || !accessToken) return { ok: false };
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${cfg.projectId}/messages:send`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        ...(silent ? {} : { notification: { title: payload.title, body: payload.body } }),
        data: {
          click: payload.click || "lumaris://",
          kind: payload.kind || "other",
          id: payload.id || "",
          ...(silent ? { title: payload.title, body: payload.body } : {}),
        },
        android: { priority: "HIGH" },
      },
    }),
  });
  if (res.status === 200) return { ok: true };
  const data: any = await res.json().catch(() => null);
  const code = data?.error?.details?.[0]?.errorCode || data?.error?.status;
  if (code === "UNREGISTERED" || code === "INVALID_ARGUMENT" || code === "NOT_FOUND" || res.status === 404) {
    return { ok: false, invalid: true };
  }
  logWarn("push.fcm.failed", { status: res.status, code: code ?? null });
  return { ok: false };
}

// ---------- public ----------

// With the NOTIFICATIONS binding, the Apple key stays on the admin account and
// this worker needs no push secret.
export function pushConfigured(env): boolean {
  if (env.NOTIFICATIONS) return true;
  const apns = !!(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_AUTH_KEY);
  const fcm = !!fcmConfig(env);
  return apns || fcm;
}

export async function sendPush(env, tokens: { platform: string; push_token: string; silent?: boolean }[], payload: PushPayload) {
  const result = { sent: 0, failed: 0, invalid: [] as string[] };
  if (env.NOTIFICATIONS) {
    const supported = ["ios", "ipados", "macos", "watchos", "android"];
    const devices = tokens
      .map(({ platform, push_token, silent }) => ({ platform: String(platform || "").toLowerCase(), push_token, silent: silent === true }))
      .filter((device) => supported.includes(device.platform));
    return devices.length ? env.NOTIFICATIONS.send({ ...payload, devices }) : result;
  }
  const jobs = tokens.map(async (t) => {
    try {
      const platform = String(t.platform || "").toLowerCase();
      let r;
      if (["ios", "ipados", "macos", "watchos"].includes(platform)) {
        r = await sendApns(env, t.push_token, platform, payload, t.silent === true);
      } else if (platform === "android") {
        r = await sendFcm(env, t.push_token, payload, t.silent === true);
      } else {
        return; // windows/unknown — unsupported for now
      }
      if (r.ok) result.sent++;
      else {
        result.failed++;
        if (r.invalid) result.invalid.push(t.push_token);
      }
    } catch (e) {
      result.failed++;
      logWarn("push.token.failed", { error: errMsg(e) });
    }
  });
  await Promise.allSettled(jobs);
  return result;
}
