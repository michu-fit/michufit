// =====================================================================
// Michu Fit — Puente Seguro de Autenticación Supabase Auth + RLS
// Verifica credenciales en servidor (sin exponer michufit_users al cliente),
// aprovisiona automáticamente auth.users + auth_uid y devuelve JWT real.
// =====================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://awnebrgpbxfrcammoiqe.supabase.co";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_rKaJq-0qEzFW0c6WGBjttg_tRtwA1pO";

const ALLOWED_ORIGINS = [
  "https://michu-fit.github.io",
  "http://localhost",
  "http://127.0.0.1",
];

function isOriginAllowed(origin: string | null): boolean {
  if (!origin || origin === "null" || origin === "file://") return true;
  return ALLOWED_ORIGINS.some((prefix) => origin.startsWith(prefix));
}

function buildCorsHeaders(origin: string | null) {
  const allowOrigin = origin && isOriginAllowed(origin) ? origin : "https://michu-fit.github.io";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function jsonResp(payload: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function normalizeAuthEmail(userRow: any): string {
  const rawEmail = String(userRow?.email || userRow?.user_doc?.email || "").trim().toLowerCase();
  if (rawEmail && rawEmail.includes("@") && rawEmail.includes(".")) return rawEmail;
  const safeId = String(userRow?.id || "user").replace(/[^a-z0-9_-]/gi, "_").toLowerCase();
  return `${safeId}@users.michufit.app`;
}

async function deriveAuthPassword(userId: string): Promise<string> {
  // Contraseña interna fuerte derivada criptográficamente del service key (nunca sale al cliente)
  const hex = await hmacSha256Hex(SUPABASE_SERVICE_KEY, `michufit_auth_v1:${userId}`);
  return `Mf!${hex.slice(0, 40)}9a`;
}

async function sbAdminGetUsersByIdent(ident: string): Promise<any[]> {
  const q = encodeURIComponent(ident);
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/michufit_users?or=(email.ilike.${q},username.ilike.${q},id.eq.${q})&select=*`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    },
  );
  if (!res.ok) return [];
  return await res.json();
}

async function sbAdminGetUserById(userId: string): Promise<any | null> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/michufit_users?id=eq.${encodeURIComponent(userId)}&select=*`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    },
  );
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function sbAdminPatchAuthUid(userId: string, authUid: string) {
  await fetch(
    `${SUPABASE_URL}/rest/v1/michufit_users?id=eq.${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ auth_uid: authUid }),
    },
  );
}

async function ensureAuthUserAndSession(userRow: any): Promise<{ authUid: string; session: any }> {
  const authEmail = normalizeAuthEmail(userRow);
  const internalPwd = await deriveAuthPassword(userRow.id);
  let authUid = String(userRow.auth_uid || "").trim();

  // 1. Si no tiene auth_uid o falla el login, aprovisionar/sincronizar en auth.users
  const trySignIn = async () => {
    const tokenRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: authEmail, password: internalPwd }),
    });
    if (!tokenRes.ok) return null;
    return await tokenRes.json();
  };

  if (authUid) {
    const existingSession = await trySignIn();
    if (existingSession?.access_token) {
      return { authUid, session: existingSession };
    }
  }

  // 2. Crear usuario en auth.users con Admin API (email_confirm: true)
  const createRes = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email: authEmail,
      password: internalPwd,
      email_confirm: true,
      user_metadata: {
        michufit_id: userRow.id,
        name: userRow.name || userRow.user_doc?.name || "Usuario",
        role: userRow.role || "patient",
      },
    }),
  });

  if (createRes.ok) {
    const created = await createRes.json();
    authUid = created?.id || created?.user?.id || authUid;
  } else {
    // Puede que el email ya exista en auth.users: buscarlo y actualizar su contraseña interna
    const listRes = await fetch(
      `${SUPABASE_URL}/auth/v1/admin/users?page=1&per_page=100`,
      {
        headers: {
          apikey: SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        },
      },
    );
    if (listRes.ok) {
      const listData = await listRes.json();
      const usersArr = Array.isArray(listData?.users) ? listData.users : [];
      const found = usersArr.find(
        (au: any) => String(au.email || "").toLowerCase() === authEmail,
      );
      if (found?.id) {
        authUid = found.id;
        await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${authUid}`, {
          method: "PUT",
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            password: internalPwd,
            email_confirm: true,
            user_metadata: {
              michufit_id: userRow.id,
              name: userRow.name || userRow.user_doc?.name || "Usuario",
              role: userRow.role || "patient",
            },
          }),
        });
      }
    }
  }

  if (authUid && authUid !== userRow.auth_uid) {
    await sbAdminPatchAuthUid(userRow.id, authUid);
  }

  const session = await trySignIn();
  if (!session?.access_token) {
    throw new Error("No se pudo emitir sesión JWT de Supabase Auth");
  }
  return { authUid, session };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const cors = buildCorsHeaders(origin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return jsonResp({ ok: false, error: "Method Not Allowed" }, 405, cors);
  if (!isOriginAllowed(origin)) return jsonResp({ ok: false, error: "Forbidden origin" }, 403, cors);

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return jsonResp({ ok: false, error: "Invalid JSON" }, 400, cors);
  }

  const action = String(body.action || "").trim();

  if (action === "ping") {
    return jsonResp({ ok: true, service: "michufit-auth", configured: Boolean(SUPABASE_SERVICE_KEY) }, 200, cors);
  }

  if (!SUPABASE_SERVICE_KEY) {
    return jsonResp({ ok: false, error: "SUPABASE_SERVICE_ROLE_KEY not configured" }, 503, cors);
  }

  try {
    // 1. LOGIN CLÁSICO (email/username + password o passwordHash)
    if (action === "login") {
      const ident = String(body.identifier || body.email || body.username || "").trim().toLowerCase();
      let pwdHash = String(body.passwordHash || "").trim();
      if (!pwdHash && body.password) {
        pwdHash = await sha256Hex("michufit_salt_v1_" + String(body.password).trim());
      }
      if (!ident || !pwdHash) {
        return jsonResp({ ok: false, error: "Faltan credenciales" }, 400, cors);
      }

      const candidates = await sbAdminGetUsersByIdent(ident);
      const matched = candidates.find((r: any) => {
        const doc = r.user_doc || {};
        return doc.passwordHash === pwdHash;
      });
      if (!matched) {
        return jsonResp({ ok: false, error: "Usuario o contraseña incorrectos" }, 401, cors);
      }
      if (matched.status === "blocked") {
        return jsonResp({ ok: false, error: "Cuenta bloqueada por administración" }, 403, cors);
      }

      const { authUid, session } = await ensureAuthUserAndSession(matched);
      return jsonResp(
        {
          ok: true,
          authUid,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
          user: {
            ...(matched.user_doc || {}),
            id: matched.id,
            username: matched.username,
            email: matched.email,
            name: matched.name,
            role: matched.role,
            status: matched.status,
            auth_uid: authUid,
          },
        },
        200,
        cors,
      );
    }

    // 2. LOGIN CON GOOGLE (valida token contra Google tokeninfo)
    if (action === "google_login") {
      const idToken = String(body.idToken || "").trim();
      const accessToken = String(body.accessToken || "").trim();
      let gEmail = "";

      if (idToken) {
        const vRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
        if (!vRes.ok) return jsonResp({ ok: false, error: "Token de Google inválido" }, 401, cors);
        const info = await vRes.json();
        gEmail = String(info?.email || "").trim().toLowerCase();
      } else if (accessToken) {
        const vRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!vRes.ok) return jsonResp({ ok: false, error: "Access token de Google inválido" }, 401, cors);
        const info = await vRes.json();
        gEmail = String(info?.email || "").trim().toLowerCase();
      } else {
        return jsonResp({ ok: false, error: "Falta token de Google" }, 400, cors);
      }

      if (!gEmail) return jsonResp({ ok: false, error: "Google no devolvió email" }, 401, cors);

      const candidates = await sbAdminGetUsersByIdent(gEmail);
      const matched = candidates.find((r: any) => String(r.email || "").toLowerCase() === gEmail);
      if (!matched) {
        return jsonResp({ ok: false, error: "Usuario Google aún no registrado en Michu Fit", needsRegistration: true, email: gEmail }, 404, cors);
      }

      const { authUid, session } = await ensureAuthUserAndSession(matched);
      return jsonResp(
        {
          ok: true,
          authUid,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
          user: {
            ...(matched.user_doc || {}),
            id: matched.id,
            username: matched.username,
            email: matched.email,
            name: matched.name,
            role: matched.role,
            status: matched.status,
            auth_uid: authUid,
          },
        },
        200,
        cors,
      );
    }

    // 3. LOGIN BIOMÉTRICO (valida credencial registrada en user_doc)
    if (action === "biometric_login") {
      const userId = String(body.userId || "").trim();
      const bioTokenHash = String(body.bioTokenHash || "").trim();
      if (!userId || !bioTokenHash) return jsonResp({ ok: false, error: "Datos biométricos incompletos" }, 400, cors);

      const matched = await sbAdminGetUserById(userId);
      const creds = Array.isArray(matched?.user_doc?.biometricCreds) ? matched.user_doc.biometricCreds : [];
      const valid = creds.some((c: any) => c && (c.tokenHash === bioTokenHash || c.credId === bioTokenHash));
      if (!matched || !valid) return jsonResp({ ok: false, error: "Credencial biométrica no válida" }, 401, cors);

      const { authUid, session } = await ensureAuthUserAndSession(matched);
      return jsonResp(
        {
          ok: true,
          authUid,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
        },
        200,
        cors,
      );
    }

    // 4. REFRESH TOKEN JWT
    if (action === "refresh") {
      const refreshToken = String(body.refresh_token || "").trim();
      if (!refreshToken) return jsonResp({ ok: false, error: "Missing refresh_token" }, 400, cors);
      const rRes = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: {
          apikey: SUPABASE_ANON_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!rRes.ok) return jsonResp({ ok: false, error: "Refresh token expirado" }, 401, cors);
      const session = await rRes.json();
      return jsonResp(
        {
          ok: true,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
        },
        200,
        cors,
      );
    }

    return jsonResp({ ok: false, error: "Unknown action" }, 400, cors);
  } catch (err) {
    return jsonResp({ ok: false, error: String(err instanceof Error ? err.message : err) }, 500, cors);
  }
});
