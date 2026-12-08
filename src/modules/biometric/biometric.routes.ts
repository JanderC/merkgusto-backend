import { Router, type Request } from 'express';
import multer from 'multer';
import { sql } from 'kysely';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { db } from '../../db/index.js';
import { ah, badRequest, notFound, parse } from '../../lib/http.js';
import { usuarioActual } from '../../middleware/auth.js';
import { hoy } from '../../lib/util.js';
import { vigenciaSocio } from '../membresias/membresias.service.js';
import { estadoPuente } from './puente/puente.service.js';
import { registrarEventoAcceso } from '../asistencia/asistencia.service.js';
import { accessControl, mockDevice } from './biometric.factory.js';
import { EMPLEADO_PREFIJO, encolarEntrenador, encolarSocio, procesarCola, resumenCola } from './biometric-sync.service.js';
import { isAccessControlError } from './contracts/errors.js';
import { parseHikEvent } from './webhook/webhook.parser.js';
import { isKnownDevice, webhookGuard, webhookStats } from './webhook/webhook.security.js';

// ═════════════════════════════════════════════════════════════════════
//  Webhook público (Listening Host del lector)
//  POST /api/biometric/events/:token
// ═════════════════════════════════════════════════════════════════════
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, fieldSize: 512 * 1024, fields: 10, files: 5 },
});

let ultimoEvento: { at: string; ip: string; resultado: string } | null = null;

export function anotarEvento(ip: string, resultado: string) {
  ultimoEvento = { at: new Date().toISOString(), ip, resultado };
}

/** Hay firmwares que mandan el JSON como archivo adjunto (event_log con filename). */
function cuerpoEvento(req: Request): unknown {
  const body: Record<string, unknown> = { ...(req.body ?? {}) };
  for (const f of (req.files as Express.Multer.File[] | undefined) ?? []) {
    const texto = f.buffer.subarray(0, 64).toString('utf8').trimStart();
    if (texto.startsWith('{')) body[f.fieldname] = f.buffer.toString('utf8');
  }
  return body;
}

export const biometricWebhookRouter = Router();

biometricWebhookRouter.post(
  '/events/:token',
  webhookGuard,
  upload.any(), // la foto "Picture" se recibe en memoria y se descarta
  ah(async (req, res) => {
    const ip = (req as typeof req & { sourceIp?: string }).sourceIp ?? '';
    const r = parseHikEvent(cuerpoEvento(req));
    if (r.kind === 'invalid') {
      console.warn(`⚠ [Webhook biométrico] Evento inválido desde ${ip}: ${r.reason}`);
      return res.json({ ok: false }); // 200: con un error el lector lo reenvía sin fin y atasca los siguientes
    }
    if (r.kind === 'ignored') return res.json({ ok: true }); // heartBeat y demás

    const known = isKnownDevice(r.envelope.macAddress ?? null, r.envelope.ipAddress ?? null);
    if (!known.ok) {
      console.warn(`🛡  [Webhook biométrico] Dispositivo desconocido desde ${ip}: ${known.reason}`);
      return res.status(403).json({ ok: false });
    }

    try {
      const out = await registrarEventoAcceso(r.event);
      anotarEvento(ip, out.resultado);
      // 200 rápido: si no, el lector reintenta (la idempotencia evita duplicados)
      res.json({ ok: true });
    } catch (e) {
      console.error('✗ [Webhook biométrico] No se pudo guardar el evento:', (e as Error).message);
      // 503 → el lector conserva el evento y lo reenvía más tarde
      res.status(503).json({ ok: false });
    }
  }),
);

// ═════════════════════════════════════════════════════════════════════
//  Lector para la recepción (cualquier usuario con sesión)  /api/lector/*
// ═════════════════════════════════════════════════════════════════════
export const lectorRouter = Router();
let capturando = false;

