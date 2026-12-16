// =====================================================================
// Michu Fit — Proxy Seguro de IA Gemini (Supabase Edge Function)
// Mantiene GEMINI_API_KEY 100% en el servidor (nunca se envía al cliente)
// Acciones: vision_json (Foto IA + Health OCR), text (Wizard Coach), ping
// =====================================================================

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://awnebrgpbxfrcammoiqe.supabase.co";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const ENV_GEMINI_KEY = (Deno.env.get("GEMINI_API_KEY") || "").trim();

const ALLOWED_ORIGINS = [
  "https://michu-fit.github.io",
  "http://localhost",
  "http://127.0.0.1",
];

function isOriginAllowed(origin: string | null): boolean {
  if (!origin || origin === "null" || origin === "file://") return true; // Android WebView / local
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

// Rate limit liviano en memoria por IP (máx 35 llamadas / 10 min)
const ipHits = new Map<string, number[]>();
function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const arr = (ipHits.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (arr.length >= 35) return false;
  arr.push(now);
  ipHits.set(ip, arr);
  if (ipHits.size > 500) {
    for (const [k, v] of ipHits.entries()) {
      if (!v.length || now - v[v.length - 1] > windowMs) ipHits.delete(k);
    }
  }
  return true;
}

async function resolveServerGeminiKey(): Promise<string> {
  if (ENV_GEMINI_KEY) return ENV_GEMINI_KEY;
  if (!SUPABASE_SERVICE_KEY) return "";
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/michufit_users?id=eq.sys-auth-config&select=user_doc`, {
      headers: {
        apikey: SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      },
    });
    if (!res.ok) return "";
    const rows = await res.json();
    const doc = rows?.[0]?.user_doc || {};
    if (doc.visionKeyB64) {
      try {
        return atob(String(doc.visionKeyB64)).trim();
      } catch {
        return "";
      }
    }
    return String(doc.geminiVisionKey || doc.geminiApiKey || "").trim();
  } catch {
    return "";
  }
}

function safeParseJson(rawText: string): any {
  const cleaned = String(rawText || "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin");
  const cors = buildCorsHeaders(origin);

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: cors });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
      status: 405,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }
  if (!isOriginAllowed(origin)) {
    return new Response(JSON.stringify({ ok: false, error: "Forbidden origin" }), {
      status: 403,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  const clientIp = (req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
  if (!checkRateLimit(clientIp)) {
    return new Response(JSON.stringify({ ok: false, error: "Rate limit exceeded" }), {
      status: 429,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  let body: any = {};
  try {
    const raw = await req.text();
    if (raw.length > 7_500_000) {
      return new Response(JSON.stringify({ ok: false, error: "Payload too large" }), {
        status: 413,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }
    body = JSON.parse(raw);
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Invalid JSON" }), {
      status: 400,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  const action = String(body.action || "vision_json");
  const apiKey = await resolveServerGeminiKey();

  if (action === "ping") {
    return new Response(JSON.stringify({ ok: true, configured: Boolean(apiKey) }), {
      status: 200,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  if (!apiKey) {
    return new Response(JSON.stringify({ ok: false, error: "GEMINI_API_KEY not configured on server" }), {
      status: 503,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  const prompt = String(body.prompt || "").trim().slice(0, 8000);
  if (!prompt) {
    return new Response(JSON.stringify({ ok: false, error: "Missing prompt" }), {
      status: 400,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  const parts: any[] = [{ text: prompt }];
  const isVisionAction = action === "vision_json" || action === "body_fat_analysis";
  if (isVisionAction) {
    if (Array.isArray(body.images) && body.images.length > 0) {
      let totalB64Len = 0;
      for (const img of body.images.slice(0, 6)) {
        if (!img || typeof img !== "object") continue;
        const cleanB64 = String(img.base64 || img.imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
        if (!cleanB64) continue;
        totalB64Len += cleanB64.length;
        if (totalB64Len > 7_000_000) {
          return new Response(JSON.stringify({ ok: false, error: "Combined images payload too large" }), {
            status: 413,
            headers: { ...cors, "Content-Type": "application/json" },
          });
        }
        const cleanMime = String(img.mimeType || "image/webp").split(";")[0].trim();
        if (img.label) {
          parts.push({ text: `[Foto: ${String(img.label).slice(0, 60)}]` });
        }
        parts.push({ inline_data: { mime_type: cleanMime, data: cleanB64 } });
      }
      if (parts.length <= 1) {
        return new Response(JSON.stringify({ ok: false, error: "No valid images provided" }), {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
    } else {
      const cleanB64 = String(body.imageBase64 || "").replace(/^data:[^;]+;base64,/, "").trim();
      if (!cleanB64 || cleanB64.length > 6_500_000) {
        return new Response(JSON.stringify({ ok: false, error: "Invalid or oversized imageBase64" }), {
          status: 400,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
      const cleanMime = String(body.mimeType || "image/jpeg").split(";")[0].trim();
      parts.push({ inline_data: { mime_type: cleanMime, data: cleanB64 } });
    }
  }

  const models = [
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
    "gemini-2.0-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
  ];
  let lastError = "Gemini upstream failed";
  const bodyFatSafetySettings = action === "body_fat_analysis"
    ? [
        { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
        { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
        { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
        { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
      ]
    : undefined;

  for (const model of models) {
    try {
      const generationConfig: Record<string, unknown> = { temperature: action === "body_fat_analysis" ? 0.25 : 0.35 };
      if (isVisionAction) {
        generationConfig.responseMimeType = "application/json";
        if (body.schema && typeof body.schema === "object") {
          // Pasar schema limpio si Gemini generateContent lo acepta; si falla, reintentamos sin responseSchema
          generationConfig.responseSchema = body.schema;
        }
      }

      const reqPayload: Record<string, unknown> = {
        contents: [{ role: "user", parts }],
        generationConfig,
      };
      if (bodyFatSafetySettings) reqPayload.safetySettings = bodyFatSafetySettings;

      let res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reqPayload),
        },
      );

      // Si responseSchema fue rechazado con 400 por algún campo, reintentar solo con responseMimeType JSON
      if (res.status === 400 && generationConfig.responseSchema) {
        delete generationConfig.responseSchema;
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(reqPayload),
          },
        );
      }

      if (!res.ok) {
        const errTxt = await res.text().catch(() => "");
        lastError = `${model} HTTP ${res.status}: ${errTxt.slice(0, 180)}`;
        continue;
      }
      const data = await res.json();
      const finishReason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "";
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!rawText.trim()) {
        lastError = `${model} empty response (${finishReason || "no_text"})`;
        continue;
      }

      if (isVisionAction) {
        const parsed = safeParseJson(rawText);
        if (parsed) {
          return new Response(JSON.stringify({ ok: true, parsed, modelUsed: model }), {
            status: 200,
            headers: { ...cors, "Content-Type": "application/json" },
          });
        }
        lastError = `${model} invalid JSON output`;
      } else {
        return new Response(JSON.stringify({ ok: true, text: rawText.trim(), modelUsed: model }), {
          status: 200,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
    } catch (e) {
      lastError = `${model} exception: ${String(e)}`;
      continue;
    }
  }

  return new Response(JSON.stringify({ ok: false, error: lastError }), {
    status: 502,
    headers: { ...cors, "Content-Type": "application/json" },
  });
});
