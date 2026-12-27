// =====================================================================
// Michu Fit — WhatsApp Cloud API Webhook (Supabase Edge Function)
// Soporta: vinculación 1-toque, texto, fotos de platos, audios, agua,
// peso, consultas del día, semáforo de alimentos, audio TTS y botones.
// =====================================================================

import { Mp3Encoder } from "https://esm.sh/@breezystack/lamejs@1.2.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://awnebrgpbxfrcammoiqe.supabase.co";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_ANON_KEY") || "";
const WA_TOKEN = (Deno.env.get("WHATSAPP_ACCESS_TOKEN") || "").trim();
const WA_PHONE_ID = (Deno.env.get("WHATSAPP_PHONE_NUMBER_ID") || "1575908658929997").trim();
const WA_VERIFY_TOKEN = (Deno.env.get("WHATSAPP_VERIFY_TOKEN") || "michufit_wsp_2026").trim();
const META_APP_SECRET = (Deno.env.get("META_APP_SECRET") || "").trim();
const ENV_GEMINI_KEY = (Deno.env.get("GEMINI_API_KEY") || "").trim();
const GRAPH_API = "https://graph.facebook.com/v21.0";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const SLOT_LABELS: Record<string, string> = {
  breakfast: "🌅 Desayuno",
  lunch: "☀️ Almuerzo",
  snack: "🍎 Merienda",
  dinner: "🌙 Cena",
  extra: "🍿 Snacks",
};

// ---------------- Utilidades Fecha Argentina (UTC-3) ----------------
function getArgentinaNow() {
  const now = new Date();
  const arMs = now.getTime() - 3 * 60 * 60 * 1000;
  const ar = new Date(arMs);
  const yyyy = ar.getUTCFullYear();
  const mm = String(ar.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(ar.getUTCDate()).padStart(2, "0");
  const hh = ar.getUTCHours();
  const min = String(ar.getUTCMinutes()).padStart(2, "0");
  return {
    dateKey: `${yyyy}-${mm}-${dd}`,
    timeStr: `${String(hh).padStart(2, "0")}:${min}`,
    hour: hh,
  };
}

function defaultMealSlotByHour(hour: number): string {
  if (hour >= 5 && hour < 12) return "breakfast";
  if (hour >= 12 && hour < 16) return "lunch";
  if (hour >= 16 && hour < 20) return "snack";
  return "dinner";
}

function normalizePhone(raw: string): string {
  return String(raw || "").replace(/\D/g, "");
}

function phoneVariants(phone: string): string[] {
  const p = normalizePhone(phone);
  const out = new Set<string>([p]);
  if (p.startsWith("549") && p.length === 13) out.add("54" + p.slice(3));
  if (p.startsWith("54") && !p.startsWith("549") && p.length === 12) out.add("549" + p.slice(2));
  return Array.from(out);
}

// ---------------- Helpers Supabase REST ----------------
function sbHeaders(extra: Record<string, string> = {}) {
  return {
    apikey: SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function sbGet(path: string) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders() });
  if (!res.ok) return [];
  return await res.json();
}

async function sbInsert(table: string, row: Record<string, unknown>) {
  await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify([row]),
  }).catch(() => {});
}

async function sbPatch(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: "PATCH",
    headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify(body),
  });
  return res.ok;
}

async function sbUpsert(table: string, row: Record<string, unknown>) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: sbHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify([row]),
  });
  return res.ok;
}

async function logMessage(
  phone: string,
  direction: "in" | "out" | "admin",
  msgType: string,
  body: string,
  userId: string | null = null,
  userName: string | null = null,
  waMessageId: string | null = null,
  meta: Record<string, unknown> = {},
) {
  await sbInsert("michufit_whatsapp_messages", {
    phone: normalizePhone(phone),
    user_id: userId,
    user_name: userName,
    direction,
    msg_type: msgType,
    wa_message_id: waMessageId,
    body: String(body || "").slice(0, 2000),
    meta,
  });
}

// ---------------- Helpers WhatsApp Cloud API ----------------
async function sendWhatsAppRaw(to: string, payload: Record<string, unknown>) {
  if (!WA_TOKEN) {
    console.error("Missing WHATSAPP_ACCESS_TOKEN");
    return { ok: false, error: "Missing WHATSAPP_ACCESS_TOKEN" };
  }
  const url = `${GRAPH_API}/${WA_PHONE_ID}/messages`;
  const attempt = async (recipient: string) => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WA_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to: recipient, ...payload }),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  };

  let res = await attempt(to);
  // Manejo automático del quirk 549 vs 54 en Argentina en modo Desarrollo (#131030)
  if (!res.ok && res.json?.error?.code === 131030 && to.startsWith("549") && to.length === 13) {
    res = await attempt("54" + to.slice(3));
  }
  if (!res.ok) console.error("WA send error:", JSON.stringify(res.json));
  return res;
}

async function replyText(to: string, text: string, userId: string | null = null, userName: string | null = null) {
  const res = await sendWhatsAppRaw(to, { type: "text", text: { body: text } });
  await logMessage(to, "out", "text", text, userId, userName);
  return res;
}

// ---------------- Audio TTS con Gemini + MP3 para WhatsApp ----------------
function cleanTextForSpeech(raw: string): string {
  return String(raw || "")
    .replace(/🟢/g, "Semáforo verde: ")
    .replace(/🟡/g, "Semáforo amarillo: ")
    .replace(/🔴/g, "Semáforo rojo: ")
    .replace(/[*_~`#>•]/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 620);
}

function shouldSendVoiceReply(profile: any, incomingMsgType: string): boolean {
  const mode = String(profile?.whatsappVoiceMode || "off").toLowerCase();
  if (mode === "always") return true;
  if (mode === "on_audio" && incomingMsgType === "audio") return true;
  return false;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function downsamplePcm16(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate <= toRate || toRate <= 0) return samples;
  const ratio = fromRate / toRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] || 0;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] || s0;
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

async function encodePcm16ToMp3(pcmBytes: Uint8Array, sampleRate = 24000): Promise<{ mp3: Uint8Array | null; error?: string }> {
  try {
    if (!Mp3Encoder) return { mp3: null, error: "Mp3Encoder no disponible" };

    const rawSamples = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, Math.floor(pcmBytes.byteLength / 2));
    // Reducir a 16kHz mono para minimizar CPU en Supabase Edge Functions y mantener voz nítida en WhatsApp
    const targetRate = sampleRate > 16000 ? 16000 : sampleRate;
    const samples = targetRate < sampleRate ? downsamplePcm16(rawSamples, sampleRate, targetRate) : rawSamples;
    const encoder = new Mp3Encoder(1, targetRate, 32);
    const blockSize = 1152;
    const chunks: Uint8Array[] = [];

    for (let i = 0; i < samples.length; i += blockSize) {
      const slice = samples.subarray(i, Math.min(i + blockSize, samples.length));
      const encoded = encoder.encodeBuffer(slice);
      if (encoded && encoded.length > 0) {
        chunks.push(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength));
      }
    }
    const flushed = encoder.flush();
    if (flushed && flushed.length > 0) {
      chunks.push(new Uint8Array(flushed.buffer, flushed.byteOffset, flushed.byteLength));
    }

    const totalLen = chunks.reduce((s, c) => s + c.length, 0);
    if (totalLen === 0) return { mp3: null, error: "MP3 vacío (0 bytes)" };
    const result = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      result.set(c, offset);
      offset += c.length;
    }
    return { mp3: result };
  } catch (err: any) {
    console.error("PCM->MP3 encode error:", err);
    return { mp3: null, error: `MP3 encode: ${String(err?.message || err).slice(0, 140)}` };
  }
}

async function generateGeminiTtsMp3(spokenText: string): Promise<{ mp3: Uint8Array | null; error?: string }> {
  // Limitar a 280 chars (~10-12s de audio) para evitar timeout de CPU al codificar MP3 en Edge Function
  const clean = cleanTextForSpeech(spokenText).slice(0, 280);
  if (!clean || clean.length < 4) return { mp3: null, error: "Texto vacío para TTS" };
  const apiKey = await getGeminiApiKey();
  if (!apiKey) return { mp3: null, error: "Falta GEMINI_API_KEY" };

  const ttsModel = "gemini-2.5-flash-preview-tts";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 14000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Leé en voz alta en español rioplatense cálido y claro. Solo leé el texto:\n${clean}`,
                },
              ],
            },
          ],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Aoede" },
              },
            },
          },
        }),
      },
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const errStr = `${ttsModel} HTTP ${res.status}: ${errBody.slice(0, 140)}`;
      console.error("Gemini TTS HTTP error:", errStr);
      return { mp3: null, error: errStr };
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p: any) => p?.inlineData?.data || p?.inline_data?.data);
    const inline = audioPart?.inlineData || audioPart?.inline_data;
    if (!inline?.data) {
      const errStr = `${ttsModel} no devolvió inlineData de audio`;
      console.error("Gemini TTS empty audio:", JSON.stringify(json).slice(0, 220));
      return { mp3: null, error: errStr };
    }

    const mime = String(inline.mimeType || inline.mime_type || "audio/L16;rate=24000");
    const rateMatch = mime.match(/rate=(\d+)/i);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const rawBytes = decodeBase64ToBytes(inline.data);

    if (mime.includes("mpeg") || mime.includes("mp3")) return { mp3: rawBytes };
    return await encodePcm16ToMp3(rawBytes, sampleRate);
  } catch (err: any) {
    const errStr = `${ttsModel} exception: ${String(err?.message || err).slice(0, 140)}`;
    console.error("Gemini TTS error:", errStr);
    return { mp3: null, error: errStr };
  } finally {
    clearTimeout(timer);
  }
}

async function uploadWhatsAppAudioMp3(mp3Bytes: Uint8Array): Promise<{ mediaId: string | null; error?: string }> {
  if (!WA_TOKEN) return { mediaId: null, error: "Falta WHATSAPP_ACCESS_TOKEN" };
  try {
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("type", "audio/mpeg");
    form.append("file", new Blob([mp3Bytes], { type: "audio/mpeg" }), "michu_voz.mp3");
    const res = await fetch(`${GRAPH_API}/${WA_PHONE_ID}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WA_TOKEN}` },
      body: form,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json?.id) {
      const errStr = `WA media HTTP ${res.status}: ${JSON.stringify(json).slice(0, 160)}`;
      console.error("WA media upload error:", errStr);
      return { mediaId: null, error: errStr };
    }
    return { mediaId: String(json.id) };
  } catch (err: any) {
    const errStr = `WA media exception: ${String(err?.message || err).slice(0, 140)}`;
    console.error("WA media upload exception:", errStr);
    return { mediaId: null, error: errStr };
  }
}

async function replyAudioFromText(
  to: string,
  spokenText: string,
  userId: string | null = null,
  userName: string | null = null,
): Promise<{ ok: boolean; error?: string }> {
  const gen = await generateGeminiTtsMp3(spokenText);
  if (!gen.mp3) return { ok: false, error: gen.error || "TTS falló" };
  const up = await uploadWhatsAppAudioMp3(gen.mp3);
  if (!up.mediaId) return { ok: false, error: up.error || "Upload WA falló" };
  const res = await sendWhatsAppRaw(to, { type: "audio", audio: { id: up.mediaId } });
  if (res.ok) {
    await logMessage(to, "out", "audio", `[Audio TTS] ${cleanTextForSpeech(spokenText).slice(0, 220)}`, userId, userName);
    return { ok: true };
  }
  return { ok: false, error: `WA send audio HTTP ${res.status}: ${JSON.stringify(res.json || {}).slice(0, 140)}` };
}

// ---------------- Guías de Condiciones de Salud y Semáforo ----------------
const HEALTH_CONDITION_LABELS: Record<string, string> = {
  triglycerides: "🫀 Triglicéridos altos",
  cholesterol: "❤️ Colesterol LDL alto",
  diabetes: "🩺 Diabetes / Glucosa / RI",
  hypertension: "💓 Hipertensión / Bajo sodio",
  celiac: "🌾 Sin TACC / Celíaco",
  lactose: "🥛 Sin lactosa",
};

const HEALTH_CONDITION_GUIDES: Record<string, string> = {
  triglycerides:
    "Triglicéridos altos: EVITAR/REDUCIR azúcares simples (azúcar, dulces, mermeladas comunes, gaseosas, jugos de fruta), harinas refinadas (pan blanco, facturas, galletitas, fideos comunes en exceso), alcohol y frituras/grasas trans. FAVORECER pescados con omega-3 (caballa, sardinas, atún, salmón, merluza), avena, legumbres, verduras, frutas enteras con cáscara en porción moderada, nueces/chía/lino y aceite de oliva crudo.",
  cholesterol:
    "Colesterol LDL alto: EVITAR embutidos, fiambres, manteca, crema, cortes grasos, frituras y ultraprocesados. FAVORECER fibra soluble (avena, legumbres, manzana), aceite de oliva, palta, frutos secos, pescado y carnes magras.",
  diabetes:
    "Diabetes / Control de glucosa / RI: EVITAR azúcares libres, jugos y harinas refinadas solas. FAVORECER carbohidratos integrales en porción medida siempre combinados con proteína, fibra y grasas saludables para evitar picos glucémicos.",
  hypertension:
    "Hipertensión / Bajo sodio: EVITAR fiambres, embutidos, quesos duros salados, caldos en cubito, snacks salados y enlatados sin enjuagar. FAVORECER hierbas aromáticas, limón, verduras frescas y alimentos ricos en potasio.",
  celiac:
    "Celiaquía / Sin TACC: PROHIBIDO trigo, avena, cebada, centeno y contaminación cruzada. Verificar siempre el logo oficial Sin TACC.",
  lactose:
    "Intolerancia a la lactosa: EVITAR leche común, crema y quesos blandos frescos con lactosa. FAVORECER lácteos deslactosados, bebidas vegetales sin azúcar o quesos duros estacionados.",
};

function formatFoodConsultCard(fc: any, healthConditions: string[] = []): string {
  const light = String(fc.trafficLight || "yellow").toLowerCase();
  const icon = light === "green" ? "🟢" : light === "red" ? "🔴" : "🟡";
  const defaultVerdict = light === "green" ? "SÍ, RECOMENDADO" : light === "red" ? "MEJOR EVITAR" : "CON MODERACIÓN";
  const verdict = String(fc.verdictLabel || defaultVerdict).toUpperCase();
  const foodName = String(fc.foodName || "Alimento consultado").slice(0, 90);
  const condLabels = (healthConditions || [])
    .map((c) => HEALTH_CONDITION_LABELS[c])
    .filter(Boolean);
  const condLine = condLabels.length ? `\n_Para tu cuidado: ${condLabels.join(" • ")}_` : "";
  const est = fc.estimatedMeal;
  const macroLine = est && Number(est.kcal) > 0
    ? `\n🔥 *~${Math.round(Number(est.kcal))} kcal* (${Math.round((Number(est.p) || 0) * 10) / 10}g P • ${Math.round((Number(est.c) || 0) * 10) / 10}g C • ${Math.round((Number(est.f) || 0) * 10) / 10}g G${est.name ? ` — ${String(est.name).slice(0, 45)}` : ""})`
    : "";
  const directLine = fc.directAnswer ? `\n\n📌 ${String(fc.directAnswer).trim()}` : "";
  const whyLine = fc.why ? `\n\n${String(fc.why).trim()}` : "";
  const howLine = fc.howToEat ? `\n\n🍽️ *Cómo conviene:* ${String(fc.howToEat).trim()}` : "";
  const alts = Array.isArray(fc.alternatives) ? fc.alternatives.filter(Boolean).slice(0, 3) : [];
  const altsLine = alts.length ? `\n\n🔄 *Buenas alternativas:*\n${alts.map((a: string) => `• ${a}`).join("\n")}` : "";
  return `${icon} *${verdict}* — *${foodName}*${condLine}${macroLine}${directLine}${whyLine}${howLine}${altsLine}\n\n🩺 _Guía nutricional orientativa; consultá siempre con tu médico/nutricionista._`;
}

