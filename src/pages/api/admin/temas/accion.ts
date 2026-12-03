/**
 * POST /api/admin/temas/accion — los formularios de /admin/temas: activar un tema a mano, volver al diseño
 * normal o a "automático" (admin_modo_tema); poner o quitar fechas (admin_fechas_tema); cambiar o restaurar las
 * frases (admin_textos_tema). Siempre 303 de vuelta con ?aviso=<código>. Protección: src/middleware.ts + la
 * base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { camposDe } from '../../../../lib/admin/formularios';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';
import { AccionTemasSchema, RespuestaFechasSchema, errorDeFechas, textosParaGuardar, urlTemas, type AccionTemas } from '../../../../lib/temas/admin';
import { esClaveTema } from '../../../../lib/temas/definiciones';

export const prerender = false;

const ORIGEN = 'api/admin/temas/accion';
const MAX_BYTES = 4 * 1024;
const redirigir = (location: string) => new Response(null, { status: 303, headers: { location } });

/** Función y argumentos de cada acción. */
function llamada(e: AccionTemas): [string, Record<string, unknown>] {
  switch (e.accion) {
    case 'activar':
      return ['admin_modo_tema', { p_modo: 'manual', p_clave: e.clave }];
    case 'normal':
      return ['admin_modo_tema', { p_modo: 'normal', p_clave: null }];
    case 'automatico':
      return ['admin_modo_tema', { p_modo: 'auto', p_clave: null }];
    case 'fechas':
      return ['admin_fechas_tema', { p_clave: e.clave, p_desde: e.desde, p_hasta: e.hasta }];
    case 'quitar_fechas':
      return ['admin_fechas_tema', { p_clave: e.clave, p_desde: null, p_hasta: null }];
    case 'frases':
      return ['admin_textos_tema', { p_clave: e.clave, p_textos: textosParaGuardar(e) }];
    case 'restaurar':
      return ['admin_textos_tema', { p_clave: e.clave, p_textos: {} }];
  }
}

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const campos = camposDe(leido.formulario);
  const entrada = AccionTemasSchema.safeParse(campos);
  const tema = esClaveTema(campos['clave']) ? campos['clave'] : undefined;
  if (!entrada.success) {
    return redirigir(urlTemas(campos['accion'] === 'frases' ? 'tema-frases-invalidas' : 'datos-invalidos', tema ? { tema } : {}));
  }
  const e = entrada.data;
  const conTema = 'clave' in e ? { tema: e.clave } : {};
  if (e.accion === 'fechas') {
    const error = errorDeFechas(e.desde, e.hasta);
    if (error) return redirigir(urlTemas(error, conTema));
  }

  const [funcion, argumentos] = llamada(e);
  const { data, error } = await admin.supabase.rpc(funcion, argumentos);
  if (error?.code === '42501') return respuestaJson(403, { ok: false, error: 'prohibido' });
  if (error) {
    console.error(`${ORIGEN}: ${funcion} falló (${String(error.code)})`);
    if (error.code === 'PGRST202') return redirigir(urlTemas('temas-sin-base'));
    if (error.code === '22023') {
      const aviso = e.accion === 'frases' ? 'tema-frases-invalidas' : e.accion === 'fechas' ? 'tema-fechas-invalidas' : 'datos-invalidos';
      return redirigir(urlTemas(aviso, conTema));
    }
    return redirigir(urlTemas('temas-error', conTema));
  }

  if (e.accion === 'fechas' || e.accion === 'quitar_fechas') {
    const r = RespuestaFechasSchema.safeParse(data);
    if (!r.success) return redirigir(urlTemas('temas-error', conTema));
    if (!r.data.ok) {
      const pisada = e.accion === 'fechas' ? { desde: e.desde, hasta: e.hasta } : {};
      return redirigir(urlTemas('tema-fechas-pisadas', { ...conTema, con: r.data.con, ...pisada }));
    }
    if (!r.data.cambiado) return redirigir(urlTemas('tema-sin-cambios', conTema));
    if (e.accion === 'quitar_fechas') return redirigir(urlTemas('tema-fechas-quitadas', conTema));
    if (e.hasta < r.data.hoy) return redirigir(urlTemas('tema-fechas-pasadas', conTema));
    return redirigir(urlTemas(r.data.modo === 'auto' ? 'tema-fechas-guardadas' : 'tema-fechas-guardadas-sin-auto', conTema));
  }

  const cambiado = (data as { cambiado?: boolean } | null)?.cambiado === true;
  if (e.accion === 'normal') return redirigir(urlTemas(cambiado ? 'tema-normal' : 'tema-sin-cambios'));
  if (e.accion === 'automatico') return redirigir(urlTemas(cambiado ? 'tema-automatico' : 'tema-sin-cambios'));
  const exito = e.accion === 'activar' ? 'tema-activado' : e.accion === 'frases' ? 'tema-frases-guardadas' : 'tema-frases-restauradas';
  return redirigir(urlTemas(cambiado ? exito : 'tema-sin-cambios', conTema));
};
