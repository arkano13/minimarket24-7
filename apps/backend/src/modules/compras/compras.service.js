import { Prisma } from "@prisma/client";
import { bloquearProducto } from "../../lib/bloqueo-producto.js";
import { recortarLotesAExistencia } from "../../lib/lotes.js";
import {
  buscarResultadoOperacion,
  claveOperacion,
  completarOperacion,
  esConflictoIdempotente,
  reservarOperacion,
} from "../../lib/operacion-idempotente.js";
import { prisma } from "../../lib/prisma.js";
import { AppError } from "../../utils/AppError.js";
import { registrarBitacora } from "../bitacora/bitacora.service.js";

// ISV de Honduras: 15 % general y 18 % bebidas alcohólicas y tabaco.
const ISV_VALIDOS = new Set([0, 15, 18]);

function isvValue(value) {
  if (value === undefined || value === null || value === "") return 0;
  const isv = Number(value);
  if (!ISV_VALIDOS.has(isv)) {
    throw new AppError("El impuesto debe ser 0, 15 o 18 %.", 400);
  }
  return isv;
}

const PURCHASE_INCLUDE = {
  proveedor: {
    select: {
      id: true,
      nombre: true,
    },
  },

  usuario: {
    select: {
      id: true,
      nombre: true,
    },
  },

  detalles: {
    orderBy: {
      id: "asc",
    },
  },
};

function positiveInteger(value, field) {
  const number = Number(value);

  if (!Number.isInteger(number) || number <= 0) {
    throw new AppError(
      `${field} no es válido.`,
      400,
    );
  }

  return number;
}

function positiveDecimal(value, field) {
  const number = Number(value);

  if (!Number.isFinite(number) || number <= 0) {
    throw new AppError(
      `${field} debe ser mayor que cero.`,
      400,
    );
  }

  return new Prisma.Decimal(String(number));
}

function optionalText(value, field, maxLength) {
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
      `${field} no puede superar ${maxLength} caracteres.`,
      400,
    );
  }

  return text || null;
}

function serializePurchase(purchase) {
  return {
    id: purchase.id,

    proveedor: {
      id: purchase.proveedorId,
      nombre: purchase.proveedorNombre,
    },

    usuario: purchase.usuario,
    numeroDocumento: purchase.numeroDocumento,
    notas: purchase.notas,
    total: Number(purchase.total),
    estado: purchase.estado,
    creadoEn: purchase.creadoEn,
    anuladaEn: purchase.anuladaEn,

    productos: purchase.detalles?.map((detail) => ({
      id: detail.id,
      productoId: detail.productoId,
      presentacionId: detail.presentacionId,
      nombre: detail.productoNombre,
      presentacion: detail.presentacionNombre,
      cantidad: Number(detail.cantidad),
      factorInventario: Number(
        detail.factorInventario,
      ),
      cantidadInventario: Number(
        detail.cantidadInventario,
      ),
      costo: Number(detail.costoPresentacion),
      costoInventario: Number(
        detail.costoUnitarioInventario,
      ),
      isv: detail.isvPorcentaje ?? 0,
      isvMonto: Number(detail.isvMonto ?? 0),
      subtotal: Number(detail.subtotal),
    })),

    // Desglose del impuesto; total ya lo incluye.
    ...(() => {
      const detalles = purchase.detalles ?? [];
      const isvDe = (tasa) => detalles
        .filter((detail) => detail.isvPorcentaje === tasa)
        .reduce((suma, detail) => suma + Number(detail.isvMonto ?? 0), 0);
      const isv15 = Math.round(isvDe(15) * 100) / 100;
      const isv18 = Math.round(isvDe(18) * 100) / 100;
      return {
        isv15,
        isv18,
        subtotalSinIsv: Math.round((Number(purchase.total) - isv15 - isv18) * 100) / 100,
      };
    })(),
  };
}

export async function searchPurchaseSuppliers(
  search = "",
) {
  const term =
    typeof search === "string"
      ? search.trim()
      : "";

  return prisma.proveedor.findMany({
    where: {
      activo: true,

      ...(term
        ? {
            OR: [
              {
                nombre: {
                  contains: term,
                  mode: "insensitive",
                },
              },

              {
                contacto: {
                  contains: term,
                  mode: "insensitive",
                },
              },

              {
                telefono: {
                  contains: term,
                },
              },
            ],
          }
        : {}),
    },

    select: {
      id: true,
      nombre: true,
      contacto: true,
      telefono: true,
    },

    orderBy: {
      nombre: "asc",
    },

    take: 100,
  });
}