/** Pide al lector que tome la foto del rostro de quien está frente a él. */
lectorRouter.post(
  '/capturar-rostro',
  ah(async (_req, res) => {
    if (accessControl.mode === 'disabled') throw badRequest('El lector está desactivado (BIOMETRIC_MODE=disabled)');
    if (capturando) throw badRequest('El lector está tomando otra foto. Espera unos segundos.');
    capturando = true;
    try {
      const foto = await accessControl.captureFace();
      res.json({ foto, origen: accessControl.mode === 'mock' ? 'simulado' : 'lector' });
    } catch (e) {
      if (isAccessControlError(e)) throw badRequest(e.code === 'TIMEOUT' || e.code === 'UNREACHABLE' || e.code === 'CIRCUIT_OPEN' ? `No hay conexión con el lector: ${e.message}` : e.message);
      throw e;
    } finally {
      capturando = false;
    }
  }),
);

/**
 * La puerta solo se abre cuando alguien PAGÓ (siempre auditado, con quién la abrió):
 *  • con un ticket pagado hace menos de 60 min que tenga un día / rutina (plan sin lector) o una clase:
 *    se puede abrir tantas veces como personas pagaron;
 *  • para un cliente con plan vigente que ya registró su entrada (ej. su rostro no lo reconoce);
 *  • por motivo escrito (técnico, emergencia…): solo dueño o administración.
 */
const MINUTOS_TICKET = 60;

/** Tickets recientes que dan derecho a abrir la puerta, con cuántas aperturas les quedan. */
async function ticketsConPuerta(ventaId?: string) {
  let q = db
    .selectFrom('ventas as v')
    .innerJoin('ventaItems as i', 'i.ventaId', 'v.id')
    .leftJoin('planes as p', (j) => j.onRef('p.id', '=', 'i.referenciaId').on('i.tipo', '=', 'membresia'))
    .leftJoin('clases as c', (j) => j.onRef('c.id', '=', 'i.referenciaId').on('i.tipo', '=', 'clase'))
    .leftJoin('socios as s', 's.id', 'v.socioId')
    .select([
      'v.id',
      'v.numero',
      'v.creadoEn',
      sql<string | null>`nullif(trim(coalesce(s.nombre, '') || ' ' || coalesce(s.apellido, '')), '')`.as('cliente'),
      sql<string>`string_agg(i.descripcion, ', ')`.as('detalle'),
      // Personas que pagaron entrar: clases que abren puerta (cantidad), planes "con botón" (sin lector,
      // una por persona del plan) y personalizados (no necesitan rostro)
      sql<number>`sum(case when i.tipo = 'clase' and c.abre_puerta then i.cantidad when i.tipo = 'membresia' and p.acceso_lector = false then greatest(coalesce(jsonb_array_length(i.datos::jsonb -> 'socios'), 1), 1) when i.tipo = 'personalizado' then 1 else 0 end)::int`.as('personas'),
      sql<number>`(select count(*)::int from auditoria a where a.accion = 'puerta.abierta' and a.detalle->>'ventaId' = v.id::text)`.as('usadas'),
    ])
    .where('v.estado', '=', 'pagada')
    .where('v.creadoEn', '>', sql<Date>`now() - (${MINUTOS_TICKET} || ' minutes')::interval`)
    .groupBy(['v.id', 'v.numero', 'v.creadoEn', 's.nombre', 's.apellido'])
    .orderBy('v.creadoEn', 'desc');
  if (ventaId) q = q.where('v.id', '=', ventaId);
  const filas = await q.execute();
  return filas.filter((f) => Number(f.personas) > 0).map((f) => ({ ...f, personas: Number(f.personas), usadas: Number(f.usadas), quedan: Math.max(0, Number(f.personas) - Number(f.usadas)) }));
}

lectorRouter.get(
  '/puerta/tickets',
  ah(async (_req, res) => {
    res.json(await ticketsConPuerta());
  }),
);

