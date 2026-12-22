/** LO QUE DEBEMOS (dueño y administración de caja): facturas a crédito y cuentas por pagar. */
import { Router } from 'express';
import { z } from 'zod';
import { ah, parse } from '../../lib/http.js';
import { hoy, sumarDias } from '../../lib/util.js';
import { usuarioActual } from '../../middleware/auth.js';
import { pagarCompra } from '../inventario/inventario.service.js';
import { alertasPorPagar, anularCuenta, cambiarVence, CATEGORIAS_CUENTA, crearCuenta, loQueDebemos, pagarCuenta, pagosHechos } from './por-pagar.service.js';

export const porPagarRouter = Router();
const fecha = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const id = (v: unknown) => z.coerce.number().int().positive().parse(v);
const pago = z.object({ metodo: z.string().max(20), monto: z.number().positive().max(1e13), turnoId: z.string().uuid().nullish() });

porPagarRouter.get('/', ah(async (_req, res) => res.json(await loQueDebemos())));
porPagarRouter.get('/alertas', ah(async (_req, res) => res.json(await alertasPorPagar())));
porPagarRouter.get(
  '/pagos',
  ah(async (req, res) => {
    const q = parse(z.object({ desde: fecha.optional(), hasta: fecha.optional() }), req.query);
    res.json(await pagosHechos(q.desde ?? sumarDias(hoy(), -30), q.hasta ?? hoy()));
  }),
);

porPagarRouter.post(
  '/cuentas',
  ah(async (req, res) => {
    const b = parse(
      z.object({
        acreedor: z.string().trim().max(100).nullish(),
        proveedorId: z.number().int().positive().nullish(),
        concepto: z.string().trim().min(3, 'Escribe qué se debe (ej. alquiler de diciembre)').max(200),
        categoria: z.enum(CATEGORIAS_CUENTA),
        moneda: z.enum(['USD', 'VES', 'COP']),
        monto: z.number().positive('El monto debe ser mayor a cero').max(1e13),
        fecha: fecha.nullish(),
        vence: fecha.nullish(),
        nota: z.string().trim().max(300).nullish(),
      }),
      req.body,
    );
    res.status(201).json(await crearCuenta(usuarioActual(req).id, b));
  }),
);

porPagarRouter.post(
  '/cuentas/:id/pagos',
  ah(async (req, res) => {
    res.status(201).json(await pagarCuenta(usuarioActual(req).id, id(req.params.id), parse(pago, req.body)));
  }),
);

porPagarRouter.post(
  '/cuentas/:id/anular',
  ah(async (req, res) => {
    const { motivo } = parse(z.object({ motivo: z.string().trim().min(4, 'Escribe el motivo').max(200) }), req.body);
    res.json(await anularCuenta(usuarioActual(req).id, id(req.params.id), motivo));
  }),
);

/** Abono a una factura de proveedor, también con el dinero de una caja abierta. */
porPagarRouter.post(
  '/compras/:id/pagos',
  ah(async (req, res) => {
    res.status(201).json(await pagarCompra(usuarioActual(req).id, id(req.params.id), parse(pago, req.body)));
  }),
);

porPagarRouter.put(
  '/:origen/:id/vence',
  ah(async (req, res) => {
    const origen = z.enum(['compras', 'cuentas']).parse(req.params.origen);
    const { vence } = parse(z.object({ vence: fecha.nullable() }), req.body);
    res.json(await cambiarVence(usuarioActual(req).id, origen === 'compras' ? 'compra' : 'cuenta', id(req.params.id), vence));
  }),
);
