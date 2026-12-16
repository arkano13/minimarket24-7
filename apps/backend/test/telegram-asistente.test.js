import assert from "node:assert/strict";
import { test } from "node:test";
import { crearAsistenteTelegram } from "../src/modules/asistente/telegram.bot.js";

const silencioso = { log() {}, warn() {}, error() {} };

function telegramFalso() {
  const enviados = [];
  const llamadas = [];
  const fetchImpl = async (url, opciones = {}) => {
    const metodo = url.split("/").pop();
    llamadas.push(metodo);
    if (url.includes("/file/bot")) return { ok: true, arrayBuffer: async () => Buffer.from("audio") };
    const cuerpo = opciones.body ? JSON.parse(opciones.body) : {};
    if (metodo === "sendMessage") enviados.push(cuerpo);
    const result = metodo === "getFile" ? { file_path: "voz/1.oga" } : true;
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  return { enviados, llamadas, fetchImpl };
}

test("un chat no autorizado recibe su ID y no llega al asistente", async () => {
  const t = telegramFalso(); let preguntas = 0;
  const bot = crearAsistenteTelegram({ token: "x", chatIds: ["111"], fetchImpl: t.fetchImpl, logger: silencioso,
    responder: async () => { preguntas++; return "no"; }, transcribir: async () => "" });
  await bot.procesar({ chat: { id: 999 }, text: "hola" });
  assert.equal(preguntas, 0);
  assert.match(t.enviados[0].text, /Tu ID de Telegram es: 999/);
});

test("responde texto y notas de voz del chat autorizado", async () => {
  const t = telegramFalso(); const recibidos = [];
  const bot = crearAsistenteTelegram({ token: "x", chatIds: ["111"], fetchImpl: t.fetchImpl, logger: silencioso,
    responder: async (id, texto) => { recibidos.push([id, texto]); return `R: ${texto}`; },
    transcribir: async (base64) => (Buffer.from(base64, "base64").toString() === "audio" ? "ventas de hoy" : "") });
  await bot.procesar({ chat: { id: 111 }, text: "costo del zambo" });
  await bot.procesar({ chat: { id: 111 }, voice: { file_id: "f1", mime_type: "audio/ogg" } });
  assert.deepEqual(recibidos, [["111", "costo del zambo"], ["111", "ventas de hoy"]]);
  assert.deepEqual(t.enviados.map((m) => m.text), ["R: costo del zambo", "R: ventas de hoy"]);
});

test("parte respuestas largas y se disculpa si el asistente falla", async () => {
  const t = telegramFalso();
  const largo = "línea\n".repeat(1500);
  const bot = crearAsistenteTelegram({ token: "x", chatIds: ["111"], fetchImpl: t.fetchImpl, logger: silencioso,
    responder: async (_id, texto) => { if (texto === "falla") throw new Error("Gemini caído"); return largo; },
    transcribir: async () => "" });
  await bot.procesar({ chat: { id: 111 }, text: "informe" });
  assert.ok(t.enviados.length >= 3);
  assert.ok(t.enviados.every((m) => m.text.length <= 4000));
  t.enviados.length = 0;
  await bot.procesar({ chat: { id: 111 }, text: "falla" });
  assert.match(t.enviados[0].text, /Tuve un problema/);
});

test("sin token no arranca", () => {
  let logs = "";
  const bot = crearAsistenteTelegram({ token: "", responder: async () => "", transcribir: async () => "", logger: { log: (m) => { logs += m; } } });
  bot.iniciar();
  assert.match(logs, /apagado/);
});