async function replyButtons(
  to: string,
  bodyText: string,
  buttons: Array<{ id: string; title: string }>,
  userId: string | null = null,
  userName: string | null = null,
) {
  const cleanBtns = buttons.slice(0, 3).map((b) => ({
    type: "reply",
    reply: { id: b.id, title: b.title.slice(0, 20) },
  }));
  const res = await sendWhatsAppRaw(to, {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: bodyText },
      action: { buttons: cleanBtns },
    },
  });
  await logMessage(to, "out", "interactive", bodyText, userId, userName, null, { buttons: cleanBtns });
  return res;
}

async function replyList(
  to: string,
  bodyText: string,
  buttonLabel: string,
  sectionTitle: string,
  rows: Array<{ id: string; title: string; description?: string }>,
  userId: string | null = null,
  userName: string | null = null,
) {
  const res = await sendWhatsAppRaw(to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: { text: bodyText },
      action: {
        button: buttonLabel.slice(0, 20),
        sections: [
          {
            title: sectionTitle.slice(0, 24),
            rows: rows.slice(0, 10).map((r) => ({
              id: r.id,
              title: r.title.slice(0, 24),
              description: r.description ? r.description.slice(0, 72) : undefined,
            })),
          },
        ],
      },
    },
  });
  await logMessage(to, "out", "interactive", bodyText, userId, userName, null, { list: rows.map((r) => r.title) });
  return res;
}

