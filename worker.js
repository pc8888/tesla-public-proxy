const DEFAULT_API_BASE = "https://fleet-api.prd.na.vn.cloud.tesla.com";
const AUTH_BASE = "https://auth.tesla.com/oauth2/v3";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Sync-Key",
  "Cache-Control": "no-store",
};

const KV_KEYS = {
  accessToken: "access_token",
  refreshToken: "refresh_token",
  tokenExpiresAt: "token_expires_at",
  oauthState: "oauth_state",
  publicStatus: "public_status",
  lastSyncError: "last_sync_error",
  lastSyncAt: "last_sync_at",
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function milesToKm(val) {
  return typeof val === "number" && Number.isFinite(val)
    ? Number((val * 1.60934).toFixed(1))
    : null;
}

function getApiBase(env) {
  return (env.TESLA_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function getRedirectUri(request, env) {
  if (env.TESLA_REDIRECT_URI) return env.TESLA_REDIRECT_URI;
  const url = new URL(request.url);
  return `${url.origin}/auth/callback`;
}

async function getValidAccessToken(env, forceRefresh = false) {
  const now = Date.now();
  let accessToken = await env.TESLA_KV.get(KV_KEYS.accessToken);
  const refreshToken = await env.TESLA_KV.get(KV_KEYS.refreshToken);
  const expiresAtRaw = await env.TESLA_KV.get(KV_KEYS.tokenExpiresAt);
  const expiresAt = expiresAtRaw ? Number(expiresAtRaw) : 0;

  if (!forceRefresh && accessToken && expiresAt > now + 60_000) {
    return accessToken;
  }

  if (!refreshToken) {
    throw new Error("Missing refresh_token in TESLA_KV; complete /auth/start first");
  }

  const res = await fetch(`${AUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.TESLA_CLIENT_ID,
      client_secret: env.TESLA_CLIENT_SECRET,
      refresh_token: refreshToken,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed (${res.status}): ${text}`);
  }

  const payload = await res.json();
  accessToken = payload.access_token;
  const nextRefresh = payload.refresh_token || refreshToken;
  const nextExpiresAt = now + (Number(payload.expires_in) || 3600) * 1000;

  await Promise.all([
    env.TESLA_KV.put(KV_KEYS.accessToken, accessToken),
    env.TESLA_KV.put(KV_KEYS.refreshToken, nextRefresh),
    env.TESLA_KV.put(KV_KEYS.tokenExpiresAt, String(nextExpiresAt)),
  ]);

  return accessToken;
}

async function teslaFetch(env, path, init = {}, retryAuth = true) {
  const token = await getValidAccessToken(env, false);
  const url = `${getApiBase(env)}${path}`;

  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });

  if (res.status === 401 && retryAuth) {
    const freshToken = await getValidAccessToken(env, true);
    return fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${freshToken}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
  }

  return res;
}

