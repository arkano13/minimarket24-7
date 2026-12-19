import assert from "node:assert/strict";
import { test } from "node:test";
import { destinatariosTelegram, enviarInforme, enviarPorTelegram } from "../src/modules/caja/telegram-informes.client.js";

test("los chats de Telegram se agregan con prefijo tg:", () => {
  assert.deepEqual(destinatariosTelegram({ TELEGRAM_CHAT_IDS: "1, 2 ," }), ["tg:1", "tg:2"]);
  assert.deepEqual(destinatariosTelegram({ TELEGRAM_CHAT_IDS: "1", TELEGRAM_INFORME_CHAT_IDS: "9" }), ["tg:9"]);
  assert.deepEqual(destinatariosTelegram({}), []);
});

test("envía el PDF con sendDocument y devuelve un id de mensaje", async () => {
  let llamada;
  const fetchImpl = async (url, opciones) => {
    llamada = { url, form: opciones.body };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  };
  const r = await enviarPorTelegram("123", { document: Buffer.from("%PDF"), mimetype: "application/pdf", fileName: "informe.pdf", caption: "Turno C" },
    { fetchImpl, token: "T" });
  assert.match(llamada.url, /botT\/sendDocument$/);
  assert.equal(llamada.form.get("chat_id"), "123");
  assert.equal(llamada.form.get("caption"), "Turno C");
  assert.equal(r.key.id, "tg-123-77");
});

test("un error de Telegram se propaga para reintentar", async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, description: "chat not found" }) });
  await assert.rejects(() => enviarPorTelegram("1", { text: "x" }, { fetchImpl, token: "T" }), /chat not found/);
});

test("enviarInforme elige Telegram solo para destinatarios tg:", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) });
  const r = await enviarInforme("tg:5", { text: "hola" }, { fetchImpl, token: "T" });
  assert.equal(r.key.id, "tg-5-1");
});

test("con WhatsApp apagado, los informes a números de WhatsApp se dan por atendidos sin enviar", async () => {
  const { whatsappActivo } = await import("../src/modules/caja/telegram-informes.client.js");
  assert.equal(whatsappActivo({ WHATSAPP_BOT_URL: "http://x", INFORME_INTERNO_SECRET: "s" }), true);
  assert.equal(whatsappActivo({ WHATSAPP_BOT_URL: "http://x", INFORME_INTERNO_SECRET: "s", WHATSAPP_DESACTIVADO: "1" }), false);
  const r = await enviarInforme("50499999999@s.whatsapp.net", { text: "x" }, {}, { WHATSAPP_DESACTIVADO: "1" });
  assert.equal(r.key.id, "omitido-whatsapp-desactivado");
});
