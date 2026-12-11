import { useEffect, useMemo, useRef, useState } from "react";
import "./InventarioPage.css";
import { newOperationKey } from "../../services/operationKey.js";

import {
  createInventoryMovement,
  listInventoryMovements,
  listProducts,
} from "../../services/api.js";

const EMPTY_FORM = {
  productoId: "",
  tipoMovimiento: "ENTRADA",
  cantidad: "",
  costo: "",
  motivo: "",
};

const MOVEMENT_LABELS = {
  INVENTARIO_INICIAL: "Inventario inicial",
  COMPRA: "Entrada",
  VENTA: "Venta",
  DEVOLUCION_CLIENTE: "Devolución de cliente",
  DEVOLUCION_PROVEEDOR: "Devolución a proveedor",
  AJUSTE_POSITIVO: "Ajuste positivo",
  AJUSTE_NEGATIVO: "Salida",
  CANCELACION_VENTA: "Cancelación de venta",
};

const NEGATIVE_MOVEMENTS = new Set(["VENTA", "DEVOLUCION_PROVEEDOR", "AJUSTE_NEGATIVO"]);

function formatNumber(value) {
  return new Intl.NumberFormat("es-HN", {
    maximumFractionDigits: 3,
  }).format(value);
}

function formatDate(value) {
  return new Intl.DateTimeFormat("es-HN", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function getUnitLabel(product) {
  const type = product?.presentacionPrincipal?.tipo;

  if (type === "PESO") {
    return "libras";
  }

  if (type === "VOLUMEN") {
    return "litros";
  }

  return "unidades";
}

function getSingularUnitLabel(product) {
  const type = product?.presentacionPrincipal?.tipo;

  if (type === "PESO") {
    return "libra";
  }

  if (type === "VOLUMEN") {
    return "litro";
  }

  return "unidad";
}

export function InventarioPage({ token }) {
  const operationKeyRef = useRef(newOperationKey());
  const [products, setProducts] = useState([]);
  const [movements, setMovements] = useState([]);
  const [movementsPage, setMovementsPage] = useState(1);
  const [totalMovements, setTotalMovements] = useState(0);
  const [movementsPerPage, setMovementsPerPage] = useState(25);
  const [form, setForm] = useState(EMPTY_FORM);
  const [productSearch, setProductSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const selectedProduct = useMemo(
    () => products.find((product) => product.id === Number(form.productoId)) ?? null,
    [form.productoId, products],
  );

  const unitLabel = getUnitLabel(selectedProduct);
  const singularUnitLabel = getSingularUnitLabel(selectedProduct);
  const totalMovementsPages = Math.max(1, Math.ceil(totalMovements / movementsPerPage));

  async function loadMovements(targetPage = 1) {
    const result = await listInventoryMovements(token, "", targetPage);

    setMovements(result.movimientos);
    setTotalMovements(result.total);
    setMovementsPerPage(result.perPage);
    setMovementsPage(result.page);
  }

  // Las cajas siguen vendiendo mientras se cuenta: la existencia en
  // pantalla se refresca cada 20 segundos y al volver a la ventana, para no
  // calcular ajustes con un número viejo.
  const productSearchRef = useRef("");
  productSearchRef.current = productSearch;

  useEffect(() => {
    let active = true;

    async function refreshStock() {
      try {
        const result = await listProducts(token, productSearchRef.current, 1, 100);
        if (active) setProducts(result.productos);
      } catch {
        // Sin conexión momentánea: se intenta en el siguiente ciclo.
      }
    }

    const timer = setInterval(refreshStock, 20_000);
    window.addEventListener("focus", refreshStock);

    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", refreshStock);
    };
  }, [token]);

  useEffect(() => {
    async function loadInitialData() {
      try {
        const [productResult] = await Promise.all([
          listProducts(token, "", 1, 100),
          loadMovements(1),
        ]);

        setProducts(productResult.productos);
      } catch (requestError) {
        setError(requestError.message);
      } finally {
        setLoading(false);
      }
    }

    loadInitialData();
  }, [token]);

  function selectMovementType(type) {
    setForm((current) => ({
      ...current,
      tipoMovimiento: type,
      costo:
        type === "ENTRADA" && selectedProduct ? String(selectedProduct.costo ?? "") : "",
      motivo: "",
    }));

    setError("");
    setSuccess("");
  }

  function selectProduct(event) {
    const productId = event.target.value;

    const product = products.find((item) => item.id === Number(productId)) ?? null;

    setForm((current) => ({
      ...current,
      productoId: productId,
      costo:
        current.tipoMovimiento === "ENTRADA" && product ? String(product.costo ?? "") : "",
    }));
  }

  async function handleProductSearch(event) {
    event.preventDefault();
    setError("");

    try {
      const result = await listProducts(token, productSearch, 1, 100);

      setProducts(result.productos);

      setForm((current) => ({ ...current, productoId: "", costo: "" }));
    } catch (requestError) {
      setError(requestError.message);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();

    setError("");
    setSuccess("");
    setSaving(true);

    try {
      const response = await createInventoryMovement(token, {
        ...form,
        claveOperacion: operationKeyRef.current,
      });
      const movement = response?.movimiento;

      const [productResult] = await Promise.all([
        listProducts(token, productSearch, 1, 100),
        loadMovements(1),
      ]);

      setProducts(productResult.productos);
      // Al contar se hacen muchos productos seguidos: se queda en Conteo.
      setForm(form.tipoMovimiento === "CONTEO" ? { ...EMPTY_FORM, tipoMovimiento: "CONTEO" } : EMPTY_FORM);
      operationKeyRef.current = newOperationKey();

      setSuccess(
        form.tipoMovimiento === "CONTEO"
          ? `Conteo guardado. ${movement?.motivo ?? ""} Existencia nueva: ${formatNumber(movement?.saldoPosterior ?? Number(form.cantidad))}.`
          : form.tipoMovimiento === "ENTRADA"
            ? "Entrada registrada correctamente."
            : "Salida registrada correctamente.",
      );
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="workspace-page">
      <header className="workspace-header">
        <div>
          <p className="eyebrow">Existencias</p>

          <h1>Inventario</h1>

          <p>Registra entradas, salidas y conteos físicos sin modificar las ventas.</p>
        </div>
      </header>

      {error ? (
        <p className="form-error page-message" role="alert">
          {error}
        </p>
      ) : null}

      {success ? (
        <p className="form-success page-message" role="status">
          {success}
        </p>
      ) : null}

      <section className="inventory-form-card">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Nuevo movimiento</p>

            <h2>Actualizar existencia</h2>
          </div>

          <p>Elige qué ocurrió y completa la cantidad.</p>
        </div>

        <form className="inventory-form" onSubmit={handleSubmit}>
          <fieldset className="movement-type">
            <legend>¿Qué deseas registrar?</legend>

            <div className="movement-type__options">
              <label className="movement-option movement-option--entry">
                <input
                  checked={form.tipoMovimiento === "ENTRADA"}
                  name="tipoMovimiento"
                  onChange={() => selectMovementType("ENTRADA")}
                  type="radio"
                />

                <span>
                  <strong>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12h14" /></svg>
                    Entrada
                  </strong>

                  <small>Recibí más producto.</small>
                </span>
              </label>

              <label className="movement-option movement-option--exit">
                <input
                  checked={form.tipoMovimiento === "SALIDA"}
                  name="tipoMovimiento"
                  onChange={() => selectMovementType("SALIDA")}
                  type="radio"
                />

                <span>
                  <strong>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h14" /></svg>
                    Salida
                  </strong>

                  <small>Producto perdido, dañado o retirado.</small>
                </span>
              </label>

              <label className="movement-option movement-option--count">
                <input
                  checked={form.tipoMovimiento === "CONTEO"}
                  name="tipoMovimiento"
                  onChange={() => selectMovementType("CONTEO")}
                  type="radio"
                />

                <span>
                  <strong>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 11l3 3 8-8" /><path d="M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9" /></svg>
                    Conteo físico
                  </strong>

                  <small>Escribo cuánto hay contado y el sistema ajusta.</small>
                </span>
              </label>
            </div>
          </fieldset>

          <div className="inventory-product-search">
            <input
              onChange={(event) => setProductSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  handleProductSearch(event);
                }
              }}
              placeholder="Buscar producto por nombre, código o SKU"
              value={productSearch}
            />

            <button className="secondary-button" onClick={handleProductSearch} type="button">
              Buscar
            </button>
          </div>

          <label className="field inventory-form__product">
            <span>Producto *</span>

            <select name="productoId" onChange={selectProduct} required value={form.productoId}>
              <option value="">Selecciona un producto</option>

              {products.map((product) => (
                <option key={product.id} value={product.id}>
                  {product.nombre} · {formatNumber(product.stock)} disponibles
                </option>
              ))}
            </select>
          </label>

          {selectedProduct ? (
            <div className="stock-summary">
              <span>Existencia actual (se actualiza sola)</span>

              <strong>
                {formatNumber(selectedProduct.stock)} {unitLabel}
              </strong>
            </div>
          ) : null}

          <div className="form-row">
            <label className="field">
              <span>
                {form.tipoMovimiento === "CONTEO"
                  ? `Cantidad contada en ${unitLabel} *`
                  : `Cantidad en ${unitLabel} *`}
              </span>

              <input
                min={form.tipoMovimiento === "CONTEO" ? "0" : "0.001"}
                name="cantidad"
                onChange={(event) =>
                  setForm((current) => ({ ...current, cantidad: event.target.value }))
                }
                placeholder="0"
                required
                step="0.001"
                type="number"
                value={form.cantidad}
              />
            </label>

            {form.tipoMovimiento === "ENTRADA" ? (
              <label className="field">
                <span>Costo por {singularUnitLabel}</span>

                <input
                  min="0.01"
                  name="costo"
                  onChange={(event) =>
                    setForm((current) => ({ ...current, costo: event.target.value }))
                  }
                  placeholder="0.00"
                  step="0.01"
                  type="number"
                  value={form.costo}
                />

                <small>Déjalo vacío si el costo no cambió.</small>
              </label>
            ) : form.tipoMovimiento === "CONTEO" ? (
              <label className="field">
                <span>Nota opcional</span>

                <input
                  maxLength="200"
                  name="motivo"
                  onChange={(event) =>
                    setForm((current) => ({ ...current, motivo: event.target.value }))
                  }
                  placeholder="Ejemplo: Conteo del refrigerador"
                  value={form.motivo}
                />

                <small>El sistema calcula la diferencia al guardar, con la existencia de ese momento.</small>
              </label>
            ) : (
              <label className="field">
                <span>Motivo de la salida *</span>

                <input
                  maxLength="250"
                  name="motivo"
                  onChange={(event) =>
                    setForm((current) => ({ ...current, motivo: event.target.value }))
                  }
                  placeholder="Ejemplo: Producto dañado"
                  required
                  value={form.motivo}
                />
              </label>
            )}
          </div>

          {form.tipoMovimiento === "ENTRADA" ? (
            <label className="field inventory-form__reason">
              <span>Nota opcional</span>

              <input
                maxLength="250"
                name="motivo"
                onChange={(event) =>
                  setForm((current) => ({ ...current, motivo: event.target.value }))
                }
                placeholder="Ejemplo: Compra semanal"
                value={form.motivo}
              />
            </label>
          ) : null}

          <div className="form-actions">
            <button
              className={form.tipoMovimiento === "SALIDA" ? "danger-button" : "primary-button"}
              disabled={saving || products.length === 0}
              type="submit"
            >
              {saving
                ? "Guardando..."
                : form.tipoMovimiento === "ENTRADA"
                  ? "Guardar entrada"
                  : form.tipoMovimiento === "CONTEO"
                    ? "Guardar conteo"
                    : "Guardar salida"}
            </button>
          </div>
        </form>
      </section>

      <section className="inventory-history-card">
        <div className="section-heading inventory-history__heading">
          <div>
            <p className="eyebrow">Historial</p>

            <h2>Últimos movimientos</h2>
          </div>

          <p>Se muestran los 100 movimientos más recientes.</p>
        </div>

        {loading ? (
          <p className="empty-state">Cargando inventario...</p>
        ) : movements.length === 0 ? (
          <p className="empty-state">Todavía no hay movimientos de inventario.</p>
        ) : (
          <div className="product-table-wrapper">
            <table className="product-table inventory-table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Producto</th>
                  <th>Movimiento</th>
                  <th>Cantidad</th>
                  <th>Existencia final</th>
                  <th>Usuario</th>
                  <th>Motivo</th>
                </tr>
              </thead>

              <tbody>
                {movements.map((movement) => {
                  const negative = NEGATIVE_MOVEMENTS.has(movement.tipo);

                  return (
                    <tr key={movement.id}>
                      <td>{formatDate(movement.creadoEn)}</td>

                      <td>
                        <strong>{movement.producto.nombre}</strong>

                        <small>{movement.producto.presentacion}</small>
                      </td>

                      <td>
                        <span
                          className={`movement-badge ${
                            negative ? "movement-badge--negative" : "movement-badge--positive"
                          }`}
                        >
                          {MOVEMENT_LABELS[movement.tipo] ?? movement.tipo}
                        </span>
                      </td>

                      <td className={negative ? "quantity-negative" : "quantity-positive"}>
                        {negative ? "−" : "+"}
                        {formatNumber(movement.cantidad)}
                      </td>

                      <td>{formatNumber(movement.saldoPosterior)}</td>

                      <td>{movement.usuario?.nombre ?? "Sistema"}</td>

                      <td>{movement.motivo ?? "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {totalMovementsPages > 1 ? (
          <footer className="inventory-pagination">
            <button
              className="secondary-button"
              disabled={movementsPage <= 1 || loading}
              onClick={() => loadMovements(movementsPage - 1)}
              type="button"
            >
              Anterior
            </button>

            <span>
              Página {movementsPage} de {totalMovementsPages} · {totalMovements} movimientos
            </span>

            <button
              className="secondary-button"
              disabled={movementsPage >= totalMovementsPages || loading}
              onClick={() => loadMovements(movementsPage + 1)}
              type="button"
            >
              Siguiente
            </button>
          </footer>
        ) : null}
      </section>
    </main>
  );
}
