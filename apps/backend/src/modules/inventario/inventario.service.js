import { Prisma } from "@prisma/client";

import { bloquearProducto } from "../../lib/bloqueo-producto.js";
import {
  buscarResultadoOperacion,
  claveOperacion,
  completarOperacion,
  esConflictoIdempotente,
  reservarOperacion,
} from "../../lib/operacion-idempotente.js";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { recortarLotesAExistencia } from "../../lib/lotes.js";

const MOVEMENT_TYPES = {
  ENTRADA: {
    databaseType: "COMPRA",
    direction: 1,
    defaultReason: "Entrada de inventario.",
  },

  SALIDA: {
    databaseType: "AJUSTE_NEGATIVO",
    direction: -1,
    defaultReason: null,
  },

  // Conteo físico: se escribe cuánto hay contado y el servidor calcula la
  // diferencia contra la existencia de ESE momento (con el producto
  // bloqueado), en vez de que la persona reste a mano con un número que
  // ya pudo cambiar por las ventas.
  CONTEO: {
    databaseType: null,
    direction: 0,
    defaultReason: null,
  },
};

function countedValue(value) {
  const number = Number(value);

  if (
    value === undefined || value === null || value === "" ||
    !Number.isFinite(number) || number < 0 || number > 1_000_000
  ) {
    throw new AppError("Escribe la cantidad contada (puede ser 0).", 400);
  }

  return new Prisma.Decimal(String(number));
}

function positiveInteger(value, field) {
  const number = Number(value);

  if (
    !Number.isInteger(number) ||
    number <= 0
  ) {
    throw new AppError(
      `${field} no es válido.`,
      400,
    );
  }

  return number;
}

function decimalValue(
  value,
  field,
  { required = true } = {},
) {
  if (
    !required &&
    (
      value === undefined ||
      value === null ||
      value === ""
    )
  ) {
    return null;
  }

  const number = Number(value);

  if (
    !Number.isFinite(number) ||
    number <= 0
  ) {
    throw new AppError(
      `${field} debe ser mayor que cero.`,
      400,
    );
  }

  return new Prisma.Decimal(
    String(number),
  );
}

function optionalText(value, maxLength) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return null;
  }

  const text = String(value)
    .trim()
    .replace(/\s+/g, " ");

  if (text.length > maxLength) {
    throw new AppError(
      `El motivo no puede superar ${maxLength} caracteres.`,
      400,
    );
  }

  return text || null;
}

function getPrincipalPresentation(product) {
  return (
    product.presentaciones.find(
      (presentation) =>
        presentation.esPrincipal,
    ) ??
    product.presentaciones[0] ??
    null
  );
}

function serializeMovement(movement) {
  const presentation =
    getPrincipalPresentation(
      movement.producto,
    );

  const factor = presentation
    ? Number(
        presentation.factorInventario,
      )
    : 1;

  return {
    id: movement.id,
    tipo: movement.tipo,

    cantidad:
      Number(movement.cantidad) /
      factor,

    saldoPosterior:
      Number(movement.saldoPosterior) /
      factor,

    costo: movement.costoUnitario
      ? Number(movement.costoUnitario) *
        factor
      : null,

    motivo: movement.motivo,
    creadoEn: movement.creadoEn,

    producto: {
      id: movement.producto.id,
      nombre: movement.producto.nombre,

      presentacion:
        presentation?.nombre ??
        "Unidad",

      tipoVenta:
        presentation?.tipo ??
        "UNIDAD",
    },

    usuario: movement.usuario
      ? {
          id: movement.usuario.id,
          nombre:
            movement.usuario.nombre,
        }
      : null,
  };
}

const MOVEMENT_INCLUDE = {
  producto: {
    include: {
      presentaciones: {
        where: {
          activo: true,
        },

        orderBy: {
          id: "asc",
        },
      },
    },
  },

  usuario: {
    select: {
      id: true,
      nombre: true,
    },
  },
};

export async function listInventoryMovements(
  productIdInput,
  pageInput,
  perPageInput,
) {
  const productId =
    productIdInput === undefined ||
    productIdInput === null ||
    productIdInput === ""
      ? null
      : positiveInteger(
          productIdInput,
          "El producto",
        );

  const page = Math.max(1, Number(pageInput) || 1);
  const perPage = Math.min(
    100,
    Math.max(1, Number(perPageInput) || 25),
  );

  const where = productId
    ? { productoId: productId }
    : undefined;

  const [movements, total] = await Promise.all([
    prisma.movimientoInventario.findMany({
      where,
      include: MOVEMENT_INCLUDE,
      orderBy: { creadoEn: "desc" },
      skip: (page - 1) * perPage,
      take: perPage,
    }),

    prisma.movimientoInventario.count({ where }),
  ]);

  return {
    total,
    page,
    perPage,
    movimientos: movements.map(serializeMovement),
  };
}

