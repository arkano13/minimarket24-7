// Asistente por Telegram, corriendo dentro del backend.
//
// Por qué Telegram es estable donde WhatsApp falla: usa la API oficial de
// bots (no simula un teléfono vinculado), no hay sesión que se corrompa ni
// se desvincule, y si el servidor se reinicia Telegram guarda los mensajes
// pendientes hasta 24 horas y los entrega al volver. No se pierde ninguno.
//
// Variables:
//   TELEGRAM_BOT_TOKEN   token que da @BotFather (obligatorio para activarlo)
//   TELEGRAM_CHAT_IDS    IDs autorizados, separados por coma. Si un chat no
//                        autorizado escribe, el bot le contesta su ID para
//                        poder agregarlo.

const API = "https://api.telegram.org";
const LIMITE_TEXTO = 4000;

function partirTexto(texto) {
  const partes = [];
  let resto = String(texto ?? "");
  while (resto.length > LIMITE_TEXTO) {
    let corte = resto.lastIndexOf("\n", LIMITE_TEXTO);
    if (corte < LIMITE_TEXTO / 2) corte = LIMITE_TEXTO;
    partes.push(resto.slice(0, corte));
    resto = resto.slice(corte).replace(/^\n/, "");
  }
  if (resto) partes.push(resto);
  return partes.length ? partes : ["(sin respuesta)"];
}

const esperar = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

export function crearAsistenteTelegram({
  token,
  chatIds = [],
  responder,                 // async (identificador, texto) => respuesta
  transcribir,               // async (base64, mimeType) => texto
  fetchImpl = fetch,
  logger = console,
}) {
  const autorizados = new Set(chatIds.map(String).filter(Boolean));
  const controller = new AbortController();
  let offset = 0;

  async function api(metodo, cuerpo, { signal, timeoutMs = 30_000 } = {}) {
    const response = await fetchImpl(`${API}/bot${token}/${metodo}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cuerpo ?? {}),
      signal: signal ?? AbortSignal.timeout(timeoutMs),
    });
    const datos = await response.json().catch(() => ({}));
    if (!response.ok || !datos.ok) {
      const error = new Error(datos.description || `Telegram respondió ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return datos.result;
  }

  async function enviar(chatId, texto) {
    for (const parte of partirTexto(texto)) {
      await api("sendMessage", { chat_id: chatId, text: parte });
    }
  }

  async function descargarAudio(fileId) {
    const archivo = await api("getFile", { file_id: fileId });
    const response = await fetchImpl(`${API}/file/bot${token}/${archivo.file_path}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`No se pudo descargar el audio (${response.status}).`);
    return Buffer.from(await response.arrayBuffer()).toString("base64");
  }

  async function procesar(mensaje) {
    const chatId = mensaje?.chat?.id;
    if (!chatId) return;

    if (!autorizados.has(String(chatId))) {
      logger.warn(`Telegram: mensaje de chat no autorizado ${chatId}`);
      await enviar(chatId,
        `Este chat no está autorizado para usar el asistente.\nTu ID de Telegram es: ${chatId}\n` +
        "Pásaselo al administrador para que lo active.");
      return;
    }

    if (mensaje.text?.trim() === "/start") {
      await enviar(chatId, "Hola, soy el asistente del Minimarket 24/7. Escríbeme o mándame una nota de voz con tu consulta.");
      return;
    }

    // "escribiendo..." mientras se arma la respuesta.
    const escribiendo = setInterval(() => {
      api("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    }, 4_000);
    api("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

    try {
      let texto = mensaje.text?.trim() || mensaje.caption?.trim() || "";
      const audio = mensaje.voice ?? mensaje.audio;
      if (!texto && audio) {
        const base64 = await descargarAudio(audio.file_id);
        texto = await transcribir(base64, audio.mime_type || "audio/ogg");
      }
      if (!texto) {
        await enviar(chatId, "Por ahora solo entiendo texto y notas de voz.");
        return;
      }
      logger.log("Telegram: mensaje autorizado recibido.");
      const respuesta = await responder(String(chatId), texto);
      await enviar(chatId, respuesta);
    } catch (error) {
      logger.error("Telegram: error al responder:", error.message);
      await enviar(chatId, "Tuve un problema procesando tu consulta. Intenta de nuevo en un momento.").catch(() => {});
    } finally {
      clearInterval(escribiendo);
    }
  }

  async function ciclo() {
    let espera = 1_000;
    while (!controller.signal.aborted) {
      try {
        const actualizaciones = await api(
          "getUpdates",
          { offset, timeout: 50, allowed_updates: ["message"] },
          { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65_000)]) },
        );
        espera = 1_000;
        for (const actualizacion of actualizaciones) {
          // Se confirma antes de procesar: un mensaje que hace caer el
          // proceso no se repite en bucle.
          offset = actualizacion.update_id + 1;
          await procesar(actualizacion.message);
        }
      } catch (error) {
        if (controller.signal.aborted) break;
        // 409: otra instancia está leyendo (pasa unos segundos durante un
        // despliegue). Se espera y se reintenta.
        if (error.status !== 409) logger.error("Telegram: error leyendo mensajes:", error.message);
        await esperar(espera, controller.signal);
        espera = Math.min(espera * 2, 30_000);
      }
    }
  }

  return {
    iniciar() {
      if (!token) {
        logger.log("Telegram: sin TELEGRAM_BOT_TOKEN, el asistente de Telegram está apagado.");
        return;
      }
      logger.log(`Telegram: asistente activo (${autorizados.size} chat(s) autorizado(s)).`);
      void ciclo();
    },
    detener() { controller.abort(); },
    // Para pruebas.
    procesar,
    enviar,
  };
}