export async function searchPurchaseProducts(
  search = "",
) {
  const term =
    typeof search === "string"
      ? search.trim()
      : "";

  if (!term) {
    return [];
  }

  const presentations =
    await prisma.presentacionProducto.findMany({
      where: {
        activo: true,

        // Un compuesto no tiene existencia propia (descuenta de sus
        // componentes), así que no se compra: se compran sus componentes.
        producto: {
          activo: true,
          controlaInventario: true,
          esCompuesto: false,
        },

        OR: [
          {
            producto: {
              nombre: {
                contains: term,
                mode: "insensitive",
              },
            },
          },

          {
            producto: {
              sku: {
                contains: term,
                mode: "insensitive",
              },
            },
          },

          {
            codigosBarra: {
              some: {
                activo: true,

                codigo: {
                  contains: term,
                },
              },
            },
          },
        ],
      },

      include: {
        producto: {
          select: {
            id: true,
            nombre: true,
            sku: true,
            stockActual: true,
            costoPromedio: true,
            unidadInventario: true,
            isvCompra: true,
          },
        },

        codigosBarra: {
          where: {
            activo: true,
          },

          orderBy: {
            principal: "desc",
          },
        },
      },

      orderBy: [
        {
          producto: {
            nombre: "asc",
          },
        },

        {
          id: "asc",
        },
      ],

      take: 40,
    });

  return presentations.map((presentation) => {
    const factor = Number(
      presentation.factorInventario,
    );

    return {
      presentacionId: presentation.id,
      productoId: presentation.producto.id,
      nombre: presentation.producto.nombre,
      sku: presentation.producto.sku,
      presentacion: presentation.nombre,
      esPrincipal: presentation.esPrincipal,
      tipoVenta: presentation.tipo,
      factorInventario: factor,

      stock:
        Number(
          presentation.producto.stockActual,
        ) / factor,

      // El costo promedio ya incluye el ISV de la última compra: se
      // sugiere sin impuesto, porque el impuesto se elige aparte.
      costoSugerido:
        (Number(
          presentation.producto.costoPromedio,
        ) * factor) /
        (1 + (presentation.producto.isvCompra ?? 0) / 100),

      isv: presentation.producto.isvCompra ?? 0,

      codigoBarra:
        presentation.codigosBarra[0]?.codigo ??
        null,
    };
  });
}

export async function listPurchases(
  search = "",
  proveedorIdInput = null,
  summary = false,
) {
  const term =
    typeof search === "string"
      ? search.trim()
      : "";

  const proveedorId = proveedorIdInput
    ? Number(proveedorIdInput)
    : null;

  const purchases = await prisma.compra.findMany({
    where: proveedorId
      ? {
          proveedorId,
        }
      : term
      ? {
          OR: [
            {
              proveedorNombre: {
                contains: term,
                mode: "insensitive",
              },
            },

            {
              numeroDocumento: {
                contains: term,
                mode: "insensitive",
              },
            },
          ],
        }
      : undefined,

    include: summary ? { usuario: PURCHASE_INCLUDE.usuario } : PURCHASE_INCLUDE,

    orderBy: {
      creadoEn: "desc",
    },

    take: 100,
  });

  return purchases.map(serializePurchase);
}

export async function getPurchase(
  purchaseIdInput,
) {
  const purchaseId = positiveInteger(
    purchaseIdInput,
    "La compra",
  );

  const purchase = await prisma.compra.findUnique({
    where: {
      id: purchaseId,
    },

    include: PURCHASE_INCLUDE,
  });

  if (!purchase) {
    throw new AppError(
      "La compra no existe.",
      404,
    );
  }

  return serializePurchase(purchase);
}

