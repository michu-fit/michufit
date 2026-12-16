-- =====================================================================
-- Michu Fit — Fase de Seguridad #1 (Supabase Auth + RLS) & Storage Privado de Fotos
-- Ejecutar en Supabase SQL Editor:
--   1) BLOQUE 1: Ejecutar AHORA (0 downtime, habilita auth_uid + bucket privado progress-photos)
--   2) BLOQUE 2: Ejecutar DESPUÉS de desplegar la Edge Function `michufit-auth` y la web actualizada
-- =====================================================================

-- =====================================================================
-- BLOQUE 1: PREPARACIÓN DE AUTH + BUCKET PRIVADO DE FOTOS (SEGURO / 0 DOWNTIME)
-- =====================================================================

-- 1.1 Columna auth_uid en michufit_users para enlazar con auth.users(id)
ALTER TABLE public.michufit_users
  ADD COLUMN IF NOT EXISTS auth_uid uuid UNIQUE;

CREATE INDEX IF NOT EXISTS idx_mf_users_auth_uid
  ON public.michufit_users (auth_uid);

-- 1.2 Funciones auxiliares SECURITY DEFINER (evitan recursión en RLS)
CREATE OR REPLACE FUNCTION public.michufit_current_user_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT id FROM public.michufit_users WHERE auth_uid = auth.uid() LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.michufit_is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.michufit_users
    WHERE auth_uid = auth.uid()
      AND (role IN ('superadmin', 'admin') OR id = 'u-owner')
  );
$$;

-- 1.3 Crear bucket PRIVADO para fotos de progreso corporal
-- public = false -> Nadie puede acceder por URL pública; solo mediante Signed URLs autenticadas.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'progress-photos',
  'progress-photos',
  false,
  5242880, -- Máximo 5 MB por archivo (las fotos comprimidas WebP pesan ~150 KB)
  ARRAY['image/webp', 'image/jpeg', 'image/png']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['image/webp', 'image/jpeg', 'image/png'];

-- 1.4 Políticas RLS estrictas en storage.objects para `progress-photos`
-- Estructura de ruta obligatoria: {user_id}/{fecha}_{pose}_{ts}.webp
-- Solo el dueño autenticado (por auth_uid -> michufit_users.id) puede ver, subir, editar o borrar sus fotos.
DROP POLICY IF EXISTS "mf_photos_select_own" ON storage.objects;
DROP POLICY IF EXISTS "mf_photos_insert_own" ON storage.objects;
DROP POLICY IF EXISTS "mf_photos_update_own" ON storage.objects;
DROP POLICY IF EXISTS "mf_photos_delete_own" ON storage.objects;

CREATE POLICY "mf_photos_select_own"
ON storage.objects FOR SELECT TO authenticated
USING (
  bucket_id = 'progress-photos'
  AND (
    (storage.foldername(name))[1] = public.michufit_current_user_id()
    OR (storage.foldername(name))[1] = auth.uid()::text
  )
);

CREATE POLICY "mf_photos_insert_own"
ON storage.objects FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'progress-photos'
  AND (
    (storage.foldername(name))[1] = public.michufit_current_user_id()
    OR (storage.foldername(name))[1] = auth.uid()::text
  )
);

CREATE POLICY "mf_photos_update_own"
ON storage.objects FOR UPDATE TO authenticated
USING (
  bucket_id = 'progress-photos'
  AND (
    (storage.foldername(name))[1] = public.michufit_current_user_id()
    OR (storage.foldername(name))[1] = auth.uid()::text
  )
)
WITH CHECK (
  bucket_id = 'progress-photos'
  AND (
    (storage.foldername(name))[1] = public.michufit_current_user_id()
    OR (storage.foldername(name))[1] = auth.uid()::text
  )
);

CREATE POLICY "mf_photos_delete_own"
ON storage.objects FOR DELETE TO authenticated
USING (
  bucket_id = 'progress-photos'
  AND (
    (storage.foldername(name))[1] = public.michufit_current_user_id()
    OR (storage.foldername(name))[1] = auth.uid()::text
  )
);

-- =====================================================================
-- BLOQUE 2: CANDADO RLS ESTRICTO POR USUARIO
-- ⚠️ IMPORTANTE: Ejecutar este bloque SOLO DESPUÉS de haber desplegado:
--    1) Edge Function `michufit-auth` en Supabase
--    2) Nueva versión web de Michu Fit (con soporte Supabase Auth JWT)
-- Las Edge Functions usan SERVICE_ROLE_KEY y siguen funcionando sin cambios.
-- =====================================================================