async function downloadWhatsAppMediaBase64(mediaId: string): Promise<{ base64: string; mimeType: string } | null> {
  try {
    const metaRes = await fetch(`${GRAPH_API}/${mediaId}`, {
      headers: { Authorization: `Bearer ${WA_TOKEN}` },
    });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json();
    if (!meta?.url) return null;
    const binRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${WA_TOKEN}` } });
    if (!binRes.ok) return null;
    const buf = new Uint8Array(await binRes.arrayBuffer());
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < buf.length; i += chunk) {
      binary += String.fromCharCode(...buf.subarray(i, i + chunk));
    }
    const rawMime = String(meta.mime_type || binRes.headers.get("content-type") || "image/jpeg");
    return {
      base64: btoa(binary),
      mimeType: rawMime.split(";")[0].trim(),
    };
  } catch (e) {
    console.error("Media download error:", e);
    return null;
  }
}

// ---------------- Helpers Usuario & Macros Michu Fit ----------------
async function getGeminiKey(): Promise<string> {
  if (ENV_GEMINI_KEY) return ENV_GEMINI_KEY;
  const rows = await sbGet("michufit_users?id=eq.sys-auth-config&select=user_doc");
  const doc = rows?.[0]?.user_doc || {};
  if (doc.visionKeyB64) {
    try {
      return atob(String(doc.visionKeyB64)).trim();
    } catch (_) {}
  }
  return String(doc.geminiVisionKey || doc.geminiApiKey || "").trim();
}

function normalizeFoodKey(raw: string): string {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeMicros(raw: any) {
  if (!raw || typeof raw !== "object") return undefined;
  return {
    fiber: Math.max(0, Math.round((Number(raw.fiber) || 0) * 10) / 10),
    sodium: Math.max(0, Math.round(Number(raw.sodium) || 0)),
    sugar: Math.max(0, Math.round((Number(raw.sugar) || 0) * 10) / 10),
    magnesium: Math.max(0, Math.round(Number(raw.magnesium) || 0)),
    potassium: Math.max(0, Math.round(Number(raw.potassium) || 0)),
    calcium: Math.max(0, Math.round(Number(raw.calcium) || 0)),
    iron: Math.max(0, Math.round((Number(raw.iron) || 0) * 10) / 10),
    vitC: Math.max(0, Math.round(Number(raw.vitC) || 0)),
    vitD: Math.max(0, Math.round(Number(raw.vitD) || 0)),
  };
}

function formatCatalogLine(f: any): string {
  const portionBits: string[] = [];
  if (f.servingLabel) portionBits.push(String(f.servingLabel));
  else if (Number(f.unitG) > 0) portionBits.push(`${Number(f.unitG)}g`);
  if (Number(f.unitCount) > 1 && !String(f.servingLabel || "").includes(String(f.unitCount))) {
    portionBits.push(`${Number(f.unitCount)} u`);
  }
  const portionTxt = portionBits.length ? ` [${portionBits.join(" / ")}]` : "";
  const m = f.micros && typeof f.micros === "object"
    ? ` | Micros: fibra ${Number(f.micros.fiber) || 0}g, sodio ${Number(f.micros.sodium) || 0}mg, azúcar ${Number(f.micros.sugar) || 0}g, Mg ${Number(f.micros.magnesium) || 0}mg, K ${Number(f.micros.potassium) || 0}mg, Ca ${Number(f.micros.calcium) || 0}mg, Fe ${Number(f.micros.iron) || 0}mg, VitC ${Number(f.micros.vitC) || 0}mg, VitD ${Number(f.micros.vitD) || 0}UI`
    : "";
  return `- ${f.name}${portionTxt}: ${Math.round(Number(f.kcal) || 0)} kcal, ${Number(f.p) || 0}g P, ${Number(f.c) || 0}g C, ${Number(f.f) || 0}g G${m}`;
}

async function buildFoodCatalogHint(td: any, queryText: string): Promise<string> {
  const sections: string[] = [];
  const qNorm = normalizeFoodKey(queryText);
  const qWords = qNorm.split(" ").filter((w) => w.length >= 3);

  const scoreFood = (f: any): number => {
    const nNorm = normalizeFoodKey(f?.name || "");
    const bNorm = normalizeFoodKey(f?.brand || "");
    const keys = Array.isArray(f?.keys) ? f.keys.map((k: any) => normalizeFoodKey(String(k))) : [];
    const hay = [nNorm, bNorm, ...keys].filter(Boolean).join(" ");
    if (!hay) return 0;
    if (!qNorm) return 1; // Para audios o fotos sin texto: incluir recientes igual
    if (qNorm.includes(nNorm) || nNorm.includes(qNorm)) return 10;
    let hits = 0;
    for (const w of qWords) {
      if (hay.includes(w)) hits++;
    }
    return hits > 0 ? hits * 2 : 0;
  };

  // 1) Alimentos frecuentes personales del usuario (PRIORIDAD MÁXIMA)
  const customList = Array.isArray(td?.customFoods) ? td.customFoods.filter((f: any) => f && f.name) : [];
  if (customList.length > 0) {
    const scoredCustom = customList.map((f: any, idx: number) => ({ f, score: scoreFood(f), idx }));
    const matchedCustom = qNorm
      ? scoredCustom.filter((x: any) => x.score > 0).sort((a: any, b: any) => b.score - a.score)
      : scoredCustom;
    // Aunque haya texto, incluir también los 8 más recientes del usuario por si hay abreviaturas/errores de tipeo
    const chosenMap = new Map<string, any>();
    for (const x of [...matchedCustom, ...scoredCustom.slice(0, 8)]) {
      const k = normalizeFoodKey(x.f.name);
      if (k && !chosenMap.has(k)) chosenMap.set(k, x.f);
      if (chosenMap.size >= 16) break;
    }
    const chosen = Array.from(chosenMap.values());
    if (chosen.length > 0) {
      sections.push(
        "⭐ Alimentos frecuentes guardados por este usuario (PRIORIDAD MÁXIMA — usar estos valores EXACTOS si menciona alguno, escalando proporcionalmente por unidades o gramos):\n" +
          chosen.map(formatCatalogLine).join("\n"),
      );
    }
  }

  // 2) Catálogo global de marcas argentinas Michu Fit (sys-food-catalog)
  try {
    const rows = await sbGet("michufit_users?id=eq.sys-food-catalog&select=user_doc");
    const udoc = rows?.[0]?.user_doc || {};
    const list = Array.isArray(udoc.learnedFoods)
      ? udoc.learnedFoods
      : (Array.isArray(udoc.foods) ? udoc.foods : (Array.isArray(udoc.items) ? udoc.items : []));
    if (Array.isArray(list) && list.length > 0) {
      const scoredGlobal = list
        .filter((f: any) => f && f.name)
        .map((f: any) => ({ f, score: scoreFood(f) }));
      const picked = qNorm
        ? scoredGlobal.filter((x: any) => x.score > 0).sort((a: any, b: any) => b.score - a.score).slice(0, 12).map((x: any) => x.f)
        : scoredGlobal.slice(0, 18).map((x: any) => x.f);
      if (picked.length > 0) {
        sections.push(
          "🇦🇷 Catálogo global de marcas argentinas Michu Fit (priorizar estos valores exactos por porción si coincide el producto, escalando por cantidad):\n" +
            picked.map(formatCatalogLine).join("\n"),
        );
      }
    }
  } catch {
    // ignore catalog fetch errors
  }

  return sections.join("\n\n");
}

async function upsertCustomAndGlobalFood(
  user: any,
  doc: any,
  td: any,
  rawFood: any,
  fallbackLabel = "",
): Promise<{ customItem: any; savedToGlobal: boolean }> {
  const baseName = String(rawFood?.name || fallbackLabel || "Alimento personalizado").trim().slice(0, 95);
  const brand = String(rawFood?.brand || "").trim().slice(0, 40);
  const servingLabel = String(rawFood?.servingLabel || "").trim().slice(0, 45);
  const unitG = Math.max(0, Math.round(Number(rawFood?.unitG) || 0));
  const unitCount = Math.max(0, Math.round(Number(rawFood?.unitCount) || 0));
  const kcal = Math.max(0, Math.round(Number(rawFood?.kcal) || 0));
  const p = Math.max(0, Math.round((Number(rawFood?.p) || 0) * 10) / 10);
  const c = Math.max(0, Math.round((Number(rawFood?.c) || 0) * 10) / 10);
  const f = Math.max(0, Math.round((Number(rawFood?.f) || 0) * 10) / 10);
  const emoji = String(rawFood?.emoji || "📦").slice(0, 4);
  const micros = normalizeMicros(rawFood?.micros);

  const hasBrandInName = brand && normalizeFoodKey(baseName).includes(normalizeFoodKey(brand));
  const fullNameBase = brand && !hasBrandInName ? `${baseName} ${brand}` : baseName;
  const displayName = servingLabel && !fullNameBase.includes("(")
    ? `${fullNameBase} (${servingLabel})`
    : fullNameBase;

  const customItem = {
    id: `cust-${Date.now()}-wsp`,
    name: displayName.slice(0, 120),
    brand,
    servingLabel: servingLabel || (unitG > 0 ? `${unitG}g` : "1 porción"),
    unitG: unitG || 100,
    unitCount: unitCount || 1,
    kcal,
    p,
    c,
    f,
    emoji,
    ...(micros ? { micros } : {}),
    source: "whatsapp_label",
    createdAt: Date.now(),
  };

  // 1) Guardar/actualizar en customFoods personales del usuario
  td.customFoods = Array.isArray(td.customFoods) ? td.customFoods : [];
  const normTarget = normalizeFoodKey(fullNameBase);
  const existingIdx = td.customFoods.findIndex((cf: any) => cf && normalizeFoodKey(cf.name || "") === normTarget);
  if (existingIdx >= 0) {
    customItem.id = td.customFoods[existingIdx].id || customItem.id;
    td.customFoods.splice(existingIdx, 1);
  }
  td.customFoods.unshift(customItem);
  if (td.customFoods.length > 120) td.customFoods = td.customFoods.slice(0, 120);
  delete td.pendingCustomFood;
  await saveUserDoc(user.id, doc);

  // 2) Sumar al catálogo global de marcas argentinas (sys-food-catalog) si es producto comercial / etiqueta válida
  let savedToGlobal = false;
  const shouldSaveGlobal = rawFood?.isCommercialBrand !== false && normTarget.length >= 3 && (kcal > 0 || p > 0 || c > 0 || f > 0);
  if (shouldSaveGlobal) {
    try {
      const rows = await sbGet("michufit_users?id=eq.sys-food-catalog&select=user_doc");
      const existingList: any[] = Array.isArray(rows?.[0]?.user_doc?.learnedFoods)
        ? [...rows[0].user_doc.learnedFoods]
        : [];
      const keySet = new Set<string>([normTarget]);
      const baseNorm = normalizeFoodKey(baseName);
      if (baseNorm.length >= 3) keySet.add(baseNorm);
      if (brand) {
        const brandNorm = normalizeFoodKey(brand);
        if (brandNorm.length >= 3 && !baseNorm.includes(brandNorm)) {
          keySet.add(`${baseNorm} ${brandNorm}`.trim());
        }
      }
      const globalEntry = {
        keys: Array.from(keySet),
        name: displayName.slice(0, 120),
        brand,
        servingLabel: customItem.servingLabel,
        unitG: customItem.unitG,
        unitCount: customItem.unitCount,
        kcal,
        p,
        c,
        f,
        ...(micros ? { micros } : {}),
        emoji,
        isUnit: true,
        isGlobalBrand: true,
        source: "whatsapp_label",
        contributedBy: user.id,
        learnedAt: Date.now(),
      };
      const filtered = existingList.filter((it: any) => it && normalizeFoodKey(it.name || "") !== normTarget);
      filtered.unshift(globalEntry);
      savedToGlobal = await sbUpsert("michufit_users", {
        id: "sys-food-catalog",
        username: "_sys_food_catalog",
        email: "catalog@michufit.system",
        name: "Catálogo Nutricional Global",
        role: "system",
        status: "system_catalog",
        user_doc: {
          id: "sys-food-catalog",
          learnedFoods: filtered.slice(0, 500),
        },
        updated_at: new Date().toISOString(),
      });
    } catch (e) {
      console.error("Global catalog upsert error:", e);
    }
  }

  return { customItem, savedToGlobal };
}

async function findLinkedUser(phone: string) {
  const variants = phoneVariants(phone);
  const inList = variants.map((v) => encodeURIComponent(v)).join(",");
  const links = await sbGet(`michufit_whatsapp_links?phone=in.(${inList})&status=eq.linked&order=updated_at.desc&limit=1`);
  const link = links?.[0];
  if (!link?.user_id) return null;
  const users = await sbGet(`michufit_users?id=eq.${encodeURIComponent(link.user_id)}&select=id,name,email,role,user_doc`);
  return users?.[0] || null;
}

function ensureTodayRecord(td: any, dateKey: string) {
  td.days = td.days || {};
  if (!td.days[dateKey]) {
    td.days[dateKey] = { meals: [], water: 0, exercises: [], exerciseKcal: 0 };
  }
  const d = td.days[dateKey];
  if (!Array.isArray(d.meals)) d.meals = [];
  if (!Array.isArray(d.exercises)) d.exercises = [];
  if (typeof d.water !== "number") d.water = 0;
  return d;
}

function computeNavyLeanKg(td: any, prof: any): number | null {
  const mLogs = Array.isArray(td?.measurementsLog)
    ? [...td.measurementsLog].filter((m: any) => m && m.date).sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)))
    : [];
  if (!mLogs.length) return null;
  const sex = prof.sex || "male";
  const height = Number(prof.height) || 172;
  const curW = Number(prof.weight) || 78;
  for (let i = mLogs.length - 1; i >= 0; i--) {
    const entry = mLogs[i];
    const weight = curW;
    const neck = Number(entry.neck) || 0;
    const waist = Number(entry.waist) || 0;
    const hip = Number(entry.hip) || 0;
    let bfPct: number | null = null;
    if (sex === "female") {
      if (neck >= 20 && waist >= 45 && hip >= 55 && (waist + hip - neck) > 15 && height >= 110) {
        const raw = 495 / (1.29579 - 0.35004 * Math.log10(waist + hip - neck) + 0.22100 * Math.log10(height)) - 450;
        if (isFinite(raw)) bfPct = Math.round(Math.max(8, Math.min(60, raw)) * 10) / 10;
      }
    } else {
      if (neck >= 22 && waist >= 45 && (waist - neck) > 8 && height >= 110) {
        const raw = 495 / (1.0324 - 0.19077 * Math.log10(waist - neck) + 0.15456 * Math.log10(height)) - 450;
        if (isFinite(raw)) bfPct = Math.round(Math.max(4, Math.min(55, raw)) * 10) / 10;
      }
    }
    if (bfPct !== null) {
      const leanKg = Math.round(weight * (1 - bfPct / 100) * 10) / 10;
      if (leanKg > 20) return leanKg;
    }
  }
  return null;
}

function computeAdaptiveTdeeReal(td: any, formulaTdee: number, bmr: number) {
  const daysMap = td?.days || {};
  const wLogsRaw = Array.isArray(td?.weightLog) ? [...td.weightLog] : [];
  const nowMs = Date.now();
  const maxWindowDays = 21;

  const validWeights = wLogsRaw
    .filter((x: any) => x && x.date && Number(x.weight) > 30)
    .sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));

  let ema: number | null = null;
  const trendPoints = validWeights.map((pt: any) => {
    const wNum = Number(pt.weight);
    ema = ema === null ? wNum : (0.35 * wNum + 0.65 * ema);
    return { date: pt.date, ms: Date.parse(pt.date + "T12:00:00"), rawW: wNum, trendW: ema };
  }).filter((pt: any) => !isNaN(pt.ms) && (nowMs - pt.ms) <= (maxWindowDays + 7) * 86400000);

  const validFoodDays: Array<{ netKcal: number }> = [];
  for (const [dKey, dRec] of Object.entries<any>(daysMap)) {
    const dMs = Date.parse(dKey + "T12:00:00");
    if (isNaN(dMs) || (nowMs - dMs) > maxWindowDays * 86400000 || dMs > nowMs + 86400000) continue;
    const meals = Array.isArray(dRec?.meals) ? dRec.meals : [];
    let kcalSum = 0;
    for (const m of meals) {
      if (m && m.planned && !m.consumed && m.checked !== true) continue;
      kcalSum += Number(m.kcal) || 0;
    }
    if (kcalSum >= 750) {
      const exKcal = Number(dRec.exerciseKcal) || 0;
      validFoodDays.push({ netKcal: kcalSum - exKcal });
    }
  }

  const foodDaysCount = validFoodDays.length;
  const firstW = trendPoints.length >= 2 ? trendPoints[0] : null;
  const lastW = trendPoints.length >= 2 ? trendPoints[trendPoints.length - 1] : null;
  const weightSpanDays = (firstW && lastW) ? Math.max(0, Math.round((lastW.ms - firstW.ms) / 86400000)) : 0;

  if (foodDaysCount < 5 || trendPoints.length < 2 || weightSpanDays < 5 || !firstW || !lastW) {
    return { ready: false, blendedTdee: formulaTdee };
  }

  const avgNetKcal = validFoodDays.reduce((a, x) => a + x.netKcal, 0) / foodDaysCount;
  const deltaKgPerDay = (lastW.trendW - firstW.trendW) / weightSpanDays;
  const rawEmpiricalTdee = Math.round(avgNetKcal - (deltaKgPerDay * 7700));
  const confidence = Math.min(0.85, Math.max(0.45, foodDaysCount / 14));
  const minPhysio = Math.round(bmr * 0.78);
  const maxPhysio = Math.round(formulaTdee * 1.35);
  const clampedEmpirical = Math.max(minPhysio, Math.min(maxPhysio, rawEmpiricalTdee));
  const blendedTdee = Math.round(clampedEmpirical * confidence + formulaTdee * (1 - confidence));
  return { ready: true, blendedTdee };
}

function computeHabitualSlotRanges(td: any, baseTargetKcal: number) {
  const daysObj = td?.days && typeof td.days === "object" ? td.days : {};
  const recentKeys = Object.keys(daysObj).sort().slice(-30);
  const buckets: Record<string, number[]> = { breakfast: [], lunch: [], snack: [], dinner: [] };

  for (const dk of recentKeys) {
    const day = daysObj[dk];
    if (!day || !Array.isArray(day.meals)) continue;
    const sums: Record<string, number> = { breakfast: 0, lunch: 0, snack: 0, dinner: 0 };
    for (const m of day.meals) {
      if (!m || m.planned === true) continue;
      const mt = String(m.mealType || "lunch").toLowerCase();
      const slot = mt === "merienda" ? "snack" : (sums[mt] !== undefined ? mt : "");
      if (slot) sums[slot] += Math.max(0, Number(m.kcal) || 0);
    }
    if (sums.breakfast >= 80) buckets.breakfast.push(sums.breakfast);
    if (sums.lunch >= 180) buckets.lunch.push(sums.lunch);
    if (sums.snack >= 60) buckets.snack.push(sums.snack);
    if (sums.dinner >= 180) buckets.dinner.push(sums.dinner);
  }

  const fallbackShare: Record<string, number> = { breakfast: 0.20, lunch: 0.34, snack: 0.14, dinner: 0.32 };
  const makeRange = (slot: string) => {
    const arr = buckets[slot];
    const fromHistory = arr.length >= 2;
    const avg = fromHistory
      ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length)
      : Math.round(baseTargetKcal * fallbackShare[slot]);
    return {
      avg,
      min: Math.max(120, Math.round(avg * 0.85)),
      max: Math.round(avg * 1.15),
      fromHistory,
    };
  };

  return {
    breakfast: makeRange("breakfast"),
    lunch: makeRange("lunch"),
    snack: makeRange("snack"),
    dinner: makeRange("dinner"),
  };
}

function computeDayStats(td: any, dateKey: string) {
  const p = td.profile || {};
  const d = ensureTodayRecord(td, dateKey);
  const consumedMeals = d.meals.filter((m: any) => !(m.planned && !m.consumed && m.checked !== true));
  const kcal = Math.round(consumedMeals.reduce((s: number, m: any) => s + (Number(m.kcal) || 0), 0));
  const prot = Math.round(consumedMeals.reduce((s: number, m: any) => s + (Number(m.p) || 0), 0) * 10) / 10;
  const carb = Math.round(consumedMeals.reduce((s: number, m: any) => s + (Number(m.c) || 0), 0) * 10) / 10;
  const fat = Math.round(consumedMeals.reduce((s: number, m: any) => s + (Number(m.f) || 0), 0) * 10) / 10;
  const exKcal = Math.round(Number(d.exerciseKcal) || d.exercises.reduce((s: number, e: any) => s + (Number(e.kcal) || 0), 0));

  // Cálculo idéntico a computeNutritionTargets() de michufit_app.html
  const w = Number(p.weight) || 75;
  const h = Number(p.height) || 170;
  const age = Number(p.age) || 30;
  const act = Number(p.activity) || 1.375;
  const metMode = p.metabolicMode || "standard";
  const sexOffset = p.sex === "female" ? -161 : 5;
  const bmr = Math.round(10 * w + 6.25 * h - 5 * age + sexOffset);
  const formulaTdee = Math.round(bmr * act);
  const adaptiveInfo = computeAdaptiveTdeeReal(td, formulaTdee, bmr);

  let tdee = formulaTdee;
  if (metMode === "thrifty_mild") tdee = Math.round(formulaTdee * 0.91);
  else if (metMode === "thrifty_strong") tdee = Math.round(formulaTdee * 0.85);
  else if (metMode === "fast") tdee = Math.round(formulaTdee * 1.09);
  else if (metMode === "adaptive") tdee = adaptiveInfo.ready ? adaptiveInfo.blendedTdee : Math.round(formulaTdee * 0.92);

  let deficit = 500;
  if (p.deficitType === "light") deficit = 300;
  else if (p.deficitType === "recommended") deficit = 500;
  else if (p.deficitType === "aggressive") deficit = 750;
  else if (p.deficitType === "maintain") deficit = 0;
  else if (p.deficitType === "surplus_lean") deficit = -300;
  else if (p.deficitType === "surplus_recommended") deficit = -450;
  else if (p.deficitType === "surplus_aggressive") deficit = -650;
  else if (p.deficitType === "custom_surplus") deficit = -Math.abs(Number(p.customDeficit) || 350);
  else if (p.deficitType === "custom") deficit = Number(p.customDeficit) || 500;

  const isThriftyActive = tdee < formulaTdee - 80;
  const minSafe = p.sex === "female"
    ? (isThriftyActive ? 1150 : 1200)
    : (isThriftyActive ? 1350 : 1450);
  const baseTargetKcal = Math.max(minSafe, tdee - deficit);
  const isSurplus = (tdee - baseTargetKcal) < 0;
  const targetKcal = baseTargetKcal + exKcal;

  // Meta de proteína idéntica a la app (por Masa Magra Navy si existe)
  const leanKg = computeNavyLeanKg(td, p);
  const usingLeanMass = Boolean(leanKg && leanKg > 20);
  let targetProt = 140;
  if (p.macroPreset === "high_protein") {
    targetProt = usingLeanMass ? Math.round((leanKg as number) * 2.1) : Math.round(w * 2.0);
  } else if (p.macroPreset === "balanced") {
    if (usingLeanMass) targetProt = Math.round((leanKg as number) * 1.8);
    else if (isSurplus) targetProt = Math.round(w * 1.9);
    else targetProt = Math.round((baseTargetKcal * 0.30) / 4);
  } else {
    targetProt = usingLeanMass ? Math.round((leanKg as number) * 2.2) : Math.round((baseTargetKcal * 0.35) / 4);
  }

  const remKcal = targetKcal - kcal;
  const remProt = Math.max(0, Math.round(targetProt - prot));
  const slotRanges = computeHabitualSlotRanges(td, baseTargetKcal);
  return {
    kcal,
    prot,
    carb,
    fat,
    exKcal,
    tdee,
    targetKcal,
    targetProt,
    remKcal,
    remProt,
    slotRanges,
    water: Number(d.water) || 0,
    waterGoal: Number(p.waterGoal) || 8,
    mealsCount: consumedMeals.length,
    mealsList: consumedMeals.map((m: any) => `${m.name} (${m.kcal} kcal)`).slice(-8),
    exercisesList: d.exercises.map((e: any) => `${e.name} (${e.minutes || 0} min, -${e.kcal || 0} kcal)`).slice(-8),
    weightKg: w,
    dietType: String(p.dietType || p.macroPreset || "balanced"),
    healthConditions: Array.isArray(p.healthConditions) ? p.healthConditions : [],
    healthNotes: String(p.healthNotes || "").trim(),
    simpleHealthMode: Boolean(p.simpleHealthMode),
    whatsappVoiceMode: String(p.whatsappVoiceMode || "off"),
    allergies: Array.isArray(p.allergies) ? p.allergies : [],
  };
}

async function saveUserDoc(userId: string, userDoc: any) {
  return await sbPatch(`michufit_users?id=eq.${encodeURIComponent(userId)}`, {
    user_doc: userDoc,
    updated_at: new Date().toISOString(),
  });
}

function greetingByHour(hour: number): string {
  if (hour >= 5 && hour < 12) return "¡Buen día";
  if (hour >= 12 && hour < 20) return "¡Buenas tardes";
  return "¡Buenas noches";
}

async function getRecentChatContext(phone: string): Promise<string> {
  try {
    const rows = await sbGet(
      `michufit_whatsapp_messages?phone=eq.${encodeURIComponent(normalizePhone(phone))}&select=direction,body&order=created_at.desc&limit=4`,
    );
    if (!Array.isArray(rows) || rows.length <= 1) return "";
    // Excluir el mensaje recién logueado (rows[0]) y quedarnos con los 3 previos
    const prev = rows.slice(1, 4).reverse();
    return "Últimos mensajes recientes de esta charla:\n" +
      prev.map((m: any) => `- ${m.direction === "in" ? "Usuario" : "Michu"}: ${String(m.body || "").slice(0, 140)}`).join("\n");
  } catch {
    return "";
  }
}

function formatRecipeCard(recipe: any): string {
  const emoji = String(recipe?.emoji || "👨‍🍳").slice(0, 4);
  const title = String(recipe?.title || "Receta adaptada").trim().slice(0, 80);
  const servings = Math.max(1, Math.round(Number(recipe?.servings) || 1));
  const kcal = Math.max(0, Math.round(Number(recipe?.kcal) || 0));
  const p = Math.max(0, Math.round((Number(recipe?.p) || 0) * 10) / 10);
  const c = Math.max(0, Math.round((Number(recipe?.c) || 0) * 10) / 10);
  const f = Math.max(0, Math.round((Number(recipe?.f) || 0) * 10) / 10);
  const fitReason = String(recipe?.fitReason || "").trim().slice(0, 120);
  const ingredients = Array.isArray(recipe?.ingredients)
    ? recipe.ingredients.map((x: any) => `• ${String(x || "").trim()}`).filter((x: string) => x.length > 2).slice(0, 7)
    : [];
  const steps = Array.isArray(recipe?.steps)
    ? recipe.steps.map((x: any, idx: number) => `${idx + 1}. ${String(x || "").trim()}`).filter((x: string) => x.length > 3).slice(0, 4)
    : [];
  const tip = String(recipe?.tip || "").trim().slice(0, 110);

  const lines: string[] = [
    `${emoji} *${title}*${servings > 1 ? ` (${servings} porciones — macros x1)` : " (1 porción)"}`,
    `🔥 *${kcal} kcal* • 🥩 ${p}g P • 🌾 ${c}g C • 🥑 ${f}g G`,
  ];
  if (fitReason) lines.push(`🎯 _${fitReason}_`);
  if (ingredients.length) {
    lines.push("", "*Ingredientes:*", ...ingredients);
  }
  if (steps.length) {
    lines.push("", "*Preparación:*", ...steps);
  }
  if (tip) {
    lines.push("", `💡 _${tip}_`);
  }

  let out = lines.join("\n");
  // Meta WhatsApp limita body.text de mensajes interactivos con botones a 1024 caracteres
  if (out.length > 995) {
    out = out.slice(0, 992).trimEnd() + "…";
  }
  return out;
}

// ---------------- Motor IA Gemini (Texto + Foto + Audio) ----------------
async function parseUserMessageWithGemini(
  text: string,
  media: { base64: string; mimeType: string } | null,
  stats: ReturnType<typeof computeDayStats>,
  userName: string,
  catalogHint: string,
  defaultSlot: string,
  moodMode = "tender",
  recentContext = "",
) {
  const apiKey = await getGeminiKey();
  if (!apiKey) return null;

  const toneGuide = moodMode === "sarcastic"
    ? "Tono: cálido, cercano y cómplice en español rioplatense (vos), con un toque simpático de humor felino sin ser agresivo."
    : "Tono: súper amable, cálido, empático y motivador en español rioplatense (vos), como un amigo nutricionista cercano.";

  const mealsReal = stats.mealsList.length ? stats.mealsList.join("; ") : "ninguna todavía";
  const exReal = stats.exercisesList.length ? stats.exercisesList.join("; ") : "ninguno todavía";
  const condList: string[] = Array.isArray(stats.healthConditions) ? stats.healthConditions : [];
  const healthGuidesBlock = condList.length
    ? `\nCUIDADOS DE SALUD ACTIVOS DEL USUARIO (APLICAR SIEMPRE):\n${condList.map((c) => `- ${HEALTH_CONDITION_GUIDES[c] || c}`).join("\n")}${stats.healthNotes ? `\n- Nota personal del usuario: ${stats.healthNotes}` : ""}`
    : (stats.healthNotes ? `\nNOTA DE SALUD DEL USUARIO: ${stats.healthNotes}` : "");

  const simpleToneNote = stats.simpleHealthMode
    ? "\nMODO ADULTO MAYOR / CLARO Y AMIGABLE ACTIVO: Hablá con tono muy cálido, respetuoso, claro y sencillo (sin jerga fitness como 'macros', 'déficit', 'cutting' o 'bulk'); enfocate en salud, porciones cotidianas (ej: 'media taza', 'un puñadito') y bienestar."
    : "";

  const prefsLine = [
    stats.dietType ? `Dieta: ${stats.dietType}` : "",
    condList.length ? `Cuidados nutricionales: ${condList.map((c) => HEALTH_CONDITION_LABELS[c] || c).join(", ")}` : "",
    stats.allergies?.length ? `Intolerancias: ${stats.allergies.join(", ")}` : "",
  ].filter(Boolean).join(" | ");

  const sr = stats.slotRanges;
  const rangesLine = `Desayuno ~${sr.breakfast.min}-${sr.breakfast.max} kcal | Almuerzo ~${sr.lunch.min}-${sr.lunch.max} kcal${sr.lunch.fromHistory ? " (tu promedio real)" : ""} | Merienda ~${sr.snack.min}-${sr.snack.max} kcal | Cena ~${sr.dinner.min}-${sr.dinner.max} kcal${sr.dinner.fromHistory ? " (tu promedio real)" : ""}`;

  const prompt = `Sos Michu, el gatito asistente nutricional argentino de Michu Fit hablando por WhatsApp con ${userName}.
${toneGuide}${simpleToneNote}
Contexto REAL de hoy de ${userName} (peso actual ${stats.weightKg} kg${prefsLine ? ` • ${prefsLine}` : ""}):
- Consumió: ${stats.kcal} / ${stats.targetKcal} kcal (le quedan ${stats.remKcal} kcal), proteína ${stats.prot}g / ${stats.targetProt}g, agua ${stats.water}/${stats.waterGoal} vasos.
- Rango calórico habitual por comida de ${userName}: ${rangesLine}.
- Comidas REALES guardadas hoy: ${mealsReal}.
- Entrenamientos REALES guardados hoy: ${exReal}.${healthGuidesBlock}
(Si el usuario pregunta por un alimento, pide sugerencias o recetas, respetá SIEMPRE sus cuidados nutricionales/condiciones de salud arriba; no des diagnósticos médicos.)
Momento sugerido por horario actual: "${defaultSlot}".
${catalogHint}
${recentContext}

Analizá el mensaje (texto, foto de comida/tabla nutricional o audio) y devolvé ÚNICAMENTE un JSON válido con esta estructura exacta:
{
  "intent": "food_consult" | "log_food" | "save_custom_food" | "suggest_recipe" | "log_exercise" | "log_water" | "log_weight" | "query_day" | "chat",
  "foodConsult": {
    "foodName": "Nombre claro del alimento o producto consultado (ej: Banana madura, Polenta con queso, Galletitas de agua)",
    "trafficLight": "green" | "yellow" | "red",
    "verdictLabel": "SÍ, RECOMENDADO" | "CON MODERACIÓN" | "MEJOR EVITAR",
    "directAnswer": "Si el usuario además hizo una pregunta puntual (ej: calorías, gramos de azúcar o proteína), respondela acá en 1 oración exacta",
    "why": "Explicación clara y directa de 2 a 3 oraciones sobre cómo impacta ese alimento en sus condiciones de salud (ej: triglicéridos, glucosa, colesterol, presión) o en su objetivo",
    "howToEat": "Porción cotidiana sugerida y cómo combinarlo para cuidarse mejor (ej: media banana poco madura con un puñadito de nueces)",
    "alternatives": ["Alternativa 1 recomendada en Argentina", "Alternativa 2 recomendada", "Alternativa 3 recomendada"],
    "spokenSummary": "Resumen hablado natural, cálido y pausado en español rioplatense sin emojis ni símbolos ni asteriscos (máx 360 chars) para leer en nota de voz",
    "estimatedMeal": { "name": "Porción estándar (ej: 1 banana mediana ~115g)", "kcal": 0, "p": 0, "c": 0, "f": 0, "emoji": "🍽️" }
  },
  "meal": {
    "name": "Descripción clara y concisa en español argentino (ej: 200g pechuga de pollo + ensalada)",
    "kcal": 0,
    "p": 0,
    "c": 0,
    "f": 0,
    "emoji": "🍽️",
    "mealType": "breakfast" | "lunch" | "snack" | "dinner" | "extra",
    "matchedSavedFood": "Nombre del alimento guardado si usaste uno del catálogo frecuente/global, o vacío",
    "micros": { "fiber": 0, "sodium": 0, "sugar": 0, "magnesium": 0, "potassium": 0, "calcium": 0, "iron": 0, "vitC": 0, "vitD": 0 }
  },
  "customFood": {
    "name": "Nombre limpio del producto sin porción (ej: Tostadas Clásicas Riera)",
    "brand": "Marca si se ve o menciona (ej: Riera, La Serenísima, Granix, Ser)",
    "servingLabel": "Porción exacta de la etiqueta (ej: 30g / 5 unidades)",
    "unitG": 30,
    "unitCount": 5,
    "kcal": 0,
    "p": 0,
    "c": 0,
    "f": 0,
    "emoji": "📦",
    "isCommercialBrand": true,
    "micros": { "fiber": 0, "sodium": 0, "sugar": 0, "magnesium": 0, "potassium": 0, "calcium": 0, "iron": 0, "vitC": 0, "vitD": 0 }
  },
  "recipe": {
    "title": "Nombre rico y claro en español argentino (ej: Ñoquis con estofado magro)",
    "emoji": "🍝",
    "mealType": "breakfast" | "lunch" | "snack" | "dinner" | "extra",
    "servings": 1,
    "kcal": 0,
    "p": 0,
    "c": 0,
    "f": 0,
    "micros": { "fiber": 0, "sodium": 0, "sugar": 0, "magnesium": 0, "potassium": 0, "calcium": 0, "iron": 0, "vitC": 0, "vitD": 0 },
    "ingredients": ["160g ñoquis de papa o calabaza", "150g cuadril/peceto magro en cubos", "..."],
    "steps": ["Paso 1 conciso...", "Paso 2 conciso...", "Paso 3 conciso..."],
    "fitReason": "Ej: Encaja en tu rango habitual de almuerzo (~500-620 kcal) y suma buena proteína",
    "tip": "Tip práctico breve (máx 85 chars)"
  },
  "exercise": {
    "name": "Descripción del ejercicio (ej: Musculación / Gimnasio, Correr, Bici)",
    "minutes": 0,
    "kcal": 0,
    "emoji": "🏋️"
  },
  "waterGlasses": 0,
  "weightKg": 0,
  "healthTip": "Si el usuario tiene condiciones de salud activas y registró una comida (log_food), 1 consejo breve y útil (máx 110 chars) relacionado con su condición; si no, vacío",
  "comment": "Frase muy breve (máx 90 chars), amable y natural comentando lo registrado",
  "reply": "Respuesta amable, natural y útil en español rioplatense (máx 380 chars) cuando intent es query_day o chat",
  "spokenSummary": "Opcional: versión hablada limpia y cálida (sin emojis ni asteriscos, máx 340 chars) para leer en voz alta cuando sea chat, query_day o receta"
}
Reglas ESTRICTAS:
- PREGUNTAS PUNTUALES DE CALORÍAS / MACROS (ej: "¿cuántas calorías tiene una banana?", "¿cuánta proteína tiene un huevo?", "¿cuántos carbos tiene el arroz?"):
  * Respondé SIEMPRE lo que preguntó el usuario de forma directa y exacta PRIMERO usando intent="chat" (en "reply" poné el dato exacto por porción habitual y/o cada 100g, ej: "🍌 Una banana mediana (~115g sin cáscara) tiene aprox. *105 kcal* (1.3g P • 27g C • 0.4g G • 3g fibra)."). Si tiene condiciones de salud activas, podés sumar al final 1 línea breve de cuidado sin desviar la respuesta. Completá también "spokenSummary" con esa respuesta clara.
- SEMÁFORO / CONSULTA DE ALIMENTOS ("¿Puedo comer X?"):
  * Usá intent="food_consult" SOLO cuando el usuario pregunta si PUEDE o CONVIENE comer/tomar un alimento o producto, si le sube los triglicéridos/colesterol/azúcar/presión, si es bueno o malo para su condición, o manda foto de un producto/etiqueta en el súper preguntando "¿esto lo puedo llevar/comer?" (NUNCA lo anotes como log_food porque solo está preguntando).
  * Completá SIEMPRE "foodConsult.estimatedMeal" con las calorías y macros realistas de la porción estándar para que también vea el dato nutricional.
  * Evaluá con criterio nutricional estricto según sus CUIDADOS DE SALUD ACTIVOS (en especial triglicéridos altos, colesterol, diabetes, hipertensión, celiaquía, lactosa).
  * Elegí trafficLight="green" (ayuda a mejorar su condición), "yellow" (solo con moderación/porción medida y buena combinación), o "red" (conviene evitar porque empeora su condición).
  * Completá siempre "foodConsult.spokenSummary" en tono cálido, claro y natural (sin emojis ni asteriscos) listo para ser escuchado en una nota de voz.
- RECETAS ADAPTADAS AL USUARIO:
  * Si pide una receta, cómo preparar o adaptar un plato/antojo (ej: "receta de ñoquis con estofado de carne", "pasame una receta fit de pizza", "qué puedo cocinar con pollo y zapallito", "dame una idea de cena rica con receta") -> intent="suggest_recipe".
  * Adaptá el plato con ingredientes reales de Argentina (cortes magros como cuadril/peceto/nalga/pechuga, verduras, porciones inteligentes) para que los macros POR PORCIÓN encajen justo dentro de su rango habitual de esa comida (${rangesLine}) y sin pasarse si hoy le quedan pocas calorías (${stats.remKcal} kcal).
  * Respetá estrictamente su dieta, cuidados (hipertensión -> hierbas/especias y bajo sodio; diabetes -> más fibra/proteína y carbohidratos medidos; colesterol -> cortes magros y oliva medido) e intolerancias.
  * "ingredients": 4 a 6 ítems breves con gramos/medidas exactas (para 1 porción, o si pidió "para N personas" indicá servings=N con ingredientes para N y macros POR 1 porción).
  * "steps": 3 o 4 pasos súper claros y concisos (máx 115 chars cada paso) para que se lea cómodo en el celular.
  * Asegurá coherencia matemática entre gramos de ingredientes y kcal/P/C/G/micros por porción (4*P + 4*C + 9*F ≈ kcal).
- TABLAS NUTRICIONALES / ALIMENTOS PERSONALIZADOS:
  * Si el usuario pide guardar un alimento frecuente/personalizado (ej: "guardame esto como Tostadas Riera", "agregá a frecuentes", "subí este producto") O envía una FOTO DE UNA TABLA NUTRICIONAL / ENVASE sin decir que lo comió ahora -> intent="save_custom_food". Leé con precisión quirúrgica los valores por porción de la etiqueta en "customFood" (kcal, p, c, f, fiber, sodium, sugar, calcium, iron, etc., unitG en gramos de la porción, unitCount = cantidad de unidades/fetas/galletitas de la porción o 1 si no aplica, isCommercialBrand=true si es producto comercial con marca o tabla nutricional).
  * Si envía una foto de tabla nutricional Y ADEMÁS dice que comió una cantidad (ej: "comí 3 de estas tostadas Riera") -> intent="log_food" calculando "meal" escalado a lo comido, Y TAMBIÉN completá "customFood" con los datos por porción de la etiqueta para ofrecer guardarlo con 1 toque.
- USO DE ALIMENTOS GUARDADOS: Si el usuario menciona por texto o audio un alimento que figura arriba en "⭐ Alimentos frecuentes guardados" o "🇦🇷 Catálogo global de marcas argentinas", USÁ OBLIGATORIAMENTE esos valores exactos (escalando por regla de tres según unidades o gramos indicados, ej: si la etiqueta es 5 unidades = 118 kcal y comió 3 unidades -> 71 kcal) y poné su nombre en "meal.matchedSavedFood".
- Si menciona comida/bebida calórica que YA COMIÓ o envía foto de un plato servido o audio contando qué comió -> intent="log_food" con macros realistas (usar mealType indicado si dice desayuné/almorcé/merendé/cené/snack, si no "${defaultSlot}").
- Si menciona entrenamiento/ejercicio físico que hizo o pide agregar un entrenamiento (ej "hice 40 min de musculación", "corrí 5km", "agregame 40 min de gym") -> intent="log_exercise" calculando kcal realistas según peso ${stats.weightKg} kg y minutos.
- Si dice que tomó agua (ej "2 vasos de agua", "500ml agua") -> intent="log_water", waterGlasses = vasos de 250ml redondeados (>=1).
- Si reporta su peso corporal (ej "peso 85.4", "hoy pesé 72,3") -> intent="log_weight", weightKg = número decimal.
- Si pregunta si algo ya está guardado -> verificá ÚNICAMENTE las listas REALES de arriba. NUNCA afirmes que algo está guardado si no figura en la lista real. Si falta y te está pidiendo agregarlo, usá log_food o log_exercise para guardarlo ahora mismo.
- Si pregunta cuántas calorías le quedan o pide un consejo rápido sin receta -> intent="query_day" usando los datos reales de arriba.
- Si solo está saludando o charlando -> intent="chat" (en chat NUNCA digas que guardaste/anotaste nada).
- Números redondeados a 1 decimal en p/c/f y entero en kcal.`;

  const parts: any[] = [{ text: prompt }];
  if (text) parts.push({ text: `Mensaje del usuario: ${text}` });
  if (media) {
    parts.push({ inline_data: { mime_type: media.mimeType, data: media.base64 } });
  }

  const models = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-2.5-flash"];
  for (const model of models) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              temperature: 0.35,
              responseMimeType: "application/json",
            },
          }),
        },
      );
      if (!res.ok) continue;
      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
      const clean = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
      if (clean) return JSON.parse(clean);
    } catch (_) {
      continue;
    }
  }
  return null;
}

// ---------------- Flujo de Vinculación ----------------
async function handleLinkAttempt(phone: string, text: string): Promise<boolean> {
  const normPhone = normalizePhone(phone);
  // 1) Código VINCULAR-XXXXXX generado desde el botón de la app
  const codeMatch = text.match(/VINCULAR[-:\s]+([A-Z0-9]{4,12})/i);
  if (codeMatch) {
    const code = codeMatch[1].toUpperCase();
    const rows = await sbGet(`michufit_whatsapp_links?link_code=eq.${encodeURIComponent(code)}&limit=1`);
    const link = rows?.[0];
    if (!link) {
      await replyText(phone, "🐱 No encontré ese código de vinculación. Volvé a tocar *📲 Vincular mi WhatsApp* en Perfil / Cuenta de Michu Fit.");
      return true;
    }
    // Desvincular teléfonos anteriores del mismo usuario o código
    await sbPatch(`michufit_whatsapp_links?id=eq.${link.id}`, {
      phone: normPhone,
      status: "linked",
      linked_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await replyButtons(
      phone,
      `🐱 ¡Listo, *${link.user_name || "Campeón"}*! Tu WhatsApp quedó vinculado con tu cuenta de *Michu Fit*.\n\nA partir de ahora podés mandarme:\n• Texto: _"2 huevos revueltos y 1 tostada"_\n• 📸 Foto de tu plato o etiqueta\n• 🎙️ Audio corto contando qué comiste\n• 💧 _"2 vasos de agua"_ o ⚖️ _"peso 85.4"_`,
      [
        { id: "day_summary", title: "📊 Ver mi día" },
        { id: "water_plus_1", title: "💧 +1 Agua" },
        { id: "open_menu", title: "⚙️ Opciones" },
      ],
      link.user_id,
      link.user_name,
    );
    return true;
  }

  // 2) Si escribe VINCULAR email@..., por seguridad dirigirlo al botón con código único de la App
  const emailMatch = text.match(/VINCULAR\s+([^\s@]+@[^\s@]+\.[^\s@]+)/i);
  if (emailMatch) {
    await replyButtons(
      phone,
      `🔐 Por seguridad de tu cuenta, para vincular un correo existente entrá a *Michu Fit* (https://michu-fit.github.io/michufit/) → menú *☰* → *👤 Perfil / Cuenta* → tocá *📲 Vincular mi WhatsApp* (se genera tu código único en 1 toque).\n\n¿O querés crear una cuenta nueva acá mismo?`,
      [
        { id: "onboard_start", title: "✨ Crear cuenta acá" },
        { id: "link_help", title: "🔗 Cómo vincular" },
      ],
    );
    return true;
  }

  return false;
}

