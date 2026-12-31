const FLEET_API = "https://fleet-api.prd.na.vn.cloud.tesla.com";
const AUTH_URL = "https://auth.tesla.com/oauth2/v3/authorize";
const TOKEN_URL = "https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token";
const SCOPES = "openid offline_access vehicle_device_data";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/status") {
      const cached = await env.TESLA_KV.get("public_status");
      if (!cached) {
        return new Response(
          JSON.stringify({ error: "No data cached yet. Authorize via /auth/start first." }),
          { status: 503, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } }
        );
      }

      return new Response(cached, {
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60, s-maxage=300",
        },
      });
    }

    if (url.pathname === "/api/debug") {
      return handleDebug(env);
    }

    if (url.pathname === "/auth/start") {
      return handleAuthStart(env, url);
    }

    if (url.pathname === "/callback") {
      return handleCallback(request, env, url, ctx);
    }

    if (url.pathname === "/.well-known/appspecific/com.tesla.3p.public-key.pem") {
      if (!env.TESLA_PUBLIC_KEY_PEM) {
        return new Response("Public key not configured", { status: 404 });
      }
      return new Response(env.TESLA_PUBLIC_KEY_PEM, {
        status: 200,
        headers: {
          "Content-Type": "application/x-pem-file; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS_HEADERS });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSync(env));
  },
};

function getRedirectUri(env, url) {
  return env.TESLA_REDIRECT_URI || `${url.origin}/callback`;
}

async function handleDebug(env) {
  const [lastErrorRaw, tokenExpiresAt, hasAccess, hasRefresh, hasStatus] = await Promise.all([
    env.TESLA_KV.get("last_sync_error"),
    env.TESLA_KV.get("token_expires_at"),
    env.TESLA_KV.get("access_token").then((v) => Boolean(v)),
    env.TESLA_KV.get("refresh_token").then((v) => Boolean(v)),
    env.TESLA_KV.get("public_status").then((v) => Boolean(v)),
  ]);

  return new Response(
    JSON.stringify(
      {
        kvPresence: {
          access_token: hasAccess,
          refresh_token: hasRefresh,
          public_status: hasStatus,
        },
        tokenExpiresAt: tokenExpiresAt ? new Date(Number(tokenExpiresAt)).toISOString() : null,
        lastSyncError: lastErrorRaw ? JSON.parse(lastErrorRaw) : null,
      },
      null,
      2
    ),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
  );
}

async function handleAuthStart(env, url) {
  const state = crypto.randomUUID();
  const redirectUri = getRedirectUri(env, url);

  const authUrl = new URL(AUTH_URL);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", env.TESLA_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", SCOPES);
  authUrl.searchParams.set("state", state);

  const headers = new Headers({ Location: authUrl.toString() });
  headers.append(
    "Set-Cookie",
    `tesla_oauth_state=${state}; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=600`
  );

  return new Response(null, { status: 302, headers });
}

async function handleCallback(request, env, url, ctx) {
  const cookies = parseCookies(request.headers.get("Cookie") || "");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");

  if (error) {
    return new Response(`OAuth error: ${error}`, { status: 400 });
  }

  if (!code || !state || !cookies.tesla_oauth_state || cookies.tesla_oauth_state !== state) {
    return new Response("Invalid or expired OAuth state.", { status: 400 });
  }

  const redirectUri = getRedirectUri(env, url);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET,
    code,
    redirect_uri: redirectUri,
    audience: FLEET_API,
  });

  const tokenRes = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!tokenRes.ok) {
    const details = await tokenRes.text();
    await recordSyncError(env, "token_exchange", tokenRes.status, details);
    return new Response(`Token exchange failed (${tokenRes.status}): ${details}`, { status: 502 });
  }

  const tokens = await tokenRes.json();
  await storeTokens(env, tokens);
  ctx.waitUntil(runSync(env));

  const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8" });
  headers.append(
    "Set-Cookie",
    "tesla_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/callback; Max-Age=0"
  );

  return new Response("Tesla OAuth connected. Tokens saved to KV and initial sync started.", {
    status: 200,
    headers,
  });
}

async function refreshTeslaToken(env) {
  const refreshToken = await env.TESLA_KV.get("refresh_token");
  if (!refreshToken) {
    throw new Error("Missing refresh_token in KV. Visit /auth/start first.");
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET,
    refresh_token: refreshToken,
  });

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    throw new Error(`Token refresh failed: ${res.status} ${await res.text()}`);
  }

  const data = await res.json();
  await storeTokens(env, data);
  return data.access_token;
}

