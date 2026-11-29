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

const APNS_HOST = "https://api.push.apple.com";
const APNS_JWT_TTL_S = 50 * 60; // Apple requires < 60 min
const FCM_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

const BUNDLE_BY_PLATFORM: Record<string, string> = {
  ios: "com.danielersen.lumaris",
  ipados: "com.danielersen.lumaris",
  macos: "com.danielersen.lumaris.mac",
  watchos: "com.danielersen.lumaris.watch",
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

let apnsKeyCache: { key: CryptoKey; exp: number } | null = null;

async function apnsProviderToken(env): Promise<string | null> {
  if (!env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_AUTH_KEY) return null;
  if (apnsKeyCache && apnsKeyCache.exp > Date.now()) {
    // Re-sign anyway — cheap enough and avoids clock edge cases.
  }
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToDer(env.APNS_AUTH_KEY) as BufferSource,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const now = Math.floor(Date.now() / 1000);
  return jwtSign(key, { alg: "ES256", kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: now });
}

function apnsTopic(env, platform: string): string | null {
  const override = { ios: env.APNS_TOPIC_IOS, ipados: env.APNS_TOPIC_IOS, macos: env.APNS_TOPIC_MACOS, watchos: env.APNS_TOPIC_WATCHOS }[platform];
  return override || BUNDLE_BY_PLATFORM[platform] || null;
}

async function sendApns(env, token: string, platform: string, payload: { title: string; body: string; click?: string }): Promise<{ ok: boolean; invalid?: boolean }> {
  const jwt = await apnsProviderToken(env);
  const topic = apnsTopic(env, platform);
  if (!jwt || !topic) return { ok: false };
  const res = await fetch(`${APNS_HOST}/3/device/${token}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${jwt}`,
      "apns-topic": topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      aps: {
        alert: { title: payload.title, body: payload.body },
        sound: "default",
      },
      lumaris: { url: payload.click || "lumaris://" },
    }),
  });
  if (res.status === 200) return { ok: true };
  // 400 BadDeviceToken / 410 Unregistered → token is dead.
  if (res.status === 400 || res.status === 410) return { ok: false, invalid: true };
  const text = await res.text().catch(() => "");
  console.error(`APNs ${res.status} for ${platform}:`, text.slice(0, 300));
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
    console.error("FCM token exchange failed:", res.status, JSON.stringify(data)?.slice(0, 300));
    return null;
  }
  fcmTokenCache = { token: data.access_token, exp: now * 1000 + (data.expires_in || 3600) * 1000 };
  return data.access_token;
}

async function sendFcm(env, token: string, payload: { title: string; body: string; click?: string }): Promise<{ ok: boolean; invalid?: boolean }> {
  const cfg = fcmConfig(env);
  const accessToken = await fcmAccessToken(env);
  if (!cfg || !accessToken) return { ok: false };
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${cfg.projectId}/messages:send`, {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: payload.title, body: payload.body },
        data: { click: payload.click || "lumaris://" },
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
  console.error(`FCM ${res.status}:`, JSON.stringify(data)?.slice(0, 300));
  return { ok: false };
}

// ---------- public ----------

export function pushConfigured(env): boolean {
  const apns = !!(env.APNS_KEY_ID && env.APNS_TEAM_ID && env.APNS_AUTH_KEY);
  const fcm = !!fcmConfig(env);
  return apns || fcm;
}

export async function sendPush(env, tokens: { platform: string; push_token: string }[], payload: { title: string; body: string; click?: string }) {
  const result = { sent: 0, failed: 0, invalid: [] as string[] };
  const jobs = tokens.map(async (t) => {
    try {
      const platform = String(t.platform || "").toLowerCase();
      let r;
      if (["ios", "ipados", "macos", "watchos"].includes(platform)) {
        r = await sendApns(env, t.push_token, platform, payload);
      } else if (platform === "android") {
        r = await sendFcm(env, t.push_token, payload);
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
      console.error(`push send failed (${t.platform}):`, e?.message || e);
    }
  });
  await Promise.allSettled(jobs);
  return result;
}