// ---------------- Alta Express de Nuevos Usuarios por WhatsApp ----------------
async function hashAppPassword(pwd: string): Promise<string> {
  const bytes = new TextEncoder().encode("michufit_salt_v1_" + String(pwd || "").trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseBasicStatsFromText(raw: string): { sex: "male" | "female"; age: number; height: number; weight: number } | null {
  const t = String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/,/g, ".");

  const tNoMeters = t.replace(/\d+(?:\.\d+)?\s*(?:m|mts|metros)\b/g, " ");
  let sex: "male" | "female" | null = null;
  if (/\b(mujer|femenino|femenina|chica|fem|f)\b/.test(tNoMeters)) sex = "female";
  else if (/\b(hombre|masculino|varon|chico|masc|h)\b/.test(tNoMeters)) sex = "male";
  else if (/\bm\b/.test(tNoMeters)) sex = "female";
  if (!sex) return null;

  const nums = (t.match(/\d+(?:\.\d+)?/g) || []).map((x) => Number(x)).filter((n) => Number.isFinite(n));
  if (nums.length < 3) return null;

  let age: number | null = null;
  let height: number | null = null;
  let weight: number | null = null;

  // 1) Buscar por unidades explícitas primero
  const mAge = t.match(/(\d{2})\s*(?:anos|a\b)/);
  if (mAge) age = Number(mAge[1]);
  const mHeightM = t.match(/\b(1\.\d{1,2}|2\.\d{1,2})\s*(?:m|mts|metros)?\b/);
  if (mHeightM) height = Math.round(Number(mHeightM[1]) * 100);
  const mHeightCm = t.match(/\b(1[2-9]\d|2[0-2]\d)\s*(?:cm)?\b/);
  if (!height && mHeightCm) height = Number(mHeightCm[1]);
  const mWeight = t.match(/(\d{2,3}(?:\.\d+)?)\s*(?:kg|kilos|k\b)/);
  if (mWeight) weight = Number(mWeight[1]);

  // 2) Completar con orden natural [edad, altura, peso] para números restantes
  const remaining = nums.filter((n) => {
    if (age !== null && Math.abs(n - age) < 0.01) return false;
    if (height !== null && (Math.abs(n - height) < 0.01 || Math.abs(n * 100 - height) < 0.5)) return false;
    if (weight !== null && Math.abs(n - weight) < 0.01) return false;
    return true;
  });

  if (height === null) {
    const hCand = remaining.find((n) => (n >= 120 && n <= 230) || (n >= 1.2 && n <= 2.3));
    if (hCand !== undefined) {
      height = hCand < 3 ? Math.round(hCand * 100) : Math.round(hCand);
      remaining.splice(remaining.indexOf(hCand), 1);
    }
  }
  if (age === null) {
    const aCand = remaining.find((n) => Number.isInteger(n) && n >= 14 && n <= 95);
    if (aCand !== undefined) {
      age = aCand;
      remaining.splice(remaining.indexOf(aCand), 1);
    }
  }
  if (weight === null) {
    const wCand = remaining.find((n) => n >= 35 && n <= 250);
    if (wCand !== undefined) {
      weight = Math.round(wCand * 10) / 10;
    }
  }

  if (!age || age < 14 || age > 95) return null;
  if (!height || height < 120 || height > 230) return null;
  if (!weight || weight < 35 || weight > 250) return null;
  return { sex, age, height, weight };
}

async function saveOnboardingDraft(normPhone: string, draft: Record<string, unknown>, existingId?: number) {
  if (existingId) {
    await sbPatch(`michufit_whatsapp_links?id=eq.${existingId}`, {
      user_name: JSON.stringify(draft),
      status: "onboarding",
      updated_at: new Date().toISOString(),
    });
  } else {
    await sbInsert("michufit_whatsapp_links", {
      user_id: `onboard-${normPhone}`,
      user_name: JSON.stringify(draft),
      phone: normPhone,
      link_code: `ONB-${Date.now().toString(36).toUpperCase().slice(-5)}-${normPhone.slice(-4)}`,
      status: "onboarding",
      updated_at: new Date().toISOString(),
    });
  }
}

async function handleUnlinkedOnboarding(
  phone: string,
  textBody: string,
  interactiveId: string,
  waProfileName: string,
) {
  const normPhone = normalizePhone(phone);
  const cleanWaName = String(waProfileName || "").replace(/[^\p{L}\s]/gu, "").trim().split(/\s+/)[0] || "";

  // Buscar si ya tiene un alta en progreso
  const variants = phoneVariants(normPhone);
  const inList = variants.map((v) => encodeURIComponent(v)).join(",");
  const onbRows = await sbGet(
    `michufit_whatsapp_links?phone=in.(${inList})&status=eq.onboarding&order=updated_at.desc&limit=1`,
  );
  const onbRow = onbRows?.[0] || null;
  let draft: any = null;
  if (onbRow?.user_name) {
    try { draft = JSON.parse(String(onbRow.user_name)); } catch { draft = null; }
  }

  const lower = String(textBody || "").toLowerCase().trim();

  if (interactiveId === "link_help") {
    await replyButtons(
      phone,
      `🔗 *Cómo vincular tu cuenta existente de Michu Fit:*\n\n1️⃣ Entrá a *Michu Fit* (https://michu-fit.github.io/michufit/) o abrí la App en tu celu.\n2️⃣ Tocá el menú *☰* → *👤 Perfil / Cuenta*.\n3️⃣ Tocá *📲 Vincular mi WhatsApp* y enviame el mensaje con el código \`VINCULAR-XXXXXX\` que aparece prearmado.\n\nSi todavía no tenés cuenta, podés crearla acá en 30 segundos:`,
      [{ id: "onboard_start", title: "✨ Crear cuenta acá" }],
    );
    return;
  }

  if (draft && /^(cancelar|salir|reiniciar)$/.test(lower)) {
    if (onbRow?.id) {
      await sbPatch(`michufit_whatsapp_links?id=eq.${onbRow.id}`, { status: "cancelled", updated_at: new Date().toISOString() });
    }
    await replyButtons(
      phone,
      "🐱 ¡Sin problema! Cancelé el registro. Cuando quieras empezar de nuevo o vincular una cuenta, tocá una opción:",
      [
        { id: "onboard_start", title: "✨ Crear cuenta acá" },
        { id: "link_help", title: "🔗 Ya tengo cuenta" },
      ],
    );
    return;
  }

  // Iniciar alta express
  if (interactiveId === "onboard_start") {
    const newDraft = { step: "name", suggestedName: cleanWaName };
    await saveOnboardingDraft(normPhone, newDraft, onbRow?.id);
    if (cleanWaName.length >= 2) {
      await replyButtons(
        phone,
        `🐱 ¡Qué bueno sumarte a *Michu Fit*! Creamos tu cuenta en *30 segundos*.\n\n1️⃣ ¿Querés que te llame *${cleanWaName}*? _(Tocá el botón o escribime otro nombre)_`,
        [{ id: "onboard_name_ok", title: `✅ Sí, ${cleanWaName}`.slice(0, 20) }],
      );
    } else {
      await replyText(
        phone,
        `🐱 ¡Qué bueno sumarte a *Michu Fit*! Creamos tu cuenta en *30 segundos*.\n\n1️⃣ ¿Cómo te llamás?`,
      );
    }
    return;
  }

  // Si no hay alta en curso, mostrar bienvenida con 2 botones claros
  if (!draft || !draft.step) {
    await replyButtons(
      phone,
      `🐱 ¡Hola${cleanWaName ? `, *${cleanWaName}*` : ""}! Soy *Michu Fit*, tu asistente nutricional por WhatsApp.\n\nTodavía no tengo este número asociado a una cuenta. ¿Qué querés hacer?`,
      [
        { id: "onboard_start", title: "✨ Crear cuenta acá" },
        { id: "link_help", title: "🔗 Ya tengo cuenta" },
      ],
    );
    return;
  }

  // PASO 1: Nombre
  if (draft.step === "name") {
    const chosenName = interactiveId === "onboard_name_ok"
      ? (draft.suggestedName || cleanWaName || "Amigo")
      : String(textBody || "").trim().slice(0, 40);
    if (chosenName.length < 2) {
      await replyText(phone, "🐱 Decime tu nombre (al menos 2 letras) así te conozco.");
      return;
    }
    draft.name = chosenName;
    draft.step = "goal";
    await saveOnboardingDraft(normPhone, draft, onbRow?.id);
    await replyButtons(
      phone,
      `¡Un gusto, *${chosenName}*! 🎉\n\n2️⃣ ¿Cuál es tu objetivo principal hoy?`,
      [
        { id: "onboard_goal:recommended", title: "🔥 Bajar de peso" },
        { id: "onboard_goal:maintain", title: "⚖️ Mantenerme" },
        { id: "onboard_goal:surplus_lean", title: "💪 Ganar músculo" },
      ],
    );
    return;
  }

  // PASO 2: Objetivo
  if (draft.step === "goal") {
    let goalKey = "";
    if (interactiveId.startsWith("onboard_goal:")) {
      goalKey = interactiveId.slice("onboard_goal:".length);
    } else if (/bajar|adelgazar|grasa|definir|perder/.test(lower)) {
      goalKey = "recommended";
    } else if (/mantener|salud|sostener/.test(lower)) {
      goalKey = "maintain";
    } else if (/ganar|musculo|músculo|volumen|subir/.test(lower)) {
      goalKey = "surplus_lean";
    }
    if (!goalKey) {
      await replyButtons(
        phone,
        `Tocá una de las 3 opciones para seguir, *${draft.name}*:`,
        [
          { id: "onboard_goal:recommended", title: "🔥 Bajar de peso" },
          { id: "onboard_goal:maintain", title: "⚖️ Mantenerme" },
          { id: "onboard_goal:surplus_lean", title: "💪 Ganar músculo" },
        ],
      );
      return;
    }
    draft.deficitType = goalKey;
    draft.step = "stats";
    await saveOnboardingDraft(normPhone, draft, onbRow?.id);
    await replyText(
      phone,
      `3️⃣ ¡Anotado! Para calcular tus calorías y proteína exactas, pasame en *un solo mensaje*:\n*Sexo (Hombre o Mujer), edad, altura y peso*\n\n_Ejemplo: Hombre, 35 años, 175 cm, 82,5 kg_\n_(o: Mujer, 29, 165, 62)_`,
    );
    return;
  }

  // PASO 3: Datos básicos (sexo, edad, altura, peso)
  if (draft.step === "stats") {
    const parsedStats = parseBasicStatsFromText(textBody);
    if (!parsedStats) {
      await replyText(
        phone,
        `🐱 Me faltó algún dato para calcular tu meta. Escribilo en una línea con los 4 datos:\n*Sexo, edad, altura y peso*\n\n_Ej: Hombre, 35 años, 175 cm, 82 kg_`,
      );
      return;
    }
    draft.sex = parsedStats.sex;
    draft.age = parsedStats.age;
    draft.height = parsedStats.height;
    draft.weight = parsedStats.weight;
    draft.step = "email";
    await saveOnboardingDraft(normPhone, draft, onbRow?.id);
    await replyText(
      phone,
      `✅ ¡Perfecto! (${parsedStats.sex === "female" ? "Mujer" : "Hombre"}, ${parsedStats.age} años, ${parsedStats.height} cm, ${parsedStats.weight} kg)\n\n4️⃣ *Último paso:* pasame tu *email* para crear tu cuenta y que también puedas entrar a la App y Web de Michu Fit.\n_(Si es Gmail, después entrás con 1 clic en *Continuar con Google*)_.`,
    );
    return;
  }

  // PASO 4: Email -> Crear cuenta real en michufit_users y vincular
  if (draft.step === "email") {
    const emailMatch = String(textBody || "").trim().match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
    if (!emailMatch) {
      await replyText(phone, "🐱 Ese correo no parece válido. Escribime solo tu email (ej: _tu.nombre@gmail.com_).");
      return;
    }
    const email = emailMatch[0].toLowerCase().trim();
    const existingUsers = await sbGet(`michufit_users?email=ilike.${encodeURIComponent(email)}&select=id,name,email&limit=1`);
    if (existingUsers && existingUsers.length > 0) {
      await replyButtons(
        phone,
        `⚠️ El correo *${email}* ya tiene una cuenta en *Michu Fit*.\n\nPor seguridad no la vinculo automáticamente desde acá: entrá a https://michu-fit.github.io/michufit/ → *☰ Perfil* → *📲 Vincular mi WhatsApp* para asociarla en 1 toque, o escribime otro correo si querés crear una cuenta nueva.`,
        [{ id: "link_help", title: "🔗 Cómo vincular" }],
      );
      return;
    }

    const { dateKey } = getArgentinaNow();
    const nowIso = new Date().toISOString();
    const wVal = Number(draft.weight) || 75;
    const goalW = draft.deficitType === "recommended"
      ? Math.max(48, Math.round((wVal - 6) * 10) / 10)
      : (draft.deficitType === "surplus_lean" ? Math.round((wVal + 4) * 10) / 10 : wVal);
    const waterGoal = Math.max(8, Math.min(14, Math.round((wVal * 35) / 250)));
    const tempPwd = `Michu${Math.floor(1000 + Math.random() * 9000)}`;
    const pwdHash = await hashAppPassword(tempPwd);
    const newId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const cleanName = String(draft.name || "Usuario").trim();

    const trackerData = {
      profile: {
        name: cleanName,
        sex: draft.sex === "female" ? "female" : "male",
        age: Number(draft.age) || 30,
        weight: wVal,
        startWeight: wVal,
        goalWeight: goalW,
        height: Number(draft.height) || 170,
        activity: 1.375,
        metabolicMode: "standard",
        deficitType: draft.deficitType || "recommended",
        customDeficit: 500,
        macroPreset: "high_protein",
        dietType: "high_protein",
        waterGoal,
        waterHabit: "yes",
        moodMode: "tender",
        talkStyle: "direct",
        MascotName: "Michu",
        eatingWindowStart: "10:00",
        eatingWindowEnd: "20:00",
        mealsPerDay: 3,
        healthConditions: [],
        allergies: [],
        extraGoals: [],
        weeklyRateKg: 0.5,
      },
      customFoods: [],
      days: {},
      weightLog: [{ date: dateKey, weight: wVal, note: "Registro inicial WhatsApp" }],
      measurementsLog: [],
      fasting: { targetHours: 14, activeStart: null, history: [] },
    };

    const newUserDoc = {
      id: newId,
      username: email,
      email,
      name: cleanName,
      passwordHash: pwdHash,
      role: "patient",
      status: "approved",
      emailVerified: true,
      source: "whatsapp_signup",
      createdAt: dateKey,
      trackerData,
    };

    const createdOk = await sbUpsert("michufit_users", {
      id: newId,
      username: email,
      email,
      name: cleanName,
      role: "patient",
      status: "approved",
      user_doc: newUserDoc,
      updated_at: nowIso,
    });

    if (!createdOk) {
      await replyText(phone, "🐱 Uy, tuve un problema momentáneo al crear tu cuenta. Volvé a enviarme tu email en unos segundos.");
      return;
    }

    const linkPayload = {
      user_id: newId,
      user_name: cleanName,
      phone: normPhone,
      link_code: `WSP-${Date.now().toString(36).toUpperCase().slice(-6)}`,
      status: "linked",
      linked_at: nowIso,
      updated_at: nowIso,
    };
    if (onbRow?.id) {
      await sbPatch(`michufit_whatsapp_links?id=eq.${onbRow.id}`, linkPayload);
    } else {
      await sbInsert("michufit_whatsapp_links", linkPayload);
    }

    const st = computeDayStats(trackerData, dateKey);
    const isGmail = email.endsWith("@gmail.com");
    const loginLine = isGmail
      ? `🌐 Entrá también a la App/Web en https://michu-fit.github.io/michufit/ tocando *Continuar con Google* (o con tu email y clave temporal \`${tempPwd}\`).`
      : `🌐 Entrá también a la App/Web en https://michu-fit.github.io/michufit/ con tu email *${email}* y clave temporal \`${tempPwd}\` _(podés cambiarla en Perfil)_.`;

    await replyButtons(
      phone,
      `🎉 ¡Bienvenido/a a *Michu Fit*, *${cleanName}*! Tu cuenta ya está activa y sincronizada.\n\n🎯 *Tu meta diaria:* *${st.targetKcal} kcal* • 🥩 *${st.targetProt}g proteína* • 💧 *${waterGoal} vasos de agua*\n\n${loginLine}\n\nYa podés contarme qué comiste (texto, foto o audio), mandar una etiqueta o pedirme una receta adaptada 🐱✨.`,
      [
        { id: "day_summary", title: "📊 Ver mi día" },
        { id: "recipe_prompt_help", title: "👨‍🍳 Pedir receta" },
        { id: "help_how", title: "💡 Cómo usar" },
      ],
      newId,
      cleanName,
    );
  }
}

// ---------------- Flujo de Acciones Interactivas (Botones y Listas) ----------------
async function handleInteractiveAction(phone: string, user: any, actionId: string) {
  const { dateKey } = getArgentinaNow();
  const doc = user.user_doc || {};
  const td = doc.trackerData || (doc.trackerData = { days: {}, profile: {}, weightLog: [] });

  if (actionId === "day_summary") {
    const st = computeDayStats(td, dateKey);
    const remLine = st.remKcal >= 0
      ? `✅ Te quedan *${st.remKcal} kcal* y *${st.remProt}g P* hoy.`
      : `⚠️ Te pasaste por *${Math.abs(st.remKcal)} kcal* hoy.`;
    await replyButtons(
      phone,
      `📊 *Resumen de hoy (${dateKey})*\n\n🔥 Consumido: *${st.kcal} / ${st.targetKcal} kcal*\n🥩 Proteína: *${st.prot}g* (meta ${st.targetProt}g)\n🌾 Carbos: *${st.carb}g* • 🥑 Grasas: *${st.fat}g*\n👟 Ejercicio: *-${st.exKcal} kcal*\n💧 Agua: *${st.water} / ${st.waterGoal} vasos*\n\n${remLine}`,
      [
        { id: "water_plus_1", title: "💧 +1 Agua" },
        { id: "undo_last", title: "🗑️ Borrar última" },
        { id: "open_menu", title: "⚙️ Opciones" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "water_plus_1") {
    const day = ensureTodayRecord(td, dateKey);
    day.water = (Number(day.water) || 0) + 1;
    await saveUserDoc(user.id, doc);
    const goal = Number(td.profile?.waterGoal) || 8;
    await replyButtons(
      phone,
      `💧 ¡Sumado 1 vaso de agua! Vas *${day.water} / ${goal} vasos* (${(day.water * 0.25).toFixed(2)} L) hoy.`,
      [
        { id: "water_plus_1", title: "💧 +1 Vaso más" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "open_menu") {
    const { hour } = getArgentinaNow();
    const sal = greetingByHour(hour);
    await replyList(
      phone,
      `${sal}, *${user.name}*! 🐱✨ Qué bueno verte por acá.\n\nPodés contarme directo qué comiste (por texto, foto o audio) y te lo anoto al toque, o elegir una opción abajo:`,
      "⚙️ Ver opciones",
      "Acciones rápidas",
      [
        { id: "day_summary", title: "📊 Ver resumen de hoy", description: "Calorías, proteína, macros y agua" },
        { id: "food_consult_help", title: "🚦 Consultar alimento", description: "Preguntá si podés comer algo según tu salud" },
        { id: "recipe_prompt_help", title: "👨‍🍳 Receta adaptada", description: "Pedime cualquier plato en tu rango" },
        { id: "list_custom_foods", title: "⭐ Mis alimentos guardados", description: "Ver o sumar tus etiquetas frecuentes" },
        { id: "water_plus_1", title: "💧 Sumar 1 vaso de agua", description: "+250 ml a tu hidratación diaria" },
        { id: "undo_last", title: "🗑️ Deshacer última comida", description: "Elimina el último registro de hoy" },
        { id: "help_how", title: "💡 Cómo registrar", description: "Texto, foto, etiquetas, recetas o audio" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "food_consult_help") {
    const conds = Array.isArray(td.profile?.healthConditions) ? td.profile.healthConditions : [];
    const condTxt = conds.length
      ? `Tengo en cuenta tus cuidados: *${conds.map((c: string) => HEALTH_CONDITION_LABELS[c] || c).join(", ")}*.`
      : `Podés configurar tus condiciones de salud (ej: *Triglicéridos altos*) desde *Perfil* en la App.`;
    await replyText(
      phone,
      `🚦 *Semáforo de Alimentos de Michu*\n\nPreguntame por *texto, audio o foto de un envase* cualquier alimento y te digo al toque si es:\n🟢 *SÍ, RECOMENDADO*\n🟡 *CON MODERACIÓN* (cuánto y cómo combinarlo)\n🔴 *MEJOR EVITAR* (+ reemplazos ricos)\n\n${condTxt}\n\n*Ejemplos:*\n• _"¿Puedo comer banana?"_\n• _"¿La polenta me sube los triglicéridos?"_\n• 📸 Mandá foto de unas galletitas en el súper y preguntame _"¿esto lo puedo llevar?"_`,
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "log_pending_consult") {
    const fc = td.pendingFoodConsult;
    const est = fc?.estimatedMeal;
    if (!fc || !est || (!est.name && !fc.foodName)) {
      await replyText(phone, "🐱 Ya no tenía esa consulta pendiente. Decime qué comiste y te lo anoto al toque.", user.id, user.name);
      return;
    }
    const { timeStr, hour } = getArgentinaNow();
    const slot = defaultMealSlotByHour(hour);
    const day = ensureTodayRecord(td, dateKey);
    const mealId = `m-${Date.now()}-wsp`;
    const newMeal = {
      id: mealId,
      name: String(est.name || fc.foodName).slice(0, 140),
      kcal: Math.max(0, Math.round(Number(est.kcal) || 120)),
      p: Math.max(0, Math.round((Number(est.p) || 0) * 10) / 10),
      c: Math.max(0, Math.round((Number(est.c) || 0) * 10) / 10),
      f: Math.max(0, Math.round((Number(est.f) || 0) * 10) / 10),
      emoji: String(est.emoji || "🍽️").slice(0, 4),
      mealType: slot,
      time: timeStr,
      updatedAt: Date.now(),
    };
    day.meals.push(newMeal);
    await saveUserDoc(user.id, doc);
    const st = computeDayStats(td, dateKey);
    await replyButtons(
      phone,
      `🐱 ¡Anotado en *${SLOT_LABELS[slot]}*, ${user.name}!\n${newMeal.emoji} *${newMeal.name}*\n🔥 *${newMeal.kcal} kcal* (${newMeal.p}g P • ${newMeal.c}g C • ${newMeal.f}g G)\n\nTe quedan *${st.remKcal} kcal* hoy.`,
      [
        { id: `undo:${dateKey}:${mealId}`, title: "🗑️ Deshacer" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "consult_more_alts") {
    const fc = td.pendingFoodConsult;
    if (!fc?.foodName) {
      await replyText(phone, "🐱 Preguntame por cualquier alimento (ej: _\"¿Puedo comer galletitas de agua?\"_) y te paso las mejores alternativas.", user.id, user.name);
      return;
    }
    const { hour } = getArgentinaNow();
    const defaultSlot = defaultMealSlotByHour(hour);
    const statsBefore = computeDayStats(td, dateKey);
    const parsedAlts = await parseUserMessageWithGemini(
      `El usuario consultó recién por "${fc.foodName}" y pidió MÁS ALTERNATIVAS saludables (🟢) fáciles de conseguir en Argentina que cuiden sus condiciones de salud. Respondé con intent="chat" dando 4 opciones prácticas con breve explicación en "reply" y un resumen hablado cálido en "spokenSummary".`,
      null,
      statsBefore,
      user.name || "Campeón",
      "",
      defaultSlot,
      String(td.profile?.moodMode || "tender"),
      "",
    );
    const txt = parsedAlts?.reply || `🟢 Buenas alternativas a *${fc.foodName}*: elegí opciones ricas en fibra natural, proteínas magras o grasas saludables (pescado, avena, legumbres, frutas enteras o frutos secos sin sal).`;
    await replyText(phone, `🔄 *Más alternativas a ${fc.foodName}:*\n\n${txt}`, user.id, user.name);
    if (shouldSendVoiceReply(td.profile, "text")) {
      await replyAudioFromText(phone, parsedAlts?.spokenSummary || txt, user.id, user.name);
    }
    return;
  }

  if (actionId === "recipe_prompt_help") {
    const st = computeDayStats(td, dateKey);
    const sr = st.slotRanges;
    await replyText(
      phone,
      `👨‍🍳 *¡Pedime la receta que tengas ganas de comer!*\n\nLa adapto a tus calorías habituales (Almuerzo ~${sr.lunch.min}–${sr.lunch.max} kcal • Cena ~${sr.dinner.min}–${sr.dinner.max} kcal), tu proteína y tus cuidados nutricionales.\n\n*Ejemplos:*\n• _"Receta de ñoquis con estofado de carne"_\n• _"Pasame una cena rica con pollo y zapallito"_\n• _"Receta fit de pizza para 2 personas"_\n\nDespués podés anotarla en tu Diario o pedir una versión más liviana con 1 toque ✨.`,
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "log_pending_recipe") {
    const rec = td.pendingRecipe;
    if (!rec || !rec.title) {
      await replyText(phone, "🐱 Ya no tenía esa receta pendiente. Pedime una nueva cuando quieras y te la armo al toque.", user.id, user.name);
      return;
    }
    const { timeStr, hour } = getArgentinaNow();
    const slot = ["breakfast", "lunch", "snack", "dinner", "extra"].includes(rec.mealType)
      ? rec.mealType
      : defaultMealSlotByHour(hour);
    const day = ensureTodayRecord(td, dateKey);
    const mealId = `m-${Date.now()}-wsp`;
    const newMeal = {
      id: mealId,
      name: String(rec.title).slice(0, 140),
      kcal: Math.max(0, Math.round(Number(rec.kcal) || 0)),
      p: Math.max(0, Math.round((Number(rec.p) || 0) * 10) / 10),
      c: Math.max(0, Math.round((Number(rec.c) || 0) * 10) / 10),
      f: Math.max(0, Math.round((Number(rec.f) || 0) * 10) / 10),
      emoji: String(rec.emoji || "👨‍🍳").slice(0, 4),
      mealType: slot,
      time: timeStr,
      updatedAt: Date.now(),
      ...(rec.micros ? { micros: normalizeMicros(rec.micros) } : {}),
    };
    day.meals.push(newMeal);
    await saveUserDoc(user.id, doc);
    const st = computeDayStats(td, dateKey);
    const remTxt = st.remKcal >= 0
      ? `Te quedan *${st.remKcal} kcal* y *${st.remProt}g P* hoy.`
      : `Te pasaste *${Math.abs(st.remKcal)} kcal* hoy.`;
    await replyButtons(
      phone,
      `👨‍🍳 ¡Receta anotada en *${SLOT_LABELS[slot]}*, ${user.name}!\n${newMeal.emoji} *${newMeal.name}*\n🔥 *${newMeal.kcal} kcal* (${newMeal.p}g P • ${newMeal.c}g C • ${newMeal.f}g G)\n\n${remTxt}`,
      [
        { id: `undo:${dateKey}:${mealId}`, title: "🗑️ Deshacer" },
        { id: `move_menu:${dateKey}:${mealId}`, title: "🕒 Cambiar momento" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "save_pending_recipe") {
    const rec = td.pendingRecipe;
    if (!rec || !rec.title) {
      await replyText(phone, "🐱 Ya no tenía esa receta pendiente. Pedime una nueva y la guardamos en tus frecuentes.", user.id, user.name);
      return;
    }
    const { customItem } = await upsertCustomAndGlobalFood(user, doc, td, {
      name: rec.title,
      brand: "",
      servingLabel: "1 porción receta",
      unitG: 350,
      unitCount: 1,
      kcal: rec.kcal,
      p: rec.p,
      c: rec.c,
      f: rec.f,
      emoji: rec.emoji || "👨‍🍳",
      micros: rec.micros,
      isCommercialBrand: false, // Receta casera -> solo frecuentes personales del usuario
    });
    await replyButtons(
      phone,
      `💾 ¡Receta guardada en tus *frecuentes personales* y en la App!\n${customItem.emoji} *${customItem.name}*\n🔥 *${customItem.kcal} kcal* (${customItem.p}g P • ${customItem.c}g C • ${customItem.f}g G)\n\nLa próxima vez solo decime su nombre y te la anoto exacta ✨.`,
      [
        { id: `add_custom:${customItem.id}`, title: "➕ Anotar hoy" },
        { id: "list_custom_foods", title: "⭐ Mis alimentos" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "lighter_recipe") {
    const prev = td.pendingRecipe;
    if (!prev || !prev.title) {
      await replyText(phone, "🐱 Contame qué receta querés adaptar (ej: _\"Ñoquis con estofado de carne\"_) y te armo una versión bien liviana.", user.id, user.name);
      return;
    }
    const { hour } = getArgentinaNow();
    const defaultSlot = prev.mealType || defaultMealSlotByHour(hour);
    const statsBefore = computeDayStats(td, dateKey);
    const targetLighterKcal = Math.max(260, Math.round((Number(prev.kcal) || 550) - 150));
    const promptReq = `Quiero una versión MÁS LIVIANA de la receta "${prev.title}" (antes tenía ${prev.kcal} kcal). Recalculala para que quede cerca de ${targetLighterKcal} kcal por porción manteniendo alta proteína y mucho sabor. Respondé con intent="suggest_recipe".`;
    const parsedLight = await parseUserMessageWithGemini(
      promptReq,
      null,
      statsBefore,
      user.name || "Campeón",
      "",
      defaultSlot,
      String(td.profile?.moodMode || "tender"),
      "",
    );
    if (!parsedLight || !parsedLight.recipe?.title) {
      await replyText(phone, "🐱 Se me cortó justo al recalcular la versión liviana. Tocá de nuevo *🔄 Más liviana* o escribime qué ajuste preferís.", user.id, user.name);
      return;
    }
    const rec = parsedLight.recipe;
    const savedPending = {
      title: String(rec.title).slice(0, 120),
      emoji: String(rec.emoji || "👨‍🍳").slice(0, 4),
      mealType: ["breakfast", "lunch", "snack", "dinner", "extra"].includes(rec.mealType) ? rec.mealType : defaultSlot,
      servings: Math.max(1, Math.round(Number(rec.servings) || 1)),
      kcal: Math.max(0, Math.round(Number(rec.kcal) || 0)),
      p: Math.max(0, Math.round((Number(rec.p) || 0) * 10) / 10),
      c: Math.max(0, Math.round((Number(rec.c) || 0) * 10) / 10),
      f: Math.max(0, Math.round((Number(rec.f) || 0) * 10) / 10),
      micros: normalizeMicros(rec.micros),
      ingredients: Array.isArray(rec.ingredients) ? rec.ingredients.slice(0, 7) : [],
      steps: Array.isArray(rec.steps) ? rec.steps.slice(0, 4) : [],
      fitReason: String(rec.fitReason || "").slice(0, 120),
      tip: String(rec.tip || "").slice(0, 110),
      createdAt: Date.now(),
    };
    td.pendingRecipe = savedPending;
    await saveUserDoc(user.id, doc);
    await replyButtons(
      phone,
      formatRecipeCard(savedPending),
      [
        { id: "log_pending_recipe", title: "🍽️ Anotar receta" },
        { id: "lighter_recipe", title: "🔄 Más liviana" },
        { id: "save_pending_recipe", title: "💾 Guardar receta" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "help_how") {
    await replyText(
      phone,
      `🐱 *Formas rápidas de usar Michu por WhatsApp:*\n\n• 🍽️ *Texto:* "200g pollo con ensalada y 1 huevo"\n• 📸 *Foto de plato:* sacale foto a tu comida y te calculo todo\n• 🏷️ *Etiqueta / frecuente:* mandame foto de la tabla nutricional (ej: _"Guardá esto como Tostadas Riera"_) y después con nombrarlo uso tus valores exactos\n• 👨‍🍳 *Receta adaptada:* pedime cualquier plato (ej: _"Receta de ñoquis con estofado"_) y la ajusto a tu rango de almuerzo/cena\n• 🎙️ *Audio:* nota de voz contando qué comiste\n• 💧 *Agua:* "2 vasos de agua" • ⚖️ *Peso:* "peso 85.4" • ⭐ _"mis alimentos"_`,
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "list_custom_foods") {
    const list = Array.isArray(td.customFoods) ? td.customFoods.filter((f: any) => f && f.name) : [];
    if (!list.length) {
      await replyText(
        phone,
        `⭐ Todavía no guardaste alimentos frecuentes.\n\n📸 Mandame una *foto de cualquier tabla nutricional* (con el nombre del producto, ej: _"Tostadas Riera"_) y la memorizo para vos y para el catálogo de marcas argentinas.`,
        user.id,
        user.name,
      );
      return;
    }
    await replyList(
      phone,
      `⭐ *Tus alimentos frecuentes (${list.length}):*\nTocá cualquiera para sumar *1 porción* hoy, o simplemente nombralo cuando me cuentes qué comiste (ej: _"3 tostadas Riera"_).`,
      "⭐ Elegir alimento",
      "Alimentos guardados",
      list.slice(0, 10).map((f: any) => ({
        id: `add_custom:${f.id}`,
        title: `${f.emoji || "📦"} ${String(f.name || "Alimento")}`.slice(0, 24),
        description: `${Math.round(Number(f.kcal) || 0)} kcal • ${Number(f.p) || 0}g P • ${Number(f.c) || 0}g C • ${Number(f.f) || 0}g G`,
      })),
      user.id,
      user.name,
    );
    return;
  }

  if (actionId.startsWith("add_custom:")) {
    const custId = actionId.slice("add_custom:".length);
    const list = Array.isArray(td.customFoods) ? td.customFoods : [];
    const found = list.find((f: any) => f && f.id === custId);
    if (!found) {
      await replyText(phone, "🐱 No encontré ese alimento guardado en tus frecuentes.", user.id, user.name);
      return;
    }
    const { timeStr, hour } = getArgentinaNow();
    const slot = defaultMealSlotByHour(hour);
    const day = ensureTodayRecord(td, dateKey);
    const mealId = `m-${Date.now()}-wsp`;
    const newMeal = {
      id: mealId,
      name: String(found.name || "Alimento guardado").slice(0, 140),
      kcal: Math.max(0, Math.round(Number(found.kcal) || 0)),
      p: Math.max(0, Math.round((Number(found.p) || 0) * 10) / 10),
      c: Math.max(0, Math.round((Number(found.c) || 0) * 10) / 10),
      f: Math.max(0, Math.round((Number(found.f) || 0) * 10) / 10),
      emoji: String(found.emoji || "📦").slice(0, 4),
      mealType: slot,
      time: timeStr,
      updatedAt: Date.now(),
      ...(found.micros ? { micros: normalizeMicros(found.micros) } : {}),
    };
    day.meals.push(newMeal);
    await saveUserDoc(user.id, doc);
    const st = computeDayStats(td, dateKey);
    const remTxt = st.remKcal >= 0
      ? `Te quedan *${st.remKcal} kcal* y *${st.remProt}g P* hoy.`
      : `Te pasaste *${Math.abs(st.remKcal)} kcal* hoy.`;
    await replyButtons(
      phone,
      `📌 ¡Sumado desde tus frecuentes en *${SLOT_LABELS[slot]}*!\n${newMeal.emoji} *${newMeal.name}*\n🔥 *${newMeal.kcal} kcal* (${newMeal.p}g P • ${newMeal.c}g C • ${newMeal.f}g G)\n\n${remTxt}`,
      [
        { id: `undo:${dateKey}:${mealId}`, title: "🗑️ Deshacer" },
        { id: `move_menu:${dateKey}:${mealId}`, title: "🕒 Cambiar momento" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId.startsWith("del_custom:")) {
    const custId = actionId.slice("del_custom:".length);
    const list = Array.isArray(td.customFoods) ? td.customFoods : [];
    const idx = list.findIndex((f: any) => f && f.id === custId);
    if (idx < 0) {
      await replyText(phone, "🐱 Ese alimento ya no estaba en tus frecuentes.", user.id, user.name);
      return;
    }
    const removed = list.splice(idx, 1)[0];
    await saveUserDoc(user.id, doc);
    await replyButtons(
      phone,
      `🗑️ Quité *${removed?.name || "el alimento"}* de tus frecuentes personales.`,
      [
        { id: "list_custom_foods", title: "⭐ Mis alimentos" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "save_pending_custom") {
    const pend = td.pendingCustomFood;
    if (!pend || !pend.name) {
      await replyText(phone, "🐱 Ya no tenía esa etiqueta pendiente. Mandame la foto de nuevo si querés guardarla.", user.id, user.name);
      return;
    }
    const { customItem, savedToGlobal } = await upsertCustomAndGlobalFood(user, doc, td, pend);
    const globalNote = savedToGlobal ? "\n🇦🇷 También se sumó al *catálogo global de marcas argentinas*." : "";
    await replyButtons(
      phone,
      `💾 ¡Guardado en tus frecuentes y en la App!\n${customItem.emoji} *${customItem.name}*\n🔥 *${customItem.kcal} kcal* (${customItem.p}g P • ${customItem.c}g C • ${customItem.f}g G)${globalNote}\n\nLa próxima vez solo decime el nombre (ej: _"3 unidades de..."_) y uso estos valores exactos.`,
      [
        { id: `add_custom:${customItem.id}`, title: "➕ Sumar 1 porción" },
        { id: "list_custom_foods", title: "⭐ Mis alimentos" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId.startsWith("undo_ex:")) {
    const parts = actionId.split(":");
    const targetDate = parts[1] || dateKey;
    const targetExId = parts.slice(2).join(":");
    const day = ensureTodayRecord(td, targetDate);
    const idx = day.exercises.findIndex((e: any) => e && e.id === targetExId);
    if (idx < 0) {
      await replyText(phone, "🐱 Ese entrenamiento ya no estaba en tu Diario.", user.id, user.name);
      return;
    }
    const removed = day.exercises.splice(idx, 1)[0];
    day.exerciseKcal = day.exercises.reduce((acc: number, e: any) => acc + (Number(e.kcal) || 0), 0);
    td.deletedItemIds = Array.isArray(td.deletedItemIds) ? td.deletedItemIds : [];
    if (removed?.id && !td.deletedItemIds.includes(removed.id)) {
      td.deletedItemIds.push(removed.id);
      if (td.deletedItemIds.length > 400) td.deletedItemIds = td.deletedItemIds.slice(-400);
    }
    await saveUserDoc(user.id, doc);
    await replyButtons(
      phone,
      `🗑️ *Entrenamiento eliminado:* ${removed?.name || "Ejercicio"} (-${removed?.kcal || 0} kcal).`,
      [{ id: "day_summary", title: "📊 Ver mi día" }],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId === "undo_last" || actionId.startsWith("undo:")) {
    let targetDate = dateKey;
    let targetMealId = "";
    if (actionId.startsWith("undo:")) {
      const parts = actionId.split(":");
      targetDate = parts[1] || dateKey;
      targetMealId = parts.slice(2).join(":");
    }
    const day = ensureTodayRecord(td, targetDate);
    let idx = targetMealId ? day.meals.findIndex((m: any) => m.id === targetMealId) : day.meals.length - 1;
    if (idx < 0) {
      await replyText(phone, "🐱 Ese registro ya no estaba en tu Diario.", user.id, user.name);
      return;
    }
    const removed = day.meals.splice(idx, 1)[0];
    td.deletedItemIds = Array.isArray(td.deletedItemIds) ? td.deletedItemIds : [];
    if (removed?.id && !td.deletedItemIds.includes(removed.id)) {
      td.deletedItemIds.push(removed.id);
      if (td.deletedItemIds.length > 400) td.deletedItemIds = td.deletedItemIds.slice(-400);
    }
    await saveUserDoc(user.id, doc);
    const st = computeDayStats(td, targetDate);
    await replyButtons(
      phone,
      `🗑️ *Eliminado:* ${removed?.name || "Registro"} (-${removed?.kcal || 0} kcal).\nAhora llevás *${st.kcal} kcal* hoy (te quedan *${st.remKcal} kcal*).`,
      [{ id: "day_summary", title: "📊 Ver mi día" }],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId.startsWith("move_menu:")) {
    const parts = actionId.split(":");
    const dKey = parts[1] || dateKey;
    const mealId = parts.slice(2).join(":");
    await replyList(
      phone,
      "🕒 ¿A qué comida del día querés mover ese registro?",
      "Elegir momento",
      "Momento del día",
      [
        { id: `set_slot:${dKey}:${mealId}:breakfast`, title: "🌅 Desayuno" },
        { id: `set_slot:${dKey}:${mealId}:lunch`, title: "☀️ Almuerzo" },
        { id: `set_slot:${dKey}:${mealId}:snack`, title: "🍎 Merienda" },
        { id: `set_slot:${dKey}:${mealId}:dinner`, title: "🌙 Cena" },
        { id: `set_slot:${dKey}:${mealId}:extra`, title: "🍿 Snacks / Picoteo" },
      ],
      user.id,
      user.name,
    );
    return;
  }

  if (actionId.startsWith("set_slot:")) {
    const parts = actionId.split(":");
    const dKey = parts[1] || dateKey;
    const newSlot = parts[parts.length - 1];
    const mealId = parts.slice(2, -1).join(":");
    const day = ensureTodayRecord(td, dKey);
    const meal = day.meals.find((m: any) => m.id === mealId);
    if (!meal) {
      await replyText(phone, "🐱 No encontré ese plato (quizás ya lo borraste).", user.id, user.name);
      return;
    }
    meal.mealType = newSlot;
    meal.updatedAt = Date.now();
    await saveUserDoc(user.id, doc);
    await replyButtons(
      phone,
      `✅ Moví *${meal.name}* a *${SLOT_LABELS[newSlot] || newSlot}*.`,
      [
        { id: `undo:${dKey}:${mealId}`, title: "🗑️ Deshacer" },
        { id: "day_summary", title: "📊 Mi día" },
      ],
      user.id,
      user.name,
    );
  }
}

async function verifyMetaWebhookSignature(rawBody: string, sigHeader: string | null): Promise<boolean> {
  if (!META_APP_SECRET) return true; // Activación automática en cuanto se cargue META_APP_SECRET en Secrets
  if (!sigHeader || !sigHeader.startsWith("sha256=")) return false;
  const providedHex = sigHeader.slice(7).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(META_APP_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
    const expectedHex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    // Comparación en tiempo constante
    let diff = 0;
    for (let i = 0; i < 64; i++) {
      diff |= providedHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    return diff === 0;
  } catch {
    return false;
  }
}

// ---------------- Handler Principal HTTP ----------------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  // 1) Verificación inicial de Webhook por Meta (GET)
  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token === WA_VERIFY_TOKEN && challenge) {
      return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    return new Response("Michu Fit WhatsApp Webhook activo", { status: 200 });
  }

  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }

  let rawBody = "";
  let body: any = {};
  try {
    rawBody = await req.text();
    const sigOk = await verifyMetaWebhookSignature(rawBody, req.headers.get("x-hub-signature-256"));
    if (!sigOk) {
      console.warn("Blocked spoofed WhatsApp POST: invalid X-Hub-Signature-256");
      return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
    }
    body = JSON.parse(rawBody);
  } catch {
    return new Response("Bad JSON", { status: 400, headers: CORS_HEADERS });
  }

  // 2) Eventos entrantes de Meta WhatsApp Cloud API
  try {
    const entry = body?.entry?.[0];
    const change = entry?.changes?.[0]?.value;
    const msg = change?.messages?.[0];
    if (!msg) {
      // Puede ser un status update (delivered/read) -> responder 200 rápido
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
    }

    const from = normalizePhone(msg.from || "");
    const waMsgId = String(msg.id || "");
    const msgType = String(msg.type || "text");
    const textBody = msgType === "text"
      ? String(msg.text?.body || "").trim()
      : (msgType === "image" ? String(msg.image?.caption || "").trim() : "");
    const interactiveId = msgType === "interactive"
      ? String(msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || "")
      : "";
    const interactiveTitle = msgType === "interactive"
      ? String(msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || "")
      : "";

    // Evitar reprocesar reintentos duplicados de Meta
    if (waMsgId) {
      const dup = await sbGet(`michufit_whatsapp_messages?wa_message_id=eq.${encodeURIComponent(waMsgId)}&select=id&limit=1`);
      if (dup && dup.length > 0) {
        return new Response(JSON.stringify({ ok: true, duplicate: true }), { status: 200, headers: CORS_HEADERS });
      }
    }

    // Buscar usuario vinculado
    const user = await findLinkedUser(from);
    await logMessage(
      from,
      "in",
      msgType,
      textBody || interactiveTitle || `[${msgType}]`,
      user?.id || null,
      user?.name || null,
      waMsgId,
      { interactiveId },
    );

    // ¿Intentando vincular cuenta?
    if (textBody && /^VINCULAR/i.test(textBody)) {
      await handleLinkAttempt(from, textBody);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }

    if (!user) {
      const waProfileName = String(change?.contacts?.[0]?.profile?.name || "").trim();
      await handleUnlinkedOnboarding(from, textBody, interactiveId, waProfileName);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }

    // Acciones de botones / listas interactivas
    if (interactiveId) {
      await handleInteractiveAction(from, user, interactiveId);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }

    // Comandos y saludos rápidos sin gastar IA ($0)
    const lower = textBody.toLowerCase().replace(/[¡!¿?.,]+/g, "").trim();
    if (/^(hola|holis|hey|hi|buenas|buen d[ií]a|buenos d[ií]as|buenas tardes|buenas noches|qu[eé] tal|como and[aá]s|todo bien|hola michu|menu|men[uú]|opciones|ayuda)$/.test(lower)) {
      await handleInteractiveAction(from, user, "open_menu");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(gracias|muchas gracias|mil gracias|genial|joya|perfecto|buen[ií]simo|b[aá]rbaro|dale|ok|okay|listo)$/.test(lower)) {
      await replyText(
        from,
        `¡De nada, *${user.name}*! 🐱💛 Cuando quieras me mandás tu próxima comida por texto, foto o audio y te la anoto al instante.`,
        user.id,
        user.name,
      );
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(deshacer|borrar|cancelar)$/.test(lower)) {
      await handleInteractiveAction(from, user, "undo_last");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(mi d[ií]a|resumen|cu[aá]nto me queda|calor[ií]as)$/.test(lower)) {
      await handleInteractiveAction(from, user, "day_summary");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(mis alimentos|frecuentes|alimentos guardados|etiquetas|mis etiquetas)$/.test(lower)) {
      await handleInteractiveAction(from, user, "list_custom_foods");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(activar audio|responder con audio|modo audio|audio si|audio sí|quiero audio|test audio|probar audio)$/.test(lower)) {
      const docV = user.user_doc || {};
      const tdV = docV.trackerData || (docV.trackerData = { days: {}, profile: {}, weightLog: [] });
      tdV.profile = tdV.profile || {};
      tdV.profile.whatsappVoiceMode = "always";
      await saveUserDoc(user.id, docV);
      const confirmTxt = `🔊 ¡Listo, *${user.name}*! Activé las *respuestas con audio* en WhatsApp. Probando nota de voz ahora mismo...`;
      await replyText(from, confirmTxt, user.id, user.name);
      const audioRes = await replyAudioFromText(
        from,
        `Hola ${user.name}, soy Michu. Ya quedaron activadas las respuestas por audio.`,
        user.id,
        user.name,
      );
      if (!audioRes.ok) {
        await replyText(from, `⚠️ Diagnóstico audio TTS: ${audioRes.error || "Error desconocido"}`, user.id, user.name);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }
    if (/^(desactivar audio|solo texto|sin audio|audio no|quitar audio)$/.test(lower)) {
      const docV = user.user_doc || {};
      const tdV = docV.trackerData || (docV.trackerData = { days: {}, profile: {}, weightLog: [] });
      tdV.profile = tdV.profile || {};
      tdV.profile.whatsappVoiceMode = "off";
      await saveUserDoc(user.id, docV);
      await replyText(from, `💬 ¡Perfecto, *${user.name}*! Volví al modo *solo texto*. Cuando quieras volver a escuchar mis respuestas escribime _"activar audio"_.`, user.id, user.name);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }

    // Descargar foto o audio si corresponde
    let media: { base64: string; mimeType: string } | null = null;
    if (msgType === "image" && msg.image?.id) {
      media = await downloadWhatsAppMediaBase64(msg.image.id);
    } else if (msgType === "audio" && msg.audio?.id) {
      media = await downloadWhatsAppMediaBase64(msg.audio.id);
    }

    const { dateKey, timeStr, hour } = getArgentinaNow();
    const defaultSlot = defaultMealSlotByHour(hour);
    const doc = user.user_doc || {};
    const td = doc.trackerData || (doc.trackerData = { days: {}, profile: {}, weightLog: [] });
    const statsBefore = computeDayStats(td, dateKey);
    const catalogHint = await buildFoodCatalogHint(td, textBody);
    const recentContext = await getRecentChatContext(from);
    const moodMode = String(td.profile?.moodMode || "tender");

    const parsed = await parseUserMessageWithGemini(
      textBody,
      media,
      statsBefore,
      user.name || "Campeón",
      catalogHint,
      defaultSlot,
      moodMode,
      recentContext,
    );
    if (!parsed) {
      await replyText(from, `🐱 Perdón, *${user.name}*, justo se me cortó un segundito. ¿Me lo repetís en una frase corta? (ej: *"200g pollo con arroz"*).`, user.id, user.name);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: CORS_HEADERS });
    }

    const wantsVoice = shouldSendVoiceReply(td.profile, msgType);

    if (parsed.intent === "food_consult" && parsed.foodConsult && (parsed.foodConsult.foodName || parsed.foodConsult.why)) {
      const fc = parsed.foodConsult;
      const savedConsult = {
        foodName: String(fc.foodName || textBody || "Alimento consultado").slice(0, 90),
        trafficLight: ["green", "yellow", "red"].includes(String(fc.trafficLight || "").toLowerCase())
          ? String(fc.trafficLight).toLowerCase()
          : "yellow",
        verdictLabel: String(fc.verdictLabel || "").slice(0, 32),
        directAnswer: String(fc.directAnswer || "").slice(0, 220),
        why: String(fc.why || "").slice(0, 420),
        howToEat: String(fc.howToEat || "").slice(0, 260),
        alternatives: Array.isArray(fc.alternatives) ? fc.alternatives.map((a: any) => String(a).slice(0, 90)).slice(0, 3) : [],
        spokenSummary: String(fc.spokenSummary || "").slice(0, 500),
        estimatedMeal: fc.estimatedMeal && fc.estimatedMeal.name ? fc.estimatedMeal : null,
        createdAt: Date.now(),
      };
      td.pendingFoodConsult = savedConsult;
      await saveUserDoc(user.id, doc);

      const cardText = formatFoodConsultCard(savedConsult, statsBefore.healthConditions);
      const consultBtns = [
        { id: "consult_more_alts", title: "🔄 Más alternativas" },
        ...(savedConsult.estimatedMeal ? [{ id: "log_pending_consult", title: "🍽️ Anotar que comí" }] : []),
        { id: "open_menu", title: "⚙️ Opciones" },
      ].slice(0, 3);

      await replyButtons(from, cardText, consultBtns, user.id, user.name);
      if (wantsVoice) {
        const speechScript = savedConsult.spokenSummary || `${savedConsult.foodName}: ${savedConsult.verdictLabel}. ${savedConsult.why} ${savedConsult.howToEat}`;
        await replyAudioFromText(from, speechScript, user.id, user.name);
      }
    } else if (parsed.intent === "save_custom_food" && (parsed.customFood?.name || parsed.meal?.name)) {
      const rawCustom = parsed.customFood?.name ? parsed.customFood : {
        name: parsed.meal?.name || textBody,
        kcal: parsed.meal?.kcal,
        p: parsed.meal?.p,
        c: parsed.meal?.c,
        f: parsed.meal?.f,
        emoji: parsed.meal?.emoji,
        micros: parsed.meal?.micros,
        isCommercialBrand: true,
      };
      const { customItem, savedToGlobal } = await upsertCustomAndGlobalFood(user, doc, td, rawCustom, textBody);
      const perUnitTxt = Number(customItem.unitCount) > 1
        ? `\n📏 Por unidad: *~${Math.round(customItem.kcal / customItem.unitCount)} kcal* (${Math.round((customItem.p / customItem.unitCount) * 10) / 10}g P)`
        : "";
      const mBits: string[] = [];
      if (customItem.micros) {
        if (customItem.micros.fiber > 0) mBits.push(`🌿 Fibra ${customItem.micros.fiber}g`);
        if (customItem.micros.sodium > 0) mBits.push(`🧂 Sodio ${customItem.micros.sodium}mg`);
        if (customItem.micros.sugar > 0) mBits.push(`🍬 Azúcar ${customItem.micros.sugar}g`);
      }
      const microLine = mBits.length ? `\n${mBits.join(" • ")}` : "";
      const globalLine = savedToGlobal
        ? `\n🇦🇷 También se sumó al *catálogo global de marcas argentinas* para la comunidad Michu Fit.`
        : "";
      await replyButtons(
        from,
        `🏷️ ¡Etiqueta guardada en tus frecuentes y en la App, *${user.name}*!\n${customItem.emoji} *${customItem.name}*\n🔥 *${customItem.kcal} kcal* (${customItem.p}g P • ${customItem.c}g C • ${customItem.f}g G)${perUnitTxt}${microLine}${globalLine}\n\nCuando lo comas, solo decime el nombre y cantidad y uso estos valores exactos ✨.`,
        [
          { id: `add_custom:${customItem.id}`, title: "➕ Sumar 1 porción" },
          { id: "list_custom_foods", title: "⭐ Mis alimentos" },
          { id: `del_custom:${customItem.id}`, title: "🗑️ Quitar" },
        ],
        user.id,
        user.name,
      );
    } else if (parsed.intent === "suggest_recipe" && parsed.recipe?.title) {
      const rec = parsed.recipe;
      const savedPending = {
        title: String(rec.title).slice(0, 120),
        emoji: String(rec.emoji || "👨‍🍳").slice(0, 4),
        mealType: ["breakfast", "lunch", "snack", "dinner", "extra"].includes(rec.mealType) ? rec.mealType : defaultSlot,
        servings: Math.max(1, Math.round(Number(rec.servings) || 1)),
        kcal: Math.max(0, Math.round(Number(rec.kcal) || 0)),
        p: Math.max(0, Math.round((Number(rec.p) || 0) * 10) / 10),
        c: Math.max(0, Math.round((Number(rec.c) || 0) * 10) / 10),
        f: Math.max(0, Math.round((Number(rec.f) || 0) * 10) / 10),
        micros: normalizeMicros(rec.micros),
        ingredients: Array.isArray(rec.ingredients) ? rec.ingredients.slice(0, 7) : [],
        steps: Array.isArray(rec.steps) ? rec.steps.slice(0, 4) : [],
        fitReason: String(rec.fitReason || "").slice(0, 120),
        tip: String(rec.tip || "").slice(0, 110),
        createdAt: Date.now(),
      };
      td.pendingRecipe = savedPending;
      await saveUserDoc(user.id, doc);
      await replyButtons(
        from,
        formatRecipeCard(savedPending),
        [
          { id: "log_pending_recipe", title: "🍽️ Anotar receta" },
          { id: "lighter_recipe", title: "🔄 Más liviana" },
          { id: "save_pending_recipe", title: "💾 Guardar receta" },
        ],
        user.id,
        user.name,
      );
    } else if (parsed.intent === "log_food" && parsed.meal && (Number(parsed.meal.kcal) > 0 || parsed.meal.name)) {
      const day = ensureTodayRecord(td, dateKey);
      const slot = ["breakfast", "lunch", "snack", "dinner", "extra"].includes(parsed.meal.mealType)
        ? parsed.meal.mealType
        : defaultSlot;
      const mealId = `m-${Date.now()}-wsp`;
      const normMealMicros = normalizeMicros(parsed.meal.micros);
      const newMeal = {
        id: mealId,
        name: String(parsed.meal.name || textBody || "Comida registrada").slice(0, 140),
        kcal: Math.max(0, Math.round(Number(parsed.meal.kcal) || 0)),
        p: Math.max(0, Math.round((Number(parsed.meal.p) || 0) * 10) / 10),
        c: Math.max(0, Math.round((Number(parsed.meal.c) || 0) * 10) / 10),
        f: Math.max(0, Math.round((Number(parsed.meal.f) || 0) * 10) / 10),
        emoji: String(parsed.meal.emoji || "🍽️").slice(0, 4),
        mealType: slot,
        time: timeStr,
        updatedAt: Date.now(),
        ...(normMealMicros ? { micros: normMealMicros } : {}),
      };
      day.meals.push(newMeal);

      // Si mandó foto de etiqueta mientras comía, ofrecer guardarla en 1 toque
      const hasCandidateLabel = Boolean(
        media &&
        parsed.customFood &&
        parsed.customFood.name &&
        Number(parsed.customFood.kcal) > 0,
      );
      if (hasCandidateLabel) {
        td.pendingCustomFood = parsed.customFood;
      }

      await saveUserDoc(user.id, doc);
      const st = computeDayStats(td, dateKey);
      const remTxt = st.remKcal >= 0
        ? `Te quedan *${st.remKcal} kcal* y *${st.remProt}g P* hoy.`
        : `Te pasaste *${Math.abs(st.remKcal)} kcal* hoy.`;
      const matchedLine = parsed.meal.matchedSavedFood
        ? `\n📌 _Usando tabla guardada: ${String(parsed.meal.matchedSavedFood).slice(0, 50)}_`
        : "";
      const healthTipLine = parsed.healthTip
        ? `\n🩺 _${String(parsed.healthTip).trim().slice(0, 140)}_`
        : "";
      const commentLine = parsed.comment ? `\n💬 _${String(parsed.comment).trim()}_` : "";

      const actionButtons = hasCandidateLabel
        ? [
          { id: "save_pending_custom", title: "💾 Guardar etiqueta" },
          { id: `undo:${dateKey}:${mealId}`, title: "🗑️ Deshacer" },
          { id: `move_menu:${dateKey}:${mealId}`, title: "🕒 Cambiar momento" },
        ]
        : [
          { id: `undo:${dateKey}:${mealId}`, title: "🗑️ Deshacer" },
          { id: `move_menu:${dateKey}:${mealId}`, title: "🕒 Cambiar momento" },
          { id: "day_summary", title: "📊 Mi día" },
        ];

      await replyButtons(
        from,
        `🐱 ¡Anotado en *${SLOT_LABELS[slot]}*, ${user.name}!\n${newMeal.emoji} *${newMeal.name}*\n🔥 *${newMeal.kcal} kcal* (${newMeal.p}g P • ${newMeal.c}g C • ${newMeal.f}g G)${matchedLine}${healthTipLine}${commentLine}\n\n${remTxt}`,
        actionButtons,
        user.id,
        user.name,
      );
      if (wantsVoice) {
        const mealSpeech = parsed.spokenSummary || `Anoté ${newMeal.name} en ${SLOT_LABELS[slot]}. ${parsed.healthTip || parsed.comment || ""}`;
        await replyAudioFromText(from, mealSpeech, user.id, user.name);
      }
    } else if (parsed.intent === "log_exercise" && parsed.exercise && (Number(parsed.exercise.minutes) > 0 || Number(parsed.exercise.kcal) > 0 || parsed.exercise.name)) {
      const day = ensureTodayRecord(td, dateKey);
      const mins = Math.max(5, Math.round(Number(parsed.exercise.minutes) || 30));
      const kcal = Number(parsed.exercise.kcal) > 0
        ? Math.round(Number(parsed.exercise.kcal))
        : Math.max(20, Math.round(5.0 * statsBefore.weightKg * (mins / 60)));
      const exId = `ex-${Date.now()}-wsp`;
      const newEx = {
        id: exId,
        name: String(parsed.exercise.name || "Entrenamiento").slice(0, 120),
        kcal,
        minutes: mins,
        emoji: String(parsed.exercise.emoji || "🏋️").slice(0, 4),
        time: timeStr,
        updatedAt: Date.now(),
      };
      day.exercises.push(newEx);
      day.exerciseKcal = day.exercises.reduce((acc: number, e: any) => acc + (Number(e.kcal) || 0), 0);
      await saveUserDoc(user.id, doc);
      const st = computeDayStats(td, dateKey);
      const commentLine = parsed.comment ? `\n💬 _${String(parsed.comment).trim()}_` : "";
      await replyButtons(
        from,
        `🐱 ¡Entrenamiento sumado, ${user.name}!\n${newEx.emoji} *${newEx.name}*\n⏱️ *${newEx.minutes} min* • 🔥 *-${newEx.kcal} kcal*${commentLine}\n\nTotal ejercicio hoy: *-${st.exKcal} kcal* • Te quedan *${st.remKcal} kcal* hoy.`,
        [
          { id: `undo_ex:${dateKey}:${exId}`, title: "🗑️ Deshacer" },
          { id: "day_summary", title: "📊 Mi día" },
        ],
        user.id,
        user.name,
      );
    } else if (parsed.intent === "log_water") {
      const addGlasses = Math.max(1, Math.min(12, Math.round(Number(parsed.waterGlasses) || 1)));
      const day = ensureTodayRecord(td, dateKey);
      day.water = (Number(day.water) || 0) + addGlasses;
      await saveUserDoc(user.id, doc);
      const goal = Number(td.profile?.waterGoal) || 8;
      await replyButtons(
        from,
        `💧 ¡Sumados *+${addGlasses} vaso${addGlasses > 1 ? "s" : ""}* de agua!\nTotal hoy: *${day.water} / ${goal} vasos* (${(day.water * 0.25).toFixed(2)} L).`,
        [
          { id: "water_plus_1", title: "💧 +1 Vaso más" },
          { id: "day_summary", title: "📊 Mi día" },
        ],
        user.id,
        user.name,
      );
    } else if (parsed.intent === "log_weight" && Number(parsed.weightKg) >= 30 && Number(parsed.weightKg) <= 250) {
      const wKg = Math.round(Number(parsed.weightKg) * 10) / 10;
      td.weightLog = Array.isArray(td.weightLog) ? td.weightLog : [];
      const exIdx = td.weightLog.findIndex((x: any) => x && x.date === dateKey);
      if (exIdx >= 0) td.weightLog[exIdx].weight = wKg;
      else td.weightLog.push({ date: dateKey, weight: wKg, note: "Vía WhatsApp" });
      td.profile = td.profile || {};
      td.profile.weight = wKg;
      await saveUserDoc(user.id, doc);
      await replyButtons(
        from,
        `⚖️ ¡Peso actualizado a *${wKg} kg* (${dateKey}) en tu curva de progreso de Michu Fit!`,
        [{ id: "day_summary", title: "📊 Ver mi día" }],
        user.id,
        user.name,
      );
    } else {
      const replyBody = parsed.reply || "🐱 Contame qué comiste o preguntame si podés comer algún alimento (por texto, foto o audio):";
      await replyButtons(
        from,
        replyBody,
        [
          { id: "food_consult_help", title: "🚦 Consultar comida" },
          { id: "day_summary", title: "📊 Mi día" },
          { id: "open_menu", title: "⚙️ Opciones" },
        ],
        user.id,
        user.name,
      );
      if (wantsVoice) {
        await replyAudioFromText(from, parsed.spokenSummary || replyBody, user.id, user.name);
      }
    }
  } catch (err) {
    console.error("Webhook processing error:", err);
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
});