lectorRouter.post(
  '/abrir-puerta',
  ah(async (req, res) => {
    const b = parse(
      z.union([
        z.object({ ventaId: z.string().uuid() }),
        z.object({ socioId: z.string().uuid() }),
        z.object({ motivo: z.string({ required_error: 'Escribe por qué abres la puerta' }).trim().min(4, 'Escribe por qué abres la puerta').max(200) }),
      ]),
      req.body,
    );
    const u = usuarioActual(req);
    let motivo: string;
    let socioId: string | null = null;
    let ventaId: string | null = null;
    if ('ventaId' in b) {
      const [t] = await ticketsConPuerta(b.ventaId);
      if (!t) throw badRequest(`Ese ticket no da entrada: debe ser un día / rutina, una clase o un personalizado cobrados hace menos de ${MINUTOS_TICKET} minutos`);
      if (t.quedan <= 0) throw badRequest(`Con el ticket #${t.numero} ya se abrió la puerta ${t.usadas} vez(es) (pagaron ${t.personas})`);
      ventaId = t.id;
      motivo = `Ticket #${t.numero}: ${t.detalle}${t.cliente ? ` · ${t.cliente}` : ''}`;
    } else if ('socioId' in b) {
      const s = await db.selectFrom('socios').select(['id', 'nombre', 'apellido', 'activo']).where('id', '=', b.socioId).executeTakeFirst();
      if (!s) throw notFound('Cliente no encontrado');
      const v = await vigenciaSocio(s.id);
      if (!s.activo || !v.vigente) throw badRequest(`${s.nombre} no tiene un plan vigente: cobra primero`);
      const entro = await db
        .selectFrom('asistencias')
        .select('id')
        .where('socioId', '=', s.id)
        .where('resultado', '=', 'permitido')
        .where('fechaHora', '>', sql<Date>`now() - interval '30 minutes'`)
        .executeTakeFirst();
      if (!entro) throw badRequest(`Registra primero la entrada de ${s.nombre}`);
      socioId = s.id;
      motivo = `Entrada de ${`${s.nombre} ${s.apellido}`.trim()} · ${v.plan ?? 'plan'}`;
    } else {
      // Sin cobro: solo dueño o administración (técnico, emergencia…)
      if (u.rol !== 'dueno' && u.rol !== 'admin_caja') throw badRequest('La puerta se abre al cobrar: cobra el día, la rutina o la clase y ábrela desde el ticket');
      motivo = b.motivo;
    }
    const auditar = (accion: string) => db.insertInto('auditoria').values({ usuarioId: u.id, accion, detalle: JSON.stringify({ motivo, socioId, ventaId }) }).execute();
    try {
      await accessControl.openDoor();
    } catch (e) {
      await auditar('puerta.apertura_fallida');
      if (isAccessControlError(e)) throw badRequest(e.message);
      throw e;
    }
    await auditar('puerta.abierta');
    res.json({ ok: true });
  }),
);

// ═════════════════════════════════════════════════════════════════════
//  Administración (solo dueño)  /api/biometric/*
// ═════════════════════════════════════════════════════════════════════
export const biometricAdminRouter = Router();

biometricAdminRouter.get(
  '/status',
  ah(async (_req, res) => {
    const status = await accessControl.getStatus();
    const mock = mockDevice();
    res.json({
      ...status,
      webhook: {
        path: '/api/biometric/events/<token>',
        publicUrlConfigurada: Boolean(env.BIOMETRIC_PUBLIC_URL),
        ipsPermitidas: env.BIOMETRIC_ALLOWED_IPS.length ? env.BIOMETRIC_ALLOWED_IPS : ['LAN privada (por defecto)'],
        macsPermitidas: env.BIOMETRIC_DEVICE_MACS,
        rechazos: webhookStats.rechazos,
        ultimoEvento,
      },
      cola: await resumenCola(),
      decision: env.BIOMETRIC_DECISION,
      puente: env.BIOMETRIC_MODE === 'puente' ? estadoPuente() : null,
      simulador: mock ? { desconectado: mock.isOffline, usuarios: mock.listUsers().length, verificacionRemota: mock.verificacionRemota } : null,
    });
  }),
);