/*
-- 2.1 Activar RLS en michufit_users
ALTER TABLE public.michufit_users ENABLE ROW LEVEL SECURITY;

-- Eliminar políticas abiertas anteriores si existieran
DROP POLICY IF EXISTS "Enable read access for all users" ON public.michufit_users;
DROP POLICY IF EXISTS "Enable insert for all users" ON public.michufit_users;
DROP POLICY IF EXISTS "Enable update for all users" ON public.michufit_users;
DROP POLICY IF EXISTS "Enable delete for all users" ON public.michufit_users;
DROP POLICY IF EXISTS "allow_all" ON public.michufit_users;
DROP POLICY IF EXISTS "mf_users_select_strict" ON public.michufit_users;
DROP POLICY IF EXISTS "mf_users_update_strict" ON public.michufit_users;
DROP POLICY IF EXISTS "mf_users_delete_strict" ON public.michufit_users;
DROP POLICY IF EXISTS "mf_users_insert_strict" ON public.michufit_users;

-- SELECT: solo la propia fila, filas públicas de catálogo, o superadmin
CREATE POLICY "mf_users_select_strict"
ON public.michufit_users FOR SELECT TO authenticated
USING (
  auth_uid = auth.uid()
  OR id IN ('sys-food-catalog', 'sys-auth-config')
  OR public.michufit_is_admin()
);

-- SELECT anónimo: únicamente catálogo público y config OAuth (sin datos personales)
DROP POLICY IF EXISTS "mf_users_select_anon_sys" ON public.michufit_users;
CREATE POLICY "mf_users_select_anon_sys"
ON public.michufit_users FOR SELECT TO anon
USING (
  id IN ('sys-food-catalog', 'sys-auth-config')
);

-- UPDATE: solo la propia fila o superadmin (y catálogo global para usuarios autenticados)
CREATE POLICY "mf_users_update_strict"
ON public.michufit_users FOR UPDATE TO authenticated
USING (
  auth_uid = auth.uid()
  OR id = 'sys-food-catalog'
  OR public.michufit_is_admin()
)
WITH CHECK (
  auth_uid = auth.uid()
  OR id = 'sys-food-catalog'
  OR public.michufit_is_admin()
);

-- INSERT: solo la propia fila (auth_uid = auth.uid()) o superadmin
CREATE POLICY "mf_users_insert_strict"
ON public.michufit_users FOR INSERT TO authenticated
WITH CHECK (
  auth_uid = auth.uid()
  OR id = 'sys-food-catalog'
  OR public.michufit_is_admin()
);

-- DELETE: solo la propia fila o superadmin
CREATE POLICY "mf_users_delete_strict"
ON public.michufit_users FOR DELETE TO authenticated
USING (
  auth_uid = auth.uid()
  OR public.michufit_is_admin()
);

-- 2.2 Endurecer RLS en tablas de WhatsApp (quitar USING (true) abierto a anon)
ALTER TABLE public.michufit_whatsapp_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.michufit_whatsapp_messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "wsp_links_select" ON public.michufit_whatsapp_links;
DROP POLICY IF EXISTS "wsp_links_insert" ON public.michufit_whatsapp_links;
DROP POLICY IF EXISTS "wsp_links_update" ON public.michufit_whatsapp_links;
DROP POLICY IF EXISTS "wsp_msgs_select" ON public.michufit_whatsapp_messages;

CREATE POLICY "wsp_links_select"
ON public.michufit_whatsapp_links FOR SELECT TO authenticated
USING (user_id = public.michufit_current_user_id() OR public.michufit_is_admin());

CREATE POLICY "wsp_links_insert"
ON public.michufit_whatsapp_links FOR INSERT TO authenticated
WITH CHECK (user_id = public.michufit_current_user_id() OR public.michufit_is_admin());

CREATE POLICY "wsp_links_update"
ON public.michufit_whatsapp_links FOR UPDATE TO authenticated
USING (user_id = public.michufit_current_user_id() OR public.michufit_is_admin())
WITH CHECK (user_id = public.michufit_current_user_id() OR public.michufit_is_admin());

CREATE POLICY "wsp_msgs_select"
ON public.michufit_whatsapp_messages FOR SELECT TO authenticated
USING (user_id = public.michufit_current_user_id() OR public.michufit_is_admin());
*/
