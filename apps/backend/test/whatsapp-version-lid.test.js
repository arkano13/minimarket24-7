import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { crearObtenerVersion, VERSION_RESPALDO } from "../src/bots/whatsapp/version.js";
import { crearJidsAutorizados } from "../src/bots/whatsapp/jids-autorizados.js";
import { createAssistantHandler } from "../src/bots/whatsapp/assistant.js";

const silencioso = { log() {}, error() {} };

test("usa la versión real y la guarda; si falla usa la última buena, nunca la de Baileys", async () => {
  const archivo = path.join(await mkdtemp(path.join(tmpdir(), "wa-")), "v.json");
  const ok = crearObtenerVersion({ archivo, logger: silencioso, fetchLatest: async () => ({ version: [2, 3000, 111], isLatest: true }) });
  assert.deepEqual(await ok(), [2, 3000, 111]);

  // Antes de 6 horas no vuelve a consultar.
  let consultas = 0;
  const cacheada = crearObtenerVersion({ archivo, logger: silencioso, fetchLatest: async () => { consultas += 1; return { version: [9, 9, 9], isLatest: true }; } });
  assert.deepEqual(await cacheada(), [2, 3000, 111]);
  assert.equal(consultas, 0);

  const sieteHoras = Date.now() + 7 * 60 * 60 * 1000;
  const falla = crearObtenerVersion({ archivo, logger: silencioso, ahora: () => sieteHoras,
    fetchLatest: async () => ({ version: [2, 3000, 1035194821], isLatest: false, error: { message: "x" } }) });
  assert.deepEqual(await falla(), [2, 3000, 111]);

  const sinArchivo = crearObtenerVersion({ archivo: archivo + ".no", logger: silencioso, fetchLatest: async () => { throw new Error("red"); } });
  assert.deepEqual(await sinArchivo(), VERSION_RESPALDO);
});

test("reconoce el @lid del jefe después de verlo junto con su número", async () => {
  const archivo = path.join(await mkdtemp(path.join(tmpdir(), "lid-")), "l.json");
  const recibidos = [];
  const handler = createAssistantHandler({
    authorized: "50400000000@s.whatsapp.net", enviar: async () => {}, downloadMediaMessage: async () => {},
    backendUrl: "http://x", secret: "s", jidsAutorizados: crearJidsAutorizados({ archivo, logger: silencioso }),
    fetchImpl: async (_url, opts) => { recibidos.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ respuesta: "ok" }) }; },
  });
  const lid = "123@lid";
  // Solo el @lid, todavía desconocido: se ignora.
  await handler({ key: { remoteJid: lid }, message: { conversation: "hola" } });
  assert.equal(recibidos.length, 0);
  // Llega con el número real: se responde y se aprende el @lid.
  await handler({ key: { remoteJid: lid, remoteJidAlt: "50400000000@s.whatsapp.net" }, message: { conversation: "hola" } });
  // Ahora llega solo el @lid: se acepta, también tras "reiniciar" (archivo).
  const handler2 = createAssistantHandler({
    authorized: "50400000000@s.whatsapp.net", enviar: async () => {}, downloadMediaMessage: async () => {},
    backendUrl: "http://x", secret: "s", jidsAutorizados: crearJidsAutorizados({ archivo, logger: silencioso }),
    fetchImpl: async (_url, opts) => { recibidos.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ respuesta: "ok" }) }; },
  });
  await handler2({ key: { remoteJid: lid }, message: { conversation: "ventas" } });
  assert.equal(recibidos.length, 2);
  // Otro @lid cualquiera sigue ignorado.
  await handler2({ key: { remoteJid: "999@lid" }, message: { conversation: "x" } });
  assert.equal(recibidos.length, 2);
});