biometricAdminRouter.get(
  '/cola',
  ah(async (req, res) => {
    const estado = z.enum(['pendiente', 'error', 'descartado', 'ok', 'todos']).catch('todos').parse(req.query.estado);
    let q = db
      .selectFrom('bioCola as c')
      .leftJoin('socios as s', 's.id', 'c.socioId')
      .select([
        'c.id',
        'c.operacion',
        'c.estado',
        'c.intentos',
        'c.proximoIntento',
        'c.ultimoError',
        'c.creadoEn',
        'c.actualizadoEn',
        's.id as socioId',
        's.codigo',
        sql<string>`s.nombre || ' ' || s.apellido`.as('socio'),
      ])
      .orderBy('c.id', 'desc')
      .limit(100);
    if (estado !== 'todos') q = q.where('c.estado', '=', estado);
    res.json(await q.execute());
  }),
);

biometricAdminRouter.post(
  '/cola/reintentar',
  ah(async (_req, res) => {
    const r = await db
      .updateTable('bioCola')
      .set({ estado: 'pendiente', intentos: 0, proximoIntento: sql`now()` as never })
      .where('estado', 'in', ['error', 'descartado'])
      .where('creadoEn', '>', sql<Date>`now() - interval '7 days'`)
      .executeTakeFirst();
    const out = await procesarCola();
    res.json({ reencoladas: Number(r.numUpdatedRows), ...out });
  }),
);

biometricAdminRouter.post(
  '/socios/:id/sync',
  ah(async (req, res) => {
    const s = await db.selectFrom('socios').select(['id']).where('id', '=', req.params.id!).executeTakeFirst();
    if (!s) throw notFound('Cliente no encontrado');
    await db.updateTable('socios').set({ bioEstado: sql`case when foto is null then 'sin_rostro' else 'pendiente' end` as never }).where('id', '=', s.id).execute();
    await encolarSocio(s.id);
    res.json({ ok: true });
  }),
);

/** Re-sincroniza a TODOS los socios activos (p. ej. al instalar el lector real). */
biometricAdminRouter.post(
  '/sync-total',
  ah(async (_req, res) => {
    const socios = await db.selectFrom('socios').select(['id']).where('activo', '=', true).execute();
    await db.updateTable('socios').set({ bioEstado: sql`case when foto is null then 'sin_rostro' else 'pendiente' end` as never }).where('activo', '=', true).execute();
    // Al lector solo caben 500 rostros: se cargan los que tienen plan. Los demás entran solos al renovar.
    let enviados = 0;
    for (const s of socios) {
      const v = await vigenciaSocio(s.id, db, { soloLector: true });
      if (!v.hasta || v.hasta < hoy()) continue;
      await encolarSocio(s.id);
      enviados++;
    }
    const ents = await db.selectFrom('entrenadores').select('id').execute();
    await db.updateTable('entrenadores').set({ bioEstado: sql`case when foto is null then 'sin_rostro' else 'pendiente' end` as never }).where('activo', '=', true).execute();
    for (const e of ents) await encolarEntrenador(e.id);
    res.json({ encolados: enviados + ents.length, omitidosSinPlan: socios.length - enviados });
  }),
);

/** Configura en el lector el Listening Host que apunta a nuestro webhook. */
biometricAdminRouter.post(
  '/listener',
  ah(async (_req, res) => {
    if (!env.BIOMETRIC_PUBLIC_URL) throw badRequest('Configura BIOMETRIC_PUBLIC_URL (ej. http://192.168.1.10:5050) en el .env');
    const url = `${env.BIOMETRIC_PUBLIC_URL.replace(/\/+$/, '')}/api/biometric/events/${env.BIOMETRIC_WEBHOOK_TOKEN}`;
    try {
      await accessControl.configureEventListener(url);
    } catch (e) {
      if (isAccessControlError(e)) throw badRequest(e.message);
      throw e;
    }
    res.json({ ok: true, url: url.replace(env.BIOMETRIC_WEBHOOK_TOKEN, '••••••') });
  }),
);

