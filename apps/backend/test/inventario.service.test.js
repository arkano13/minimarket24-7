import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const state = {
  product: null,
  productUpdate: null,
  movementData: null,
  movementCreates: 0,
  operations: new Map(),
};

function product(overrides = {}) {
  return {
    id: 5,
    nombre: "Café",
    stockActual: "10",
    costoPromedio: "2",
    presentaciones: [
      {
        id: 10,
        nombre: "Unidad",
        tipo: "UNIDAD",
        factorInventario: "1",
        esPrincipal: true,
      },
    ],
    ...overrides,
  };
}

const transaction = {
  // Bloqueo de fila (SELECT ... FOR UPDATE): no hace nada en las pruebas.
  async $queryRaw() { return []; },
  async $executeRaw() { return 0; },
  producto: {
    async findFirst() {
      return state.product;
    },
    async update({ data }) {
      state.productUpdate = data;
      state.product.stockActual = data.stockActual;
      state.product.costoPromedio = data.costoPromedio;
      return state.product;
    },
  },
  movimientoInventario: {
    async create({ data }) {
      state.movementCreates += 1;
      state.movementData = data;
      return {
        id: 1,
        ...data,
        creadoEn: new Date("2026-08-03T12:00:00Z"),
        producto: state.product,
        usuario: { id: data.usuarioId, nombre: "Bodega" },
      };
    },
  },
  operacionIdempotente: {
    async create({ data }) {
      const id = state.operations.size + 1;
      state.operations.set(`${data.usuarioId}:${data.tipo}:${data.clave}`, { id, respuesta: data.respuesta });
      return { id };
    },
    async update({ where, data }) {
      for (const [key, operation] of state.operations) {
        if (operation.id === where.id) state.operations.set(key, { ...operation, ...data });
      }
      return data;
    },
  },
};

const prisma = {
  operacionIdempotente: {
    async findUnique({ where }) {
      const key = where.usuarioId_tipo_clave;
      return state.operations.get(`${key.usuarioId}:${key.tipo}:${key.clave}`) ?? null;
    },
  },
  movimientoInventario: {
    async findMany() {
      return [];
    },
  },
  async $transaction(callback) {
    return callback(transaction);
  },
};

const prismaModule = new URL("../src/lib/prisma.js", import.meta.url);
mock.module(prismaModule.href, { namedExports: { prisma } });

const { createInventoryMovement, listInventoryMovements } = await import(
  "../src/modules/inventario/inventario.service.js"
);

beforeEach(() => {
  state.product = product();
  state.productUpdate = null;
  state.movementData = null;
  state.movementCreates = 0;
  state.operations = new Map();
});

test("una entrada reenviada no vuelve a sumar existencias", async () => {
  const input = {
    claveOperacion: "entrada-123",
    productoId: 5,
    tipoMovimiento: "ENTRADA",
    cantidad: 4,
  };

  const first = await createInventoryMovement(input, 2);
  const second = await createInventoryMovement(input, 2);

  assert.equal(first.id, second.id);
  assert.equal(state.movementCreates, 1);
  assert.equal(Number(state.product.stockActual), 14);
});

test("valida producto, cantidad, tipo y motivo de una salida", async () => {
  await assert.rejects(
    () => createInventoryMovement({
      productoId: 0,
      tipoMovimiento: "ENTRADA",
      cantidad: 1,
    }, 2),
    /producto no es válido/i,
  );

  await assert.rejects(
    () => createInventoryMovement({
      productoId: 5,
      tipoMovimiento: "OTRO",
      cantidad: 1,
    }, 2),
    /tipo de movimiento válido/i,
  );

  await assert.rejects(
    () => createInventoryMovement({
      productoId: 5,
      tipoMovimiento: "SALIDA",
      cantidad: 1,
      motivo: "   ",
    }, 2),
    /motivo de la salida/i,
  );
});

test("impide una salida mayor al stock", async () => {
  await assert.rejects(
    () => createInventoryMovement({
      productoId: 5,
      tipoMovimiento: "SALIDA",
      cantidad: 11,
      motivo: "Producto dañado",
    }, 2),
    /supera la existencia disponible/i,
  );
  assert.equal(state.productUpdate, null);
});

test("una entrada actualiza stock y costo promedio ponderado", async () => {
  const result = await createInventoryMovement({
    productoId: 5,
    tipoMovimiento: "ENTRADA",
    cantidad: 10,
    costo: 4,
  }, 2);

  assert.equal(Number(state.productUpdate.stockActual), 20);
  assert.equal(Number(state.productUpdate.costoPromedio), 3);
  assert.equal(state.movementData.tipo, "COMPRA");
  assert.equal(result.cantidad, 10);
  assert.equal(result.saldoPosterior, 20);
  assert.equal(result.costo, 4);
});

test("una salida descuenta stock y normaliza su motivo", async () => {
  const result = await createInventoryMovement({
    productoId: 5,
    tipoMovimiento: "SALIDA",
    cantidad: 3,
    motivo: "  Producto   dañado ",
  }, 2);

  assert.equal(Number(state.productUpdate.stockActual), 7);
  assert.equal(Number(state.productUpdate.costoPromedio), 2);
  assert.equal(state.movementData.tipo, "AJUSTE_NEGATIVO");
  assert.equal(state.movementData.motivo, "Producto dañado");
  assert.equal(result.saldoPosterior, 7);
});

test("rechaza filtros de producto inválidos al listar", async () => {
  await assert.rejects(
    () => listInventoryMovements("abc"),
    /producto no es válido/i,
  );
});

test("un conteo físico ajusta a lo contado contra la existencia del momento", async () => {
  // El sistema tiene 10; se contaron 7: sale un ajuste negativo de 3.
  const result = await createInventoryMovement({
    productoId: 5,
    tipoMovimiento: "CONTEO",
    cantidad: 7,
  }, 2);

  assert.equal(Number(state.product.stockActual), 7);
  assert.equal(state.movementData.tipo, "AJUSTE_NEGATIVO");
  assert.equal(Number(state.movementData.cantidad), 3);
  assert.match(state.movementData.motivo, /Conteo físico: contado 7, sistema tenía 10/);
  assert.equal(result.saldoPosterior, 7);
});

test("un conteo mayor a la existencia suma la diferencia y acepta contar cero", async () => {
  await createInventoryMovement({ productoId: 5, tipoMovimiento: "CONTEO", cantidad: 12 }, 2);
  assert.equal(Number(state.product.stockActual), 12);
  assert.equal(state.movementData.tipo, "AJUSTE_POSITIVO");
  assert.equal(Number(state.movementData.cantidad), 2);

  await createInventoryMovement({ productoId: 5, tipoMovimiento: "CONTEO", cantidad: 0 }, 2);
  assert.equal(Number(state.product.stockActual), 0);
});

test("un conteo igual al sistema no registra nada", async () => {
  await assert.rejects(
    () => createInventoryMovement({ productoId: 5, tipoMovimiento: "CONTEO", cantidad: 10 }, 2),
    /coincide con el sistema/,
  );
  assert.equal(state.movementCreates, 0);
});