export async function createPurchase(
  data,
  userId,
) {
  const operationKey = claveOperacion(data?.claveOperacion);
  const previous = await buscarResultadoOperacion(
    prisma,
    userId,
    "REGISTRAR_COMPRA",
    operationKey,
  );

  if (previous.encontrado) {
    return previous.resultado;
  }

  const supplierId = positiveInteger(
    data.proveedorId,
    "El proveedor",
  );

  const documentNumber = optionalText(
    data.numeroDocumento,
    "El número de documento",
    100,
  );

  const notes = optionalText(
    data.notas,
    "Las notas",
    250,
  );

  if (
    !Array.isArray(data.productos) ||
    data.productos.length === 0
  ) {
    throw new AppError(
      "Agrega al menos un producto a la compra.",
      400,
    );
  }

  if (data.productos.length > 100) {
    throw new AppError(
      "La compra no puede superar 100 productos.",
      400,
    );
  }

  const items = new Map();

  for (const item of data.productos) {
    const presentationId = positiveInteger(
      item.presentacionId,
      "La presentación",
    );

    if (items.has(presentationId)) {
      throw new AppError(
        "El mismo producto aparece más de una vez.",
        400,
      );
    }

    const cantidad = positiveDecimal(item.cantidad, "La cantidad");
    // Preserve the entered total: dividing and then rounding the unit cost
    // must not change the invoice amount (e.g. 100 / 300).
    const costoTotal = item.costoTotal === undefined
      ? cantidad.mul(positiveDecimal(item.costo, "El costo"))
      : positiveDecimal(item.costoTotal, "El costo total");
    if (item.costoTotal !== undefined && costoTotal.decimalPlaces() > 2) {
      throw new AppError("El costo total admite hasta 2 decimales.", 400);
    }
    items.set(presentationId, {
      cantidad,
      costo: costoTotal.div(cantidad),
      costoTotal,
      isv: isvValue(item.isv),
    });
  }

  try {
    return await prisma.$transaction(
      async (transaction) => {
      const operation = await reservarOperacion(
        transaction,
        userId,
        "REGISTRAR_COMPRA",
        operationKey,
      );
      const supplier =
        await transaction.proveedor.findFirst({
          where: {
            id: supplierId,
            activo: true,
          },

          select: {
            id: true,
            nombre: true,
          },
        });

      if (!supplier) {
        throw new AppError(
          "El proveedor no existe o está inactivo.",
          404,
        );
      }

      const presentationIds = [
        ...items.keys(),
      ];

      const presentations =
        await transaction.presentacionProducto.findMany(
          {
            where: {
              id: {
                in: presentationIds,
              },

              activo: true,

              producto: {
                activo: true,
                controlaInventario: true,
                esCompuesto: false,
              },
            },

            include: {
              producto: true,
            },
          },
        );

      if (
        presentations.length !==
        presentationIds.length
      ) {
        throw new AppError(
          "Uno de los productos ya no está disponible.",
          400,
        );
      }

      const details = [];
      const incomingByProduct = new Map();
      let total = new Prisma.Decimal(0);

      for (const presentation of presentations) {
        const item = items.get(
          presentation.id,
        );

        const factor = new Prisma.Decimal(
          presentation.factorInventario,
        );

        const inventoryQuantity =
          item.cantidad.mul(factor);

        // El ISV se suma al costo: el lote, el costo promedio y la ganancia
        // usan el costo con impuesto. costoPresentacion queda sin impuesto.
        const isvMonto = item.costoTotal
          .mul(item.isv)
          .div(100)
          .toDecimalPlaces(2);

        const incomingValue = item.costoTotal.add(isvMonto);

        const inventoryUnitCost = incomingValue
          .div(inventoryQuantity)
          .toDecimalPlaces(4);

        const subtotal =
          incomingValue.toDecimalPlaces(2);

        const currentIncoming =
          incomingByProduct.get(
            presentation.productoId,
          );

        incomingByProduct.set(
          presentation.productoId,
          {
            producto: presentation.producto,

            cantidad: currentIncoming
              ? currentIncoming.cantidad.add(
                  inventoryQuantity,
                )
              : inventoryQuantity,

            valor: currentIncoming
              ? currentIncoming.valor.add(
                  incomingValue,
                )
              : incomingValue,

            isv: item.isv,
          },
        );

        details.push({
          productoId: presentation.productoId,
          presentacionId: presentation.id,
          productoNombre:
            presentation.producto.nombre,
          presentacionNombre:
            presentation.nombre,
          cantidad: item.cantidad,
          factorInventario: factor,
          cantidadInventario:
            inventoryQuantity,
          costoPresentacion: item.costo.toDecimalPlaces(4),
          costoUnitarioInventario:
            inventoryUnitCost,
          isvPorcentaje: item.isv,
          isvMonto,
          subtotal,
        });

        total = total.add(subtotal);
      }

      const purchase =
        await transaction.compra.create({
          data: {
            proveedorId: supplierId,
            usuarioId: userId,
            proveedorNombre: supplier.nombre,
            numeroDocumento: documentNumber,
             notas: notes,  
            total,

            detalles: {
              create: details,
            },
          },

          include: PURCHASE_INCLUDE,
        });

      const movements = [];
      for (
        const [
          productId,
          incoming,
        ] of incomingByProduct.entries()
      ) {
        // Valores frescos y bloqueados: entre la lectura inicial y aquí
        // pudo haber ventas que no se deben perder.
        const fresh = await bloquearProducto(
          transaction,
          productId,
        );

        const currentStock =
          new Prisma.Decimal(
            fresh.stockActual,
          );

        const currentCost =
          new Prisma.Decimal(
            fresh.costoPromedio,
          );

        const newStock = currentStock.add(
          incoming.cantidad,
        );

        const currentValue =
          currentStock.mul(currentCost);

        const newAverageCost = currentValue
          .add(incoming.valor)
          .div(newStock)
          .toDecimalPlaces(4);

        const updatedProduct =
          await transaction.producto.update({
            where: {
              id: productId,
            },

            data: {
              stockActual: newStock,
              costoPromedio: newAverageCost,
              isvCompra: incoming.isv,
            },

            select: {
              stockActual: true,
              costoPromedio: true,
            },
          });

        // PEPS: cada compra crea su propio lote con su propio costo, para
        // que las ventas puedan descontar del más viejo primero en vez de
        // usar el promedio. No aplica a productos compuestos (no se
        // compran directamente, no tienen stock propio).
        if (!incoming.producto.esCompuesto) {
          await transaction.loteInventario.create({
            data: {
              productoId: productId,
              compraId: purchase.id,
              cantidadInicial: incoming.cantidad,
              cantidadRestante: incoming.cantidad,
              costoUnitario: incoming.valor
                .div(incoming.cantidad)
                .toDecimalPlaces(4),
            },
          });
        }

        movements.push({
              productoId: productId,
              usuarioId: userId,
              compraId: purchase.id,
              tipo: "COMPRA",
              cantidad: incoming.cantidad,
              saldoPosterior:
                updatedProduct.stockActual,
              costoUnitario:
                updatedProduct.costoPromedio,
              motivo:
                `Compra #${purchase.id} a ` +
                `${supplier.nombre}.`,
        });
      }

      await transaction.movimientoInventario.createMany({ data: movements });

      const result = serializePurchase(purchase);
      await completarOperacion(transaction, operation, result);
      return result;
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
  } catch (error) {
    if (operationKey && esConflictoIdempotente(error)) {
      const concurrent = await buscarResultadoOperacion(
        prisma,
        userId,
        "REGISTRAR_COMPRA",
        operationKey,
      );

      if (concurrent.encontrado) {
        return concurrent.resultado;
      }
    }

    throw error;
  }
}

export async function cancelPurchase(purchaseIdInput, userId) {
  const purchaseId = positiveInteger(
    purchaseIdInput,
    "La compra",
  );

  const resultado = await prisma.$transaction(
    async (transaction) => {
      await transaction.$queryRaw`
        SELECT id FROM compras WHERE id = ${purchaseId} FOR UPDATE
      `;

      const purchase = await transaction.compra.findUnique({
        where: {
          id: purchaseId,
        },

        include: {
          detalles: true,
        },
      });

      if (!purchase) {
        throw new AppError(
          "La compra no existe.",
          404,
        );
      }

      if (purchase.estado === "ANULADA") {
        throw new AppError(
          "La compra ya está anulada.",
          400,
        );
      }

      // Elimina los lotes PEPS que había creado esta compra (la
      // validación de abajo ya garantiza que no se vendió nada de por
      // medio, así que no queda nada suelto).
      await transaction.loteInventario.deleteMany({
        where: {
          compraId: purchase.id,
        },
      });

      const restoreByProduct = new Map();

      for (const detail of purchase.detalles) {
        const current = restoreByProduct.get(
          detail.productoId,
        );

        restoreByProduct.set(
          detail.productoId,

          current
            ? current.add(detail.cantidadInventario)
            : detail.cantidadInventario,
        );
      }

      for (const [
        productId,
        quantity,
      ] of restoreByProduct.entries()) {
        const product =
          await transaction.producto.findUnique({
            where: {
              id: productId,
            },

            select: {
              nombre: true,
              stockActual: true,
            },
          });

        if (quantity.greaterThan(product.stockActual)) {
          throw new AppError(
            `No se puede anular: parte del inventario de ${product.nombre} ya se vendió.`,
            400,
          );
        }

        const updatedProduct =
          await transaction.producto.update({
            where: {
              id: productId,
            },

            data: {
              stockActual: {
                decrement: quantity,
              },
            },

            select: {
              stockActual: true,
              costoPromedio: true,
            },
          });

        // Si de esta compra ya se había vendido algo, sus lotes se
        // borraron igual: se alinean los demás con la nueva existencia.
        await recortarLotesAExistencia(transaction, productId);

        await transaction.movimientoInventario.create({
          data: {
            productoId: productId,
            usuarioId: userId,
            compraId: purchase.id,
            tipo: "ANULACION_COMPRA",
            cantidad: quantity.negated(),
            saldoPosterior:
              updatedProduct.stockActual,
            costoUnitario:
              updatedProduct.costoPromedio,
            motivo: `Anulación de compra #${purchase.id}.`,
          },
        });
      }

      const canceledPurchase =
        await transaction.compra.update({
          where: {
            id: purchaseId,
          },

          data: {
            estado: "ANULADA",
            anuladaEn: new Date(),
          },

          include: PURCHASE_INCLUDE,
        });

      return canceledPurchase;
    },
  );

  await registrarBitacora({
    usuarioId: userId,
    accion: "ANULAR_COMPRA",
    entidad: "Compra",
    entidadId: resultado.id,
    detalle: {
      total: Number(resultado.total),
    },
  });

  return serializePurchase(resultado);
}
