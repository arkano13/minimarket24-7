// Mantiene los lotes de compra (PEPS) alineados con la existencia real.
//
// Las ventas descuentan de los lotes, pero los ajustes de inventario
// (salidas, conteos, inventario móvil, edición de existencia) solo cambian
// productos.stock_actual. Si los lotes quedan con más unidades que la
// existencia, las ventas siguientes toman costos de unidades que ya no
// existen (caso Zambo Ceviche). Aquí se recortan los lotes MÁS VIEJOS hasta
// que su suma sea igual a la existencia: es lo mismo que haría una venta.
// Nunca agrega unidades: si los lotes suman menos, el resto se costea con
// el costo promedio, como ya hace la venta.
import { Prisma } from "@prisma/client";

export async function recortarLotesAExistencia(db, productoId = null) {
  const filtro = productoId === null
    ? Prisma.empty
    : Prisma.sql`AND l.producto_id = ${Number(productoId)}`;

  return db.$executeRaw`
    WITH l AS (
      SELECT l.id,
             l.cantidad_restante AS restante,
             p.stock_actual AS existencia,
             COALESCE(SUM(l.cantidad_restante) OVER (
               PARTITION BY l.producto_id
               ORDER BY l.creado_en DESC, l.id DESC
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
             ), 0) AS mas_nuevos
      FROM lotes_inventario l
      JOIN productos p ON p.id = l.producto_id
      WHERE l.cantidad_restante > 0 ${filtro}
    )
    UPDATE lotes_inventario t
    SET cantidad_restante = GREATEST(0, LEAST(l.restante, l.existencia - l.mas_nuevos))
    FROM l
    WHERE t.id = l.id
      AND GREATEST(0, LEAST(l.restante, l.existencia - l.mas_nuevos)) <> l.restante`;
}
