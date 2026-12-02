-- =====================================================================
-- Michu Fit — Esquema oficial para Bot de WhatsApp Cloud API
-- Ejecutar una sola vez en Supabase SQL Editor
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.michufit_whatsapp_links (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  user_id text NOT NULL,
  user_name text,
  phone text,
  link_code text UNIQUE,
  status text NOT NULL DEFAULT 'pending',
  linked_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mf_wsp_links_phone ON public.michufit_whatsapp_links (phone);
CREATE INDEX IF NOT EXISTS idx_mf_wsp_links_user ON public.michufit_whatsapp_links (user_id);
CREATE INDEX IF NOT EXISTS idx_mf_wsp_links_code ON public.michufit_whatsapp_links (link_code);

CREATE TABLE IF NOT EXISTS public.michufit_whatsapp_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  phone text NOT NULL,
  user_id text,
  user_name text,
  direction text NOT NULL,
  msg_type text NOT NULL DEFAULT 'text',
  wa_message_id text,
  body text,
  meta jsonb DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_mf_wsp_msgs_created ON public.michufit_whatsapp_messages (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mf_wsp_msgs_phone ON public.michufit_whatsapp_messages (phone, created_at DESC);

ALTER TABLE public.michufit_whatsapp_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.michufit_whatsapp_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "wsp_links_select" ON public.michufit_whatsapp_links;
DROP POLICY IF EXISTS "wsp_links_insert" ON public.michufit_whatsapp_links;
DROP POLICY IF EXISTS "wsp_links_update" ON public.michufit_whatsapp_links;
CREATE POLICY "wsp_links_select" ON public.michufit_whatsapp_links FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "wsp_links_insert" ON public.michufit_whatsapp_links FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "wsp_links_update" ON public.michufit_whatsapp_links FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "wsp_msgs_select" ON public.michufit_whatsapp_messages;
CREATE POLICY "wsp_msgs_select" ON public.michufit_whatsapp_messages FOR SELECT TO anon, authenticated USING (true);
