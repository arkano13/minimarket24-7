import "dotenv/config";
import express from "express";
import qrcode from "qrcode";
import makeWASocket, {
  useMultiFileAuthState, downloadMediaMessage, BufferJSON, fetchLatestWaWebVersion, isJidBroadcast,
} from "@whiskeysockets/baileys";
import path from "node:path";
import pino from "pino";
import { crearAlmacenPersistente } from "../lib/whatsapp-message-store.js";
import { archivarSesion, crearCacheReintentos } from "../lib/whatsapp-session.js";
import { createPairingRouter } from "./pairing.routes.js";
import { createWhatsAppConnection } from "./whatsapp/connection.js";
import { createSendQueue } from "./whatsapp/send-queue.js";
import { createAssistantHandler } from "./whatsapp/assistant.js";
import { createGatewayRouter } from "./whatsapp/http.routes.js";
import { crearObtenerVersion } from "./whatsapp/version.js";
import { crearJidsAutorizados } from "./whatsapp/jids-autorizados.js";

// Asistente de WhatsApp apagado (se usa Telegram): el proceso termina sin
// error y, con la política de reinicio "si falla", Railway no lo levanta.
if (process.env.WHATSAPP_DESACTIVADO === "1") {
  console.log("Asistente de WhatsApp desactivado (WHATSAPP_DESACTIVADO=1). No se conecta.");
  process.exit(0);
}

const AUTH_DIR = process.env.WHATSAPP_SESSION_DIR || "./whatsapp-session-asistente";
const NUMERO_AUTORIZADO = process.env.WHATSAPP_NUMERO_AUTORIZADO;
const INFORME_INTERNO_SECRET = process.env.INFORME_INTERNO_SECRET;
const MINIMARKET_API_URL = process.env.MINIMARKET_API_URL;

// Nivel de log de Baileys. "warn" muestra los errores de cifrado ("Bad MAC",
// "No session"...) que antes quedaban ocultos. Para ver más: "info" o "debug".
const LOG_LEVEL = process.env.WHATSAPP_LOG_LEVEL || "warn";

if (!NUMERO_AUTORIZADO) throw new Error("Falta WHATSAPP_NUMERO_AUTORIZADO en el .env");
if (!INFORME_INTERNO_SECRET) throw new Error("Falta INFORME_INTERNO_SECRET en el .env");
if (!MINIMARKET_API_URL) throw new Error("Falta MINIMARKET_API_URL en el .env");

// Últimos mensajes enviados: Baileys los necesita para reenviarlos cuando el
// teléfono que los recibe no logra descifrarlos ("Esperando mensaje").
const mensajesEnviados = await crearAlmacenPersistente(AUTH_DIR, {
  replacer: BufferJSON.replacer, reviver: BufferJSON.reviver,
});
console.log("Carpeta de sesión y reenvíos:", path.resolve(AUTH_DIR));
if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  const relative = path.relative(path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH), path.resolve(AUTH_DIR));
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    console.error("WHATSAPP_SESSION_DIR está fuera del volumen. Las sesiones y reenvíos pueden perderse al redesplegar.");
  }
}
const cacheReintentos = crearCacheReintentos();

async function apartarSesionCerrada() {
  const { movidos, destino } = await archivarSesion(AUTH_DIR);
  console.log(`Sesión cerrada por WhatsApp: ${movidos} archivo(s) apartados en ${destino}. Listo para vincular de nuevo.`);
}

// Misma configuración que el HotelBot (que vincula sin problemas):
// Baileys 7, identidad por defecto y la versión REAL de WhatsApp Web.
const connection = createWhatsAppConnection({
  loadAuth: () => useMultiFileAuthState(AUTH_DIR),
  makeSocket: makeWASocket,
  toQr: value => qrcode.toDataURL(value),
  // Versión real de WhatsApp Web; si no se puede leer, la última buena
  // guardada (nunca la versión vieja que trae Baileys: da 405 y cierra la sesión).
  getVersion: crearObtenerVersion({
    fetchLatest: () => fetchLatestWaWebVersion({}),
    archivo: path.join(path.dirname(path.resolve(AUTH_DIR)), "whatsapp-version.json"),
  }),
  onLoggedOut: apartarSesionCerrada,
  socketOptions: {
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    logger: pino({ level: LOG_LEVEL }),
    getMessage: async key => mensajesEnviados.obtener(key.id),
    msgRetryCounterCache: cacheReintentos,
    // Los estados (historias) de los contactos no le sirven al asistente.
    // Desde el 17 nov uno de ellos se reenvía en cada reconexión, WhatsApp
    // corta la conexión cada ~50 min y los mensajes del dueño no se procesan.
    shouldIgnoreJid: jid => isJidBroadcast(jid),
    // Con los valores por defecto la vinculación se cierra a los ~2-3 min
    // (60 s + 5 × 20 s) y el código de /pair deja de servir antes de que
    // se alcance a escribir en el teléfono. Así dura más de 10 minutos.
    qrTimeout: 2 * 60_000,
  },
  onMessage: message => assistant(message),
});
const queue = createSendQueue({ getState: connection.getState, store: mensajesEnviados });
const assistant = createAssistantHandler({
  authorized: NUMERO_AUTORIZADO, enviar: queue.enviar,
  // WhatsApp a veces entrega los mensajes del jefe solo con su ID anónimo
  // (@lid). Se recuerda ese ID la primera vez que llega junto con su número.
  jidsAutorizados: crearJidsAutorizados({
    archivo: path.join(path.dirname(path.resolve(AUTH_DIR)), "whatsapp-lid-autorizados.json"),
  }),
  downloadMediaMessage, backendUrl: MINIMARKET_API_URL, secret: INFORME_INTERNO_SECRET,
});
const app = express();
// /pair y /qr, igual que el HotelBot.
app.use(createPairingRouter({ getState: connection.getState }));
app.use("/interno", createGatewayRouter({
  secret: INFORME_INTERNO_SECRET, authDir: AUTH_DIR, store: mensajesEnviados,
  getState: connection.getState, enviar: queue.enviar,
}));
const server = app.listen(process.env.PORT || 3002, () => {
  console.log(`Vinculación en /pair y /qr (puerto ${process.env.PORT || 3002})`);
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  // Cerrar el transporte, sin logout ni borrar la sesión persistente.
  const deadline = setTimeout(() => process.exit(1), 10_000);
  deadline.unref();
  try {
    const httpClosed = new Promise(resolve => server.close(resolve));
    await Promise.all([connection.stop(), queue.stop()]);
    await httpClosed;
    clearTimeout(deadline);
    process.exit(0);
  } catch (error) {
    console.error("Error deteniendo WhatsApp:", error.message);
    process.exit(1);
  }
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
void connection.start();