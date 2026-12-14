// IDs anónimos (@lid) que WhatsApp usa para el número autorizado. Se
// aprenden cuando un mensaje trae a la vez el @lid y el número real, y se
// guardan en el volumen para reconocerlos aunque luego llegue solo el @lid.
import { guardarJson, leerJson } from "../../lib/archivo-json.js";

export function crearJidsAutorizados({ archivo, logger = console } = {}) {
  let conocidos = null;

  async function cargar() {
    if (!conocidos) conocidos = new Set(archivo ? (await leerJson(archivo, [])) : []);
    return conocidos;
  }

  return {
    async tiene(jid) {
      return Boolean(jid) && (await cargar()).has(jid);
    },
    async agregar(jid) {
      const lista = await cargar();
      if (!jid || lista.has(jid)) return;
      lista.add(jid);
      if (archivo) {
        await guardarJson(archivo, [...lista])
          .catch((error) => logger.error("No se guardó el ID del número autorizado:", error.message));
      }
    },
  };
}