export async function createInventoryMovement(
  data,
  userId,
) {
  const operationKey = claveOperacion(data?.claveOperacion);
  const previous = await buscarResultadoOperacion(
    prisma,
    userId,
    "MOVIMIENTO_INVENTARIO",
    operationKey,
  );

  if (previous.encontrado) {
    return previous.resultado;
  }

  const productId = positiveInteger(
    data.productoId,
    "El producto",
  );

  let movementType =
    MOVEMENT_TYPES[
      data.tipoMovimiento
    ];

  if (!movementType) {
    throw new AppError(
      "Selecciona un tipo de movimiento válido.",
      400,
    );
  }

  const isCount = data.tipoMovimiento === "CONTEO";

  const visibleQuantity = isCount
    ? countedValue(data.cantidad)
    : decimalValue(
        data.cantidad,
        "La cantidad",
      );

  const visibleCost =
    data.tipoMovimiento === "ENTRADA"
      ? decimalValue(
          data.costo,
          "El costo",
          {
            required: false,
          },
        )
      : null;

  const reason = optionalText(
    data.motivo,
    250,
  );

  if (
    data.tipoMovimiento === "SALIDA" &&
    !reason
  ) {
    throw new AppError(
      "Escribe el motivo de la salida.",
      400,
    );
  }

  try {
    return await prisma.$transaction(
      async (transaction) => {
      const operation = await reservarOperacion(
        transaction,
        userId,
        "MOVIMIENTO_INVENTARIO",
        operationKey,
      );
      await bloquearProducto(transaction, productId);

      const product =
        await transaction.producto.findFirst({
          where: {
            id: productId,
            activo: true,
            controlaInventario: true,
          },

          include: {
            presentaciones: {
              where: {
                activo: true,
              },

              orderBy: {
                id: "asc",
              },
            },
          },
        });

      if (!product) {
        throw new AppError(
          "El producto seleccionado no existe.",
          404,
        );
      }

      const presentation =
        getPrincipalPresentation(product);

      if (!presentation) {
        throw new AppError(
          "El producto no tiene una presentación principal.",
          400,
        );
      }

      const factor =
        new Prisma.Decimal(
          presentation.factorInventario,
        );

      const currentStock =
        new Prisma.Decimal(
          product.stockActual,
        );

      let internalQuantity =
        visibleQuantity.mul(factor);

      let countReason = null;

      if (isCount) {
        const difference = internalQuantity.sub(currentStock);

        if (difference.isZero()) {
          throw new AppError(
            `El conteo coincide con el sistema (${currentStock.div(factor).toString()}). No hay nada que ajustar.`,
            400,
          );
        }

        movementType = difference.greaterThan(0)
          ? { databaseType: "AJUSTE_POSITIVO", direction: 1 }
          : { databaseType: "AJUSTE_NEGATIVO", direction: -1 };

        countReason =
          `Conteo físico: contado ${visibleQuantity.toString()}, ` +
          `sistema tenía ${currentStock.div(factor).toDecimalPlaces(3).toString()}.`;

        internalQuantity = difference.abs();
      }

      if (
        movementType.direction < 0 &&
        internalQuantity.greaterThan(
          currentStock,
        )
      ) {
        throw new AppError(
          "La salida supera la existencia disponible.",
          400,
        );
      }

      const newStock =
        movementType.direction > 0
          ? currentStock.add(
              internalQuantity,
            )
          : currentStock.sub(
              internalQuantity,
            );

      let movementCost =
        new Prisma.Decimal(
          product.costoPromedio,
        );

      let newAverageCost = movementCost;

      if (visibleCost) {
        movementCost =
          visibleCost.div(factor);

        const previousValue =
          currentStock.mul(
            product.costoPromedio,
          );

        const entryValue =
          internalQuantity.mul(
            movementCost,
          );

        newAverageCost =
          newStock.greaterThan(0)
            ? previousValue
                .add(entryValue)
                .div(newStock)
            : movementCost;
      }

      await transaction.producto.update({
        where: {
          id: productId,
        },

        data: {
          stockActual: newStock,
          costoPromedio:
            newAverageCost,
        },
      });

      // Una salida o un conteo a la baja también saca unidades de los
      // lotes más viejos, para que el costo de las ventas siguientes sea
      // el de lo que realmente queda.
      await recortarLotesAExistencia(transaction, productId);

      const movement =
        await transaction
          .movimientoInventario
          .create({
            data: {
              productoId: productId,
              usuarioId: userId,

              tipo:
                movementType.databaseType,

              cantidad:
                internalQuantity,

              saldoPosterior:
                newStock,

              costoUnitario:
                movementCost,

              motivo:
                countReason
                  ? [countReason, reason].filter(Boolean).join(" ")
                  : reason ??
                    movementType.defaultReason,
            },

            include:
              MOVEMENT_INCLUDE,
          });

      const result = serializeMovement(movement);
      await completarOperacion(transaction, operation, result);
      return result;
      },
    );
  } catch (error) {
    if (operationKey && esConflictoIdempotente(error)) {
      const concurrent = await buscarResultadoOperacion(
        prisma,
        userId,
        "MOVIMIENTO_INVENTARIO",
        operationKey,
      );

      if (concurrent.encontrado) {
        return concurrent.resultado;
      }
    }

    throw error;
  }
}