async function storeTokens(env, tokens) {
  await env.TESLA_KV.put("access_token", tokens.access_token);
  if (tokens.refresh_token) {
    await env.TESLA_KV.put("refresh_token", tokens.refresh_token);
  }
  await env.TESLA_KV.put(
    "token_expires_at",
    String(Date.now() + (tokens.expires_in || 28800) * 1000)
  );
}

function parseCookies(header) {
  return header.split(";").reduce((acc, part) => {
    const [k, ...v] = part.trim().split("=");
    if (k) acc[k] = decodeURIComponent(v.join("="));
    return acc;
  }, {});
}

async function recordSyncError(env, step, status, details) {
  const errPayload = {
    step,
    status,
    details: String(details || "").slice(0, 500),
    occurredAt: new Date().toISOString(),
  };
  await env.TESLA_KV.put("last_sync_error", JSON.stringify(errPayload));
  console.error("Tesla sync error:", JSON.stringify(errPayload));
}

function buildStatusPayload(d, source) {
  const now = new Date().toISOString();
  return {
    vehicleState: source === "cached" ? "asleep" : "online",
    dataSource: source,
    updatedAt: now,
    lastCheckedAt: now,
    batteryLevel: d.charge_state?.battery_level ?? null,
    chargingState: d.charge_state?.charging_state ?? "Unknown",
    estRangeKm: d.charge_state?.battery_range
      ? Math.round(d.charge_state.battery_range * 1.60934)
      : null,
    chargeLimitSoc: d.charge_state?.charge_limit_soc ?? null,
    chargerPowerKw: d.charge_state?.charger_power ?? 0,
    insideTempC: d.climate_state?.inside_temp ?? null,
    outsideTempC: d.climate_state?.outside_temp ?? null,
    odometerKm: d.vehicle_state?.odometer
      ? Math.round(d.vehicle_state.odometer * 1.60934)
      : null,
    carVersion: d.vehicle_state?.car_version?.split(" ")[0] ?? "Unknown",
    locked: d.vehicle_state?.locked ?? null,
  };
}

async function runSync(env) {
  try {
    if (!env.TESLA_VIN) {
      await recordSyncError(env, "config", 0, "Missing TESLA_VIN secret");
      return;
    }

    let accessToken = await env.TESLA_KV.get("access_token");
    const expiresAt = Number((await env.TESLA_KV.get("token_expires_at")) || 0);

    if (!accessToken || Date.now() > expiresAt - 30 * 60 * 1000) {
      accessToken = await refreshTeslaToken(env);
    }

    const endpoints = "charge_state;climate_state;vehicle_state";
    const headers = { Authorization: `Bearer ${accessToken}` };

    const liveRes = await fetch(
      `${FLEET_API}/api/1/vehicles/${env.TESLA_VIN}/vehicle_data?endpoints=${endpoints}`,
      { headers }
    );

    if (liveRes.ok) {
      const data = await liveRes.json();
      if (!data?.response) {
        await recordSyncError(env, "vehicle_data_parse", liveRes.status, JSON.stringify(data));
        return;
      }
      await env.TESLA_KV.put("public_status", JSON.stringify(buildStatusPayload(data.response, "live")));
      await env.TESLA_KV.delete("last_sync_error");
      return;
    }

    const liveBody = await liveRes.text();

    if (liveRes.status === 408) {
      const cachedRes = await fetch(
        `${FLEET_API}/api/1/vehicles/${env.TESLA_VIN}/vehicle_data_cached?endpoints=${endpoints}`,
        { headers }
      );

      if (cachedRes.ok) {
        const data = await cachedRes.json();
        if (!data?.response) {
          await recordSyncError(env, "vehicle_data_cached_parse", cachedRes.status, JSON.stringify(data));
          return;
        }
        await env.TESLA_KV.put("public_status", JSON.stringify(buildStatusPayload(data.response, "cached")));
        await env.TESLA_KV.delete("last_sync_error");
        return;
      }

      const cachedBody = await cachedRes.text();
      await recordSyncError(
        env,
        "vehicle_data_cached",
        cachedRes.status,
        `live=408; cached=${cachedBody}`
      );

      const existingRaw = await env.TESLA_KV.get("public_status");
      if (existingRaw) {
        const existing = JSON.parse(existingRaw);
        existing.vehicleState = "asleep";
        existing.lastCheckedAt = new Date().toISOString();
        await env.TESLA_KV.put("public_status", JSON.stringify(existing));
      }
      return;
    }

    await recordSyncError(env, "vehicle_data", liveRes.status, liveBody);
  } catch (err) {
    await recordSyncError(env, "runSync_exception", 0, err?.stack || err?.message || String(err));
  }
}