/** Activa en el lector la verificación remota (el sistema decide quién entra). */
biometricAdminRouter.post(
  '/verificacion-remota',
  ah(async (req, res) => {
    const { activar } = parse(z.object({ activar: z.boolean() }), req.body);
    try {
      await accessControl.configureRemoteVerification(activar);
    } catch (e) {
      if (isAccessControlError(e)) throw badRequest(e.message);
      throw e;
    }
    res.json({ ok: true, activar });
  }),
);

// ── Herramientas del simulador (solo BIOMETRIC_MODE=mock) ──
const soloMock = () => {
  const m = mockDevice();
  if (!m) throw badRequest('Disponible solo con BIOMETRIC_MODE=mock');
  return m;
};

biometricAdminRouter.get(
  '/simulador/usuarios',
  ah(async (_req, res) => {
    res.json(soloMock().listUsers());
  }),
);

biometricAdminRouter.post(
  '/simulador/conexion',
  ah(async (req, res) => {
    const { desconectado } = parse(z.object({ desconectado: z.boolean() }), req.body);
    const m = soloMock();
    m.setOffline(desconectado);
    if (!desconectado) {
      await m.getStatus();
      void procesarCola();
    }
    res.json({ desconectado: m.isOffline });
  }),
);

/**
 * Simula a un socio frente al lector: genera el payload REAL de Hikvision y lo
 * pasa por el mismo parser + procesador del webhook.
 */
biometricAdminRouter.post(
  '/simulador/escanear',
  ah(async (req, res) => {
    const { socioId, entrenadorId, desconocido } = parse(
      z.object({ socioId: z.string().uuid().optional(), entrenadorId: z.string().uuid().optional(), desconocido: z.boolean().optional() }),
      req.body,
    );
    const m = soloMock();
    let employeeNo: string | null = null;
    if (!desconocido) {
      if (entrenadorId) {
        const e = await db.selectFrom('entrenadores').select('codigo').where('id', '=', entrenadorId).executeTakeFirst();
        if (!e) throw notFound('Entrenador no encontrado');
        employeeNo = `${EMPLEADO_PREFIJO}${e.codigo}`;
      } else {
        if (!socioId) throw badRequest('Elige un cliente o entrenador');
        const s = await db.selectFrom('socios').select('codigo').where('id', '=', socioId).executeTakeFirst();
        if (!s) throw notFound('Cliente no encontrado');
        employeeNo = String(s.codigo);
      }
    }
    let payload: Record<string, unknown>;
    try {
      payload = m.simulateScan(employeeNo);
    } catch (e) {
      throw badRequest((e as Error).message);
    }
    // Igual que el multipart real: el JSON llega como texto en "event_log"
    const r = parseHikEvent({ event_log: JSON.stringify(payload) }, { simulated: true });
    if (r.kind !== 'event') throw badRequest(`Evento no procesable: ${r.reason}`);
    const out = await registrarEventoAcceso(r.event);
    // Qué hizo la puerta: con verificación remota, lo que respondió el sistema; si no, lo que decidió el lector
    const serial = r.event.serialNo ?? -1;
    const decision = m.decisiones.get(serial);
    const puerta = r.event.remoteCheck ? (decision?.allowed ? 'abierta' : 'cerrada') : r.event.verdict === 'granted' ? 'abierta' : 'cerrada';
    res.json({ payload, resultado: out, puerta, pantallaLector: decision?.info ?? null, verificacionRemota: r.event.remoteCheck });
  }),
);
