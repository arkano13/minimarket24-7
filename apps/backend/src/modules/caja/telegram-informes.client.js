// Envío de informes (PDF) por Telegram. Los destinatarios de Telegram van en
// la misma cola que los de WhatsApp, con el prefijo "tg:" (ej. "tg:1742785403"),
// así heredan los reintentos y la entrega una sola vez por destinatario.
import { enviarPorWhatsApp } from "./whatsapp-gateway.client.js";

export const PREFIJO_TELEGRAM = "tg:";

// WhatsApp se puede apagar con WHATSAPP_DESACTIVADO=1 (los informes quedan
// solo en Telegram). Sin gateway configurado también cuenta como apagado.
export function whatsappActivo(env = process.env) {
  return env.WHATSAPP_DESACTIVADO !== "1" && Boolean(env.WHATSAPP_BOT_URL && env.INFORME_INTERNO_SECRET);
}

export function telegramActivo(env = process.env) {
  return Boolean(env.TELEGRAM_BOT_TOKEN) && destinatariosTelegram(env).length > 0;
}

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
export async function enviarInforme(destinatario, contenido, opciones, env = process.env) {
  if (String(destinatario).startsWith(PREFIJO_TELEGRAM)) {
    return enviarPorTelegram(String(destinatario).slice(PREFIJO_TELEGRAM.length), contenido, opciones);
  }
  // Con WhatsApp apagado, los informes que ya estaban en cola para un número
  // de WhatsApp se dan por atendidos (no se reintentan para siempre).
  if (!whatsappActivo(env)) return { key: { id: "omitido-whatsapp-desactivado" } };
  return enviarPorWhatsApp(destinatario, contenido, opciones);
}