function buildPublicStatus(vehicleData, prev = {}, source = "live") {
  const d = vehicleData?.response ?? vehicleData ?? {};
  const c = d.charge_state ?? {};
  const cl = d.climate_state ?? {};
  const v = d.vehicle_state ?? {};
  const dr = d.drive_state ?? {};
  const cfg = d.vehicle_config ?? {};

  const prevCharge = prev.charge ?? {};
  const prevClimate = prev.climate ?? {};
  const prevDrive = prev.drive ?? {};
  const prevVehicle = prev.vehicle ?? {};
  const prevConfig = prev.config ?? {};

  const rawRangeMi = c.est_battery_range ?? c.battery_range;
  const estRangeKm =
    typeof rawRangeMi === "number" ? milesToKm(rawRangeMi) : prevCharge.estRangeKm ?? null;

  const idealRangeKm =
    typeof c.ideal_battery_range === "number"
      ? milesToKm(c.ideal_battery_range)
      : prevCharge.idealRangeKm ?? null;

  const odometerKm =
    typeof v.odometer === "number" ? milesToKm(v.odometer) : prevDrive.odometerKm ?? null;

  return {
    updatedAt: new Date().toISOString(),
    dataSource: source,
    vehicleName: d.display_name ?? prev.vehicleName ?? "Tesla Model Y",
    vehicleState: d.state ?? prev.vehicleState ?? "online",
    apiVersion: v.api_version ?? prev.apiVersion ?? null,
    firmwareVersion: v.car_version ?? prev.firmwareVersion ?? null,

    charge: {
      batteryLevel: c.battery_level ?? prevCharge.batteryLevel ?? null,
      usableBatteryLevel: c.usable_battery_level ?? prevCharge.usableBatteryLevel ?? null,
      chargeLimitSoc: c.charge_limit_soc ?? prevCharge.chargeLimitSoc ?? null,
      chargeLimitSocMin: c.charge_limit_soc_min ?? prevCharge.chargeLimitSocMin ?? null,
      chargeLimitSocMax: c.charge_limit_soc_max ?? prevCharge.chargeLimitSocMax ?? null,
      chargingState: c.charging_state ?? prevCharge.chargingState ?? null,
      chargerPowerKw: c.charger_power ?? prevCharge.chargerPowerKw ?? null,
      chargerVoltage: c.charger_voltage ?? prevCharge.chargerVoltage ?? null,
      chargerActualCurrent: c.charger_actual_current ?? prevCharge.chargerActualCurrent ?? null,
      chargerPhases: c.charger_phases ?? prevCharge.chargerPhases ?? null,
      chargeRateMph: c.charge_rate ?? prevCharge.chargeRateMph ?? null,
      timeToFullChargeHrs: c.time_to_full_charge ?? prevCharge.timeToFullChargeHrs ?? null,
      chargeEnergyAddedKwh: c.charge_energy_added ?? prevCharge.chargeEnergyAddedKwh ?? null,
      connChargeCable: c.conn_charge_cable ?? prevCharge.connChargeCable ?? null,
      fastChargerPresent: c.fast_charger_present ?? prevCharge.fastChargerPresent ?? null,
      fastChargerType: c.fast_charger_type ?? prevCharge.fastChargerType ?? null,
      batteryHeaterOn: c.battery_heater_on ?? prevCharge.batteryHeaterOn ?? null,
      preconditioningEnabled: c.preconditioning_enabled ?? prevCharge.preconditioningEnabled ?? null,
      scheduledChargingMode: c.scheduled_charging_mode ?? prevCharge.scheduledChargingMode ?? null,
      chargePortDoorOpen: c.charge_port_door_open ?? prevCharge.chargePortDoorOpen ?? null,
      chargePortLatch: c.charge_port_latch ?? prevCharge.chargePortLatch ?? null,
      estRangeKm,
      idealRangeKm,
      packCurrent: c.battery_current ?? prevCharge.packCurrent ?? null,
      packVoltage: c.pack_voltage ?? prevCharge.packVoltage ?? null,
      moduleTempMin: c.module_temp_min ?? prevCharge.moduleTempMin ?? null,
      moduleTempMax: c.module_temp_max ?? prevCharge.moduleTempMax ?? null,
    },

    climate: {
      insideTempC: cl.inside_temp ?? prevClimate.insideTempC ?? null,
      outsideTempC: cl.outside_temp ?? prevClimate.outsideTempC ?? null,
      driverTempC: cl.driver_temp_setting ?? prevClimate.driverTempC ?? null,
      passengerTempC: cl.passenger_temp_setting ?? prevClimate.passengerTempC ?? null,
      isClimateOn: cl.is_climate_on ?? prevClimate.isClimateOn ?? null,
      fanStatus: cl.fan_status ?? prevClimate.fanStatus ?? null,
      defrostMode: cl.defrost_mode ?? prevClimate.defrostMode ?? null,
      isFrontDefrosterOn: cl.is_front_defroster_on ?? prevClimate.isFrontDefrosterOn ?? null,
      isRearDefrosterOn: cl.is_rear_defroster_on ?? prevClimate.isRearDefrosterOn ?? null,
      batteryHeater: cl.battery_heater ?? prevClimate.batteryHeater ?? null,
      steeringWheelHeater: cl.steering_wheel_heater ?? prevClimate.steeringWheelHeater ?? null,
      seatHeaterLeft: cl.seat_heater_left ?? prevClimate.seatHeaterLeft ?? null,
      seatHeaterRight: cl.seat_heater_right ?? prevClimate.seatHeaterRight ?? null,
      seatHeaterRearLeft: cl.seat_heater_rear_left ?? prevClimate.seatHeaterRearLeft ?? null,
      seatHeaterRearCenter: cl.seat_heater_rear_center ?? prevClimate.seatHeaterRearCenter ?? null,
      seatHeaterRearRight: cl.seat_heater_rear_right ?? prevClimate.seatHeaterRearRight ?? null,
      cabinOverheatProtection: cl.cabin_overheat_protection ?? prevClimate.cabinOverheatProtection ?? null,
      climateKeeperMode: cl.climate_keeper_mode ?? prevClimate.climateKeeperMode ?? null,
    },

    drive: {
      shiftState: dr.shift_state ?? prevDrive.shiftState ?? null,
      speedMph: dr.speed ?? prevDrive.speedMph ?? null,
      powerKw: dr.power ?? prevDrive.powerKw ?? null,
      heading: dr.heading ?? prevDrive.heading ?? null,
      odometerKm,
    },

    vehicle: {
      locked: v.locked ?? prevVehicle.locked ?? null,
      sentryMode: v.sentry_mode ?? prevVehicle.sentryMode ?? null,
      remoteStart: v.remote_start ?? prevVehicle.remoteStart ?? null,
      valetMode: v.valet_mode ?? prevVehicle.valetMode ?? null,
      isUserPresent: v.is_user_present ?? prevVehicle.isUserPresent ?? null,
      centerDisplayState: v.center_display_state ?? prevVehicle.centerDisplayState ?? null,
      doors: {
        driverFront: v.df ?? prevVehicle.doors?.driverFront ?? null,
        driverRear: v.dr ?? prevVehicle.doors?.driverRear ?? null,
        passengerFront: v.pf ?? prevVehicle.doors?.passengerFront ?? null,
        passengerRear: v.pr ?? prevVehicle.doors?.passengerRear ?? null,
        frunk: v.ft ?? prevVehicle.doors?.frunk ?? null,
        trunk: v.rt ?? prevVehicle.doors?.trunk ?? null,
      },
      windows: {
        driverFront: v.fd_window ?? prevVehicle.windows?.driverFront ?? null,
        driverRear: v.rd_window ?? prevVehicle.windows?.driverRear ?? null,
        passengerFront: v.fp_window ?? prevVehicle.windows?.passengerFront ?? null,
        passengerRear: v.rp_window ?? prevVehicle.windows?.passengerRear ?? null,
      },
      tpms: {
        flBar: v.tpms_pressure_fl ?? prevVehicle.tpms?.flBar ?? null,
        frBar: v.tpms_pressure_fr ?? prevVehicle.tpms?.frBar ?? null,
        rlBar: v.tpms_pressure_rl ?? prevVehicle.tpms?.rlBar ?? null,
        rrBar: v.tpms_pressure_rr ?? prevVehicle.tpms?.rrBar ?? null,
      },
      softwareUpdate: {
        status: v.software_update?.status ?? prevVehicle.softwareUpdate?.status ?? null,
        version: v.software_update?.version ?? prevVehicle.softwareUpdate?.version ?? null,
        progress: v.software_update?.download_perc ?? prevVehicle.softwareUpdate?.progress ?? null,
      },
    },

    config: {
      carType: cfg.car_type ?? prevConfig.carType ?? null,
      exteriorColor: cfg.exterior_color ?? prevConfig.exteriorColor ?? null,
      wheelType: cfg.wheel_type ?? prevConfig.wheelType ?? null,
      roofColor: cfg.roof_color ?? prevConfig.roofColor ?? null,
      trimBadging: cfg.trim_badging ?? prevConfig.trimBadging ?? null,
      chargePortType: cfg.charge_port_type ?? prevConfig.chargePortType ?? null,
    },
  };
}

