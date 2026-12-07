// Coro San Pablo · Galería en OneDrive
// Guarda las fotos y vídeos del coro en una carpeta del OneDrive del responsable.
// Solo los usuarios aprobados de la app pueden ver o subir; nadie más tiene acceso.
//
//  Secretos necesarios (Edge Functions → Secrets):
//    MS_CLIENT_ID, MS_CLIENT_SECRET   (registro de la app en Azure, «Solo cuentas personales»)
//  Opcionales: APP_URL, SERVICE_KEY
//  Esta función debe tener «Verify JWT» DESACTIVADO (Microsoft vuelve aquí sin sesión de Supabase).

import { createClient } from 'npm:@supabase/supabase-js@2';

const APP_URL = Deno.env.get('APP_URL') ?? 'https://samulinkinpark11-prog.github.io/coro-san-pablo/';
const SELF = Deno.env.get('SUPABASE_URL') + '/functions/v1/galeria';
const CLIENT_ID = Deno.env.get('MS_CLIENT_ID') ?? '';
const CLIENT_SECRET = Deno.env.get('MS_CLIENT_SECRET') ?? '';
const SCOPE = 'offline_access Files.ReadWrite User.Read';
const LOGIN = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const FOLDER = 'Coro San Pablo - Galería';
const MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB por archivo

const db = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SERVICE_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const back = (hash) => new Response(null, { status: 302, headers: { Location: APP_URL + '#' + hash } });

