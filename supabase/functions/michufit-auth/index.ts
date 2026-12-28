// =====================================================================
// Michu Fit — Puente Seguro de Autenticación Supabase Auth + RLS
// Verifica credenciales en servidor (sin exponer michufit_users al cliente),
// aprovisiona automáticamente auth.users + auth_uid y devuelve JWT real.
// =====================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://awnebrgpbxfrcammoiqe.supabase.co";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_rKaJq-0qEzFW0c6WGBjttg_tRtwA1pO";
const DEFAULT_GOOGLE_SCRIPT_WEBHOOK_URL = "https://script.google.com/macros/s/AKfycbySU2cPXGhKNmd2m6tjQeHzZDgpvxnhTTs1XD-zkA4R0BN6xtvz4pkDBjEsHtkQVT7b1w/exec";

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

async function sbAdminUpsertUserDoc(userObj: any) {
  const row = {
    id: String(userObj.id),
    username: String(userObj.username || userObj.email || userObj.id),
    email: String(userObj.email || "").trim().toLowerCase(),
    name: String(userObj.name || "Usuario").trim(),
    role: String(userObj.role || "patient"),
    status: String(userObj.status || "approved"),
    user_doc: userObj,
    updated_at: new Date().toISOString(),
  };
  const res = await fetch(`${SUPABASE_URL}/rest/v1/michufit_users`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify([row]),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Upsert user failed (${res.status}): ${errText.slice(0, 180)}`);
  }
  const rows = await res.json();
  return Array.isArray(rows) && rows[0] ? rows[0] : row;
}

async function sbAdminFindCoachByInviteCode(inviteCode: string): Promise<any | null> {
  const clean = String(inviteCode || "").trim().toUpperCase();
  if (!clean) return null;
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/michufit_users?role=in.(nutritionist,coach,superadmin)&status=eq.approved&select=id,name,role,user_doc`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    },
  );
  if (!res.ok) return null;
  const rows = await res.json();
  if (!Array.isArray(rows)) return null;
  return rows.find((r: any) => String(r?.user_doc?.inviteCode || "").trim().toUpperCase() === clean) || null;
}

