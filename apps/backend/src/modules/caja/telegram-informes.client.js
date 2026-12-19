// Envío de informes (PDF) por Telegram. Los destinatarios de Telegram van en
// la misma cola que los de WhatsApp, con el prefijo "tg:" (ej. "tg:1742785403"),
// así heredan los reintentos y la entrega una sola vez por destinatario.
import { enviarPorWhatsApp } from "./whatsapp-gateway.client.js";

export const PREFIJO_TELEGRAM = "tg:";

export function destinatariosTelegram(env = process.env) {
  return (env.TELEGRAM_INFORME_CHAT_IDS || env.TELEGRAM_CHAT_IDS || "")
    .split(",").map((id) => id.trim()).filter(Boolean)
    .map((id) => `${PREFIJO_TELEGRAM}${id}`);
}

export async function enviarPorTelegram(chatId, contenido, {
  fetchImpl = fetch, token = process.env.TELEGRAM_BOT_TOKEN, timeout = 90_000,
} = {}) {
  if (!token) throw new Error("Telegram no configurado (falta TELEGRAM_BOT_TOKEN).");
  const base = `https://api.telegram.org/bot${token}`;
  let response;
  if (contenido.document) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (contenido.caption) form.append("caption", contenido.caption.slice(0, 1000));
    form.append("document", new Blob([contenido.document], { type: contenido.mimetype || "application/pdf" }),
      contenido.fileName || "informe.pdf");
    response = await fetchImpl(`${base}/sendDocument`, { method: "POST", body: form, signal: AbortSignal.timeout(timeout) });
  } else {
    response = await fetchImpl(`${base}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: contenido.text }),
      signal: AbortSignal.timeout(timeout),
    });
  }
  const datos = await response.json().catch(() => ({}));
  if (!response.ok || !datos.ok || !datos.result?.message_id) {
    throw new Error(datos.description || `Telegram sin confirmación de envío (HTTP ${response.status}).`);
  }
  return { key: { id: `tg-${chatId}-${datos.result.message_id}` } };
}

// Elige el canal según el destinatario.
export async function enviarInforme(destinatario, contenido, opciones) {
  return String(destinatario).startsWith(PREFIJO_TELEGRAM)
    ? enviarPorTelegram(String(destinatario).slice(PREFIJO_TELEGRAM.length), contenido, opciones)
    : enviarPorWhatsApp(destinatario, contenido, opciones);
}