/* ---------- token de Microsoft (se guarda en la tabla ms_token, que solo ve esta función) ---------- */
async function saveToken(t, extra = {}) {
  const row = { id: 1, access_token: t.access_token, expires_at: new Date(Date.now() + (Number(t.expires_in || 3600) - 120) * 1000).toISOString(), updated_at: new Date().toISOString(), ...extra };
  if (t.refresh_token) row.refresh_token = t.refresh_token;
  const { error } = await db.from('ms_token').upsert(row); if (error) throw new Error('ms_token: ' + error.message);
}
async function tokenRequest(params) {
  const r = await fetch(LOGIN + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: SELF, scope: SCOPE, ...params }) });
  const j = await r.json(); if (!r.ok) throw new Error('Microsoft: ' + (j.error_description || j.error || r.status));
  return j;
}
async function access() {
  const { data: t } = await db.from('ms_token').select('*').eq('id', 1).maybeSingle();
  if (!t || !t.refresh_token) throw new Error('OneDrive no está conectado. Un súper usuario tiene que pulsar «Conectar OneDrive» en Ajustes.');
  if (t.access_token && t.expires_at && Date.parse(t.expires_at) > Date.now()) return { token: t.access_token, folder: t.folder_id };
  const n = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
  await saveToken(n);
  return { token: n.access_token, folder: t.folder_id };
}
async function graph(token, path, init = {}) {
  const r = await fetch(path.startsWith('http') ? path : GRAPH + path, { ...init, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('OneDrive ' + r.status)); e.status = r.status; throw e; }
  return j;
}
async function ensureFolder(token) {
  try { return (await graph(token, '/me/drive/root:/' + encodeURIComponent(FOLDER))).id; }
  catch (e) { if (e.status !== 404) throw e; }
  return (await graph(token, '/me/drive/root/children', { method: 'POST', body: JSON.stringify({ name: FOLDER, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }) })).id;
}
const safeName = (s) => String(s || 'archivo').normalize('NFC').replace(/[\\/:*?"<>|#%]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || 'archivo';

/* ---------- servidor ---------- */
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    // Vuelta desde Microsoft tras «Conectar OneDrive»
    if (req.method === 'GET') {
      const u = new URL(req.url);
      const code = u.searchParams.get('code'), state = u.searchParams.get('state');
      if (u.searchParams.get('error')) return back('onedrive=error');
      if (!code || !state) return back('onedrive=error');
      const { data: st } = await db.from('cron_state').select('value, updated_at').eq('key', 'ms_state').maybeSingle();
      if (!st || st.value !== state || Date.now() - Date.parse(st.updated_at) > 15 * 60 * 1000) return back('onedrive=caducado');
      await db.from('cron_state').delete().eq('key', 'ms_state');
      const t = await tokenRequest({ grant_type: 'authorization_code', code });
      const me = await graph(t.access_token, '/me?$select=displayName,userPrincipalName').catch(() => ({}));
      const folder = await ensureFolder(t.access_token);
      await saveToken(t, { folder_id: folder, account: me.userPrincipalName || me.displayName || '' });
      return back('onedrive=ok');
    }

    const body = await req.json().catch(() => ({}));
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: au } = await db.auth.getUser(token);
    if (!au || !au.user) return json({ error: 'no autorizado' }, 401);
    const { data: me } = await db.from('profiles').select('*').eq('id', au.user.id).single();
    if (!me || me.status !== 'approved') return json({ error: 'usuario no aprobado' }, 403);
    const act = body.action;

    if (act === 'status') {
      const { data: t } = await db.from('ms_token').select('account, folder_id, updated_at').eq('id', 1).maybeSingle();
      return json({ connected: !!(t && t.folder_id), account: t && t.account, configured: !!(CLIENT_ID && CLIENT_SECRET) });
    }

    if (act === 'connect') {
      if (!me.is_admin) return json({ error: 'solo súper usuarios' }, 403);
      if (!CLIENT_ID || !CLIENT_SECRET) return json({ error: 'Faltan los secretos MS_CLIENT_ID y MS_CLIENT_SECRET en Supabase' }, 400);
      const state = crypto.randomUUID();
      await db.from('cron_state').upsert({ key: 'ms_state', value: state, updated_at: new Date().toISOString() });
      const url = LOGIN + '/authorize?' + new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', redirect_uri: SELF, response_mode: 'query', scope: SCOPE, state, prompt: 'select_account' });
      return json({ url });
    }

    if (act === 'upload_start') {
      if (me.is_supervisor) return json({ error: 'La cuenta de supervisión solo puede ver' }, 403);
      const mime = String(body.mime || ''), size = Number(body.size || 0);
      if (!/^(image|video)\//.test(mime)) return json({ error: 'Solo se pueden subir fotos o vídeos' }, 400);
      if (!size || size > MAX_BYTES) return json({ error: 'El archivo es demasiado grande (máximo 4 GB)' }, 400);
      const { token: at, folder } = await access();
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const name = stamp + ' ' + safeName(body.name);
      const s = await graph(at, `/me/drive/items/${folder}:/${encodeURIComponent(name)}:/createUploadSession`, { method: 'POST', body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }) });
      return json({ uploadUrl: s.uploadUrl, name });
    }

    if (act === 'upload_done') {
      const { token: at, folder } = await access();
      const it = await graph(at, `/me/drive/items/${encodeURIComponent(body.item_id)}?$select=id,name,size,file,parentReference,photo,video,image`);
      if (!it || !it.parentReference || it.parentReference.id !== folder) return json({ error: 'archivo no válido' }, 400);
      const mime = (it.file && it.file.mimeType) || '';
      let mname = null;
      if (me.member_id) { const { data: m } = await db.from('members').select('name').eq('id', me.member_id).maybeSingle(); mname = m && m.name; }
      const row = { item_id: it.id, name: it.name, mime, size: it.size, kind: mime.startsWith('video') ? 'video' : 'photo',
        session_id: body.session_id || null, uploaded_by: me.id, uploader_name: mname || me.full_name || me.username,
        taken_at: (it.photo && it.photo.takenDateTime) || null };
      const { data, error } = await db.from('gallery').insert(row).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, item: data });
    }

    if (act === 'urls') {
      const ids = (Array.isArray(body.ids) ? body.ids : []).slice(0, 40);
      const { data: rows } = await db.from('gallery').select('item_id').in('item_id', ids);
      const ok = new Set((rows || []).map((r) => r.item_id));
      const { token: at } = await access();
      const out = {};
      const one = async (id) => {
        try {
          const it = await graph(at, `/me/drive/items/${encodeURIComponent(id)}?$expand=thumbnails`);
          const th = (it.thumbnails && it.thumbnails[0]) || {};
          out[id] = { thumb: (th.medium || th.small || {}).url || null, large: (th.large || th.medium || {}).url || null, full: it['@microsoft.graph.downloadUrl'] || null };
        } catch (e) { out[id] = { error: e.status === 404 ? 'borrado' : 'error' }; }
      };
      const list = ids.filter((id) => ok.has(id));
      for (let i = 0; i < list.length; i += 8) await Promise.all(list.slice(i, i + 8).map(one));
      return json({ urls: out });
    }

    if (act === 'delete') {
      const { data: g } = await db.from('gallery').select('*').eq('id', body.id).maybeSingle();
      if (!g) return json({ ok: true });
      if (!me.is_admin && g.uploaded_by !== me.id) return json({ error: 'Solo puedes borrar lo que has subido tú' }, 403);
      const { token: at } = await access();
      await graph(at, `/me/drive/items/${encodeURIComponent(g.item_id)}`, { method: 'DELETE' }).catch((e) => { if (e.status !== 404) throw e; });
      await db.from('gallery').delete().eq('id', g.id);
      return json({ ok: true });
    }

    if (act === 'disconnect') {
      if (!me.is_admin) return json({ error: 'solo súper usuarios' }, 403);
      await db.from('ms_token').delete().eq('id', 1);
      return json({ ok: true });
    }

    return json({ error: 'acción desconocida' }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String(e && e.message || e) }, 500);
  }
});