async function syncTelemetry(env, { allowWake = false } = {}) {
  const vin = env.TESLA_VIN;
  if (!vin) throw new Error("Missing TESLA_VIN secret/var");

  const prevRaw = await env.TESLA_KV.get(KV_KEYS.publicStatus);
  const prev = prevRaw ? JSON.parse(prevRaw) : {};

  try {
    const endpoints = encodeURIComponent(
      "charge_state;climate_state;vehicle_state;drive_state;vehicle_config"
    );
    const dataRes = await teslaFetch(
      env,
      `/api/1/vehicles/${encodeURIComponent(vin)}/vehicle_data?endpoints=${endpoints}`
    );

    if (dataRes.status === 408 || dataRes.status === 412) {
      const next = buildPublicStatus(
        { display_name: prev.vehicleName, state: "asleep" },
        prev,
        "cached-asleep"
      );
      await env.TESLA_KV.put(KV_KEYS.publicStatus, JSON.stringify(next));
      await env.TESLA_KV.put(KV_KEYS.lastSyncAt, next.updatedAt);
      await env.TESLA_KV.put(KV_KEYS.lastSyncError, "");

      if (allowWake && dataRes.status === 408) {
        await teslaFetch(env, `/api/1/vehicles/${encodeURIComponent(vin)}/wake_up`, {
          method: "POST",
        });
      }

      return { hasPublicStatus: true, lastSyncError: null, vehicleState: "asleep" };
    }

    if (!dataRes.ok) {
      const errBody = await dataRes.text();
      throw new Error(`vehicle_data failed (${dataRes.status}): ${errBody}`);
    }

    const payload = await dataRes.json();
    const next = buildPublicStatus(payload, prev, "live");
    await env.TESLA_KV.put(KV_KEYS.publicStatus, JSON.stringify(next));
    await env.TESLA_KV.put(KV_KEYS.lastSyncAt, next.updatedAt);
    await env.TESLA_KV.put(KV_KEYS.lastSyncError, "");

    return { hasPublicStatus: true, lastSyncError: null, vehicleState: next.vehicleState };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await env.TESLA_KV.put(KV_KEYS.lastSyncError, message);
    return {
      hasPublicStatus: Boolean(prevRaw),
      lastSyncError: message,
      vehicleState: prev.vehicleState ?? "unknown",
    };
  }
}

