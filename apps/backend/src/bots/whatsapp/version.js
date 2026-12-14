// Versión de WhatsApp Web que anuncia el bot.
//
// fetchLatestWaWebVersion() NO falla cuando no puede leer la versión real:
// devuelve en silencio la versión que trae Baileys (vieja) con isLatest=false.
// Con esa versión WhatsApp rechaza la conexión (405) y la sesión termina
// cerrada (401). Aquí solo se usa una versión leída de verdad; si la lectura
// falla, se reutiliza la última buena guardada en el volumen.
import { guardarJson, leerJson } from "../../lib/archivo-json.js";

// Última versión real vista en producción (diciembre 2026), por si nunca se
// pudo leer ni guardar una.
export const VERSION_RESPALDO = [2, 3000, 1056670190];

// WhatsApp limita las consultas (429 "Too Many Requests") si se pide la
// versión en cada reconexión: una versión leída hace menos de 6 horas se
// reutiliza sin consultar.
const VIGENCIA_MS = 6 * 60 * 60 * 1000;

export function crearObtenerVersion({ fetchLatest, archivo, logger = console, ahora = () => Date.now() }) {
  return async function obtenerVersion() {
    const reciente = await leerJson(archivo);
    if (Array.isArray(reciente?.version) && ahora() - Date.parse(reciente.fecha) < VIGENCIA_MS) {
      return reciente.version;
    }

    let resultado = null;
    try {
      resultado = await fetchLatest();
    } catch (error) {
      logger.error("No se pudo consultar la versión de WhatsApp Web:", error.message);
    }

    if (resultado?.isLatest && Array.isArray(resultado.version)) {
      await guardarJson(archivo, { version: resultado.version, fecha: new Date(ahora()).toISOString() })
        .catch((error) => logger.error("No se guardó la versión de WhatsApp Web:", error.message));
      logger.log(`Usando WhatsApp Web versión ${resultado.version.join(".")}`);
      return resultado.version;
    }

    const version = Array.isArray(reciente?.version) ? reciente.version : VERSION_RESPALDO;
    logger.error(
      `No se obtuvo la versión actual de WhatsApp Web (${resultado?.error?.message ?? "sin respuesta"}); ` +
      `se usa la última buena ${version.join(".")}.`,
    );
    return version;
  };
}