async function sbAdminNotifyNewRegistration(newUser: any) {
  try {
    const ownerRow = await sbAdminGetUserById("u-owner");
    const ownerDoc = ownerRow?.user_doc || {};
    const targetEmail = String(ownerDoc.adminNotifyEmail || "ali.gourmet.ar@gmail.com").trim() || "ali.gourmet.ar@gmail.com";
    const webhookUrl = String(ownerDoc.adminWebhookUrl || DEFAULT_GOOGLE_SCRIPT_WEBHOOK_URL).trim();
    if (!webhookUrl || !webhookUrl.startsWith("https://script.google.com/")) return;

    const prof = newUser?.trackerData?.profile || {};
    const roleLabel = newUser?.role === "nutritionist"
      ? "Nutricionista"
      : (newUser?.role === "coach" ? "Coach" : "Usuario final");
    const gasPayload = {
      to: targetEmail,
      isTest: false,
      nombre: newUser?.name || "Usuario",
      emailUsuario: newUser?.email || newUser?.username || "-",
      rol: roleLabel,
      pesoMeta: `${prof.weight || 78} kg → Meta: ${prof.goalWeight || 72} kg`,
      codigoNutri: newUser?.coachName || newUser?.inviteCode || "Sin código",
      fechaHora: newUser?.createdAt || new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }),
      linkAdmin: "https://michu-fit.github.io/michufit/",
    };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        signal: ctrl.signal,
        body: JSON.stringify(gasPayload),
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error("Admin registration notify error:", err);
  }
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

    // 5. REGISTRO DE NUEVO USUARIO CON EMAIL + OTP (sin requerir RLS anon)
    if (action === "register") {
      const userObj = body.userObj;
      const email = String(userObj?.email || "").trim().toLowerCase();
      const name = String(userObj?.name || "").trim();
      const inviteCode = String(body.inviteCode || "").trim().toUpperCase();
      if (!userObj || !email || !email.includes("@") || !name) {
        return jsonResp({ ok: false, error: "Datos de registro incompletos" }, 400, cors);
      }

      const existingRows = await sbAdminGetUsersByIdent(email);
      const existing = existingRows.find((r: any) => String(r.email || "").trim().toLowerCase() === email);
      if (existing) {
        if (existing.status === "pending_email" || existing.status === "pending") {
          const prevDoc = existing.user_doc || {};
          const mergedDoc = {
            ...prevDoc,
            id: existing.id,
            username: email,
            email,
            name: name || existing.name,
            passwordHash: userObj.passwordHash || prevDoc.passwordHash,
            status: "pending_email",
            otpCodeHash: userObj.otpCodeHash,
            otpExpiresAt: userObj.otpExpiresAt,
            trackerData: userObj.trackerData || prevDoc.trackerData,
          };
          await sbAdminUpsertUserDoc(mergedDoc);
          return jsonResp({ ok: true, user: mergedDoc }, 200, cors);
        }
        return jsonResp(
          { ok: false, error: "Ya existe una cuenta activa con ese correo electrónico. Podés iniciar sesión o tocar «¿Olvidaste tu clave?»." },
          409,
          cors,
        );
      }

      if (inviteCode) {
        const coach = await sbAdminFindCoachByInviteCode(inviteCode);
        if (coach) {
          userObj.nutritionistId = coach.id;
          userObj.coachName = coach.name || "";
        }
      }
      userObj.email = email;
      userObj.username = email;
      userObj.status = "pending_email";
      await sbAdminUpsertUserDoc(userObj);
      return jsonResp({ ok: true, user: userObj }, 200, cors);
    }

    // 6. VERIFICAR OTP DE 6 DÍGITOS (activar cuenta o restablecer contraseña + emitir JWT real)
    if (action === "verify_otp") {
      const email = String(body.email || "").trim().toLowerCase();
      const codeHash = String(body.codeHash || "").trim();
      const isReset = Boolean(body.isPasswordReset);
      const newPasswordHash = String(body.newPasswordHash || "").trim();
      if (!email || !codeHash) return jsonResp({ ok: false, error: "Datos OTP incompletos" }, 400, cors);

      const rows = await sbAdminGetUsersByIdent(email);
      const matched = rows.find((r: any) => String(r.email || "").trim().toLowerCase() === email);
      const doc = matched?.user_doc || {};
      if (!matched || !doc.otpCodeHash) {
        return jsonResp({ ok: false, error: "No encontramos un código pendiente para ese correo. Tocá «Reenviar código»." }, 404, cors);
      }
      if (matched.status === "blocked") {
        return jsonResp({ ok: false, error: "Esta cuenta se encuentra pausada por el administrador." }, 403, cors);
      }
      if (Number(doc.otpExpiresAt || 0) < Date.now()) {
        return jsonResp({ ok: false, error: "El código venció (dura 15 min). Tocá «Reenviar código» para recibir uno nuevo." }, 400, cors);
      }
      if (String(doc.otpCodeHash) !== codeHash) {
        return jsonResp({ ok: false, error: "Código incorrecto. Revisá los 6 números en el último mail recibido." }, 401, cors);
      }

      const wasFirstActivation = matched.status !== "approved";
      const updatedDoc = {
        ...doc,
        id: matched.id,
        username: matched.username || email,
        email,
        name: matched.name || doc.name || "Usuario",
        role: matched.role || doc.role || "patient",
        status: "approved",
        emailVerified: true,
      };
      delete updatedDoc.otpCodeHash;
      delete updatedDoc.otpExpiresAt;
      if (isReset && newPasswordHash) {
        updatedDoc.passwordHash = newPasswordHash;
      }

      const savedRow = await sbAdminUpsertUserDoc(updatedDoc);
      const { authUid, session } = await ensureAuthUserAndSession(savedRow);
      if (wasFirstActivation) {
        await sbAdminNotifyNewRegistration(updatedDoc);
      }
      return jsonResp(
        {
          ok: true,
          wasFirstActivation,
          authUid,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
          user: { ...updatedDoc, auth_uid: authUid },
        },
        200,
        cors,
      );
    }

    // 7. SOLICITAR / REENVIAR CÓDIGO OTP (verificación o recupero de contraseña)
    if (action === "request_otp") {
      const email = String(body.email || "").trim().toLowerCase();
      const otpCodeHash = String(body.otpCodeHash || "").trim();
      const otpExpiresAt = Number(body.otpExpiresAt || 0);
      if (!email || !otpCodeHash || !otpExpiresAt) {
        return jsonResp({ ok: false, error: "Datos incompletos para generar código" }, 400, cors);
      }
      const rows = await sbAdminGetUsersByIdent(email);
      const matched = rows.find((r: any) => String(r.email || "").trim().toLowerCase() === email);
      if (!matched) {
        return jsonResp({ ok: false, error: "No encontramos ninguna cuenta registrada con ese correo electrónico." }, 404, cors);
      }
      if (matched.status === "blocked") {
        return jsonResp({ ok: false, error: "Esta cuenta se encuentra pausada." }, 403, cors);
      }
      const updatedDoc = {
        ...(matched.user_doc || {}),
        id: matched.id,
        username: matched.username || email,
        email,
        name: matched.name || matched.user_doc?.name || "Usuario",
        role: matched.role || "patient",
        status: matched.status || "approved",
        otpCodeHash,
        otpExpiresAt,
      };
      await sbAdminUpsertUserDoc(updatedDoc);
      return jsonResp({ ok: true, email, name: updatedDoc.name }, 200, cors);
    }

    // 8. GOOGLE LOGIN / REGISTRO COMPLETO CON CONTROL DE CONFLICTOS + JWT REAL
    if (action === "google_upsert") {
      const accessToken = String(body.accessToken || "").trim();
      const intentMode = body.intentMode === "register" ? "register" : "login";
      const conflictResolution = String(body.conflictResolution || "").trim();
      const inviteCode = String(body.inviteCode || "").trim().toUpperCase();
      if (!accessToken) return jsonResp({ ok: false, error: "Falta accessToken de Google" }, 400, cors);

      const gRes = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo?access_token=${encodeURIComponent(accessToken)}`);
      if (!gRes.ok) return jsonResp({ ok: false, error: "No se pudo verificar la sesión con Google." }, 401, cors);
      const gInfo = await gRes.json();
      const gEmail = String(gInfo?.email || "").trim().toLowerCase();
      if (!gEmail || !gInfo?.email_verified) {
        return jsonResp({ ok: false, error: "Google no devolvió un correo verificado." }, 400, cors);
      }

      const candidates = await sbAdminGetUsersByIdent(gEmail);
      const matched = candidates.find((r: any) => String(r.email || "").trim().toLowerCase() === gEmail);

      if (matched) {
        if (matched.status === "blocked") {
          return jsonResp({ ok: false, error: "Esta cuenta se encuentra pausada por el administrador." }, 403, cors);
        }
        if (intentMode === "register" && !conflictResolution) {
          return jsonResp({
            ok: true,
            requiresGoogleDecision: "already_exists",
            googleEmail: gEmail,
            existingName: matched.name || gEmail,
          }, 200, cors);
        }

        const doc = {
          ...(matched.user_doc || {}),
          id: matched.id,
          username: matched.username || gEmail,
          email: gEmail,
          name: matched.name || gEmail.split("@")[0],
          role: matched.role || "patient",
          status: "approved",
          emailVerified: true,
          googleSub: gInfo.sub || matched.user_doc?.googleSub || "",
        };
        if (conflictResolution === "update_goals" && body.updatedProfile && typeof body.updatedProfile === "object") {
          doc.name = String(body.updatedProfile.name || doc.name);
          doc.trackerData = doc.trackerData || {};
          doc.trackerData.profile = { ...(doc.trackerData.profile || {}), ...body.updatedProfile };
        }
        const savedRow = await sbAdminUpsertUserDoc(doc);
        const { authUid, session } = await ensureAuthUserAndSession(savedRow);
        return jsonResp({
          ok: true,
          isNewUser: false,
          authUid,
          session: {
            access_token: session.access_token,
            refresh_token: session.refresh_token,
            expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
          },
          user: { ...doc, auth_uid: authUid },
        }, 200, cors);
      }

      if (intentMode === "login" && conflictResolution !== "force_create") {
        return jsonResp({
          ok: true,
          requiresGoogleDecision: "not_registered",
          googleEmail: gEmail,
          googleName: gInfo.given_name || gInfo.name || gEmail.split("@")[0],
        }, 200, cors);
      }

      const newDoc = body.newUserDoc && typeof body.newUserDoc === "object" ? { ...body.newUserDoc } : {};
      const cleanSlug = gEmail.replace(/[^a-z0-9]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 48);
      newDoc.id = newDoc.id || (cleanSlug ? `u-${cleanSlug}` : `u-${Date.now()}`);
      newDoc.email = gEmail;
      newDoc.username = gEmail;
      newDoc.googleSub = gInfo.sub || "";
      newDoc.authProvider = "google";
      newDoc.status = "approved";
      newDoc.emailVerified = true;
      if (inviteCode) {
        const coach = await sbAdminFindCoachByInviteCode(inviteCode);
        if (coach) {
          newDoc.nutritionistId = coach.id;
          newDoc.coachName = coach.name || "";
        }
      }
      const savedRow = await sbAdminUpsertUserDoc(newDoc);
      const { authUid, session } = await ensureAuthUserAndSession(savedRow);
      await sbAdminNotifyNewRegistration(newDoc);
      return jsonResp({
        ok: true,
        isNewUser: true,
        authUid,
        session: {
          access_token: session.access_token,
          refresh_token: session.refresh_token,
          expires_at: session.expires_at || Math.floor(Date.now() / 1000) + 3600,
        },
        user: { ...newDoc, auth_uid: authUid },
      }, 200, cors);
    }

    return jsonResp({ ok: false, error: "Unknown action" }, 400, cors);
  } catch (err) {
    return jsonResp({ ok: false, error: String(err instanceof Error ? err.message : err) }, 500, cors);
  }
});