async function handleAuthStart(request, env) {
  const state = crypto.randomUUID();
  await env.TESLA_KV.put(KV_KEYS.oauthState, state, { expirationTtl: 600 });

  const params = new URLSearchParams({
    client_id: env.TESLA_CLIENT_ID,
    redirect_uri: getRedirectUri(request, env),
    response_type: "code",
    scope: "openid offline_access vehicle_device_data vehicle_location",
    state,
  });

  return Response.redirect(`${AUTH_BASE}/authorize?${params.toString()}`, 302);
}

async function handleAuthCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const expectedState = await env.TESLA_KV.get(KV_KEYS.oauthState);

  if (!code || !state || state !== expectedState) {
    return jsonResponse({ error: "Invalid or expired OAuth state" }, 400);
  }

  await env.TESLA_KV.delete(KV_KEYS.oauthState);

  const res = await fetch(`${AUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: env.TESLA_CLIENT_ID,
      client_secret: env.TESLA_CLIENT_SECRET,
      code,
      redirect_uri: getRedirectUri(request, env),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    return jsonResponse({ error: "Token exchange failed", details: text }, 502);
  }

  const tokens = await res.json();
  const expiresAt = Date.now() + (Number(tokens.expires_in) || 3600) * 1000;

  await Promise.all([
    env.TESLA_KV.put(KV_KEYS.accessToken, tokens.access_token),
    tokens.refresh_token
      ? env.TESLA_KV.put(KV_KEYS.refreshToken, tokens.refresh_token)
      : Promise.resolve(),
    env.TESLA_KV.put(KV_KEYS.tokenExpiresAt, String(expiresAt)),
  ]);

  return jsonResponse({ ok: true, message: "Tesla tokens stored in TESLA_KV" });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/appspecific/com.tesla.3p.public-key.pem"
    ) {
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

    if (request.method === "GET" && url.pathname === "/api/status") {
      const raw = await env.TESLA_KV.get(KV_KEYS.publicStatus);
      if (!raw) {
        return jsonResponse({ error: "No telemetry cached yet" }, 404);
      }
      return new Response(raw, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...CORS_HEADERS,
        },
      });
    }

    if (request.method === "GET" && url.pathname === "/api/debug") {
      const [accessToken, refreshToken, publicStatus, lastSyncError, lastSyncAt] =
        await Promise.all([
          env.TESLA_KV.get(KV_KEYS.accessToken),
          env.TESLA_KV.get(KV_KEYS.refreshToken),
          env.TESLA_KV.get(KV_KEYS.publicStatus),
          env.TESLA_KV.get(KV_KEYS.lastSyncError),
          env.TESLA_KV.get(KV_KEYS.lastSyncAt),
        ]);

      return jsonResponse({
        clientId: env.TESLA_CLIENT_ID || null,
        hasVin: Boolean(env.TESLA_VIN),
        hasAccessToken: Boolean(accessToken),
        hasRefreshToken: Boolean(refreshToken),
        hasPublicStatus: Boolean(publicStatus),
        lastSyncAt: lastSyncAt || null,
        lastSyncError: lastSyncError || null,
      });
    }

    if (request.method === "POST" && url.pathname === "/api/sync") {
      if (env.SYNC_TOKEN) {
        const provided = request.headers.get("X-Sync-Key");
        if (provided !== env.SYNC_TOKEN) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
      }
      const result = await syncTelemetry(env, { allowWake: false });
      return jsonResponse(result, result.lastSyncError ? 500 : 200);
    }

    if (request.method === "GET" && url.pathname === "/auth/start") {
      return handleAuthStart(request, env);
    }

    if (request.method === "GET" && url.pathname === "/auth/callback") {
      return handleAuthCallback(request, env);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncTelemetry(env, { allowWake: false }));
  },
};
