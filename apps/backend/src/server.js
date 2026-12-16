import { app } from "./app.js";
import { env } from "./config/env.js";
import { asegurarEsquema } from "./lib/asegurar-esquema.js";
import { iniciarColaInformes } from "./modules/caja/informe-turno-notifier.js";
import { crearAsistenteTelegram } from "./modules/asistente/telegram.bot.js";
import { responderConMemoria } from "./modules/asistente/asistente-whatsapp.routes.js";
import { transcribirAudio } from "./modules/asistente/asistente.service.js";

try {
  await asegurarEsquema();
} catch (error) {
  console.error("No se pudo actualizar el esquema de la base de datos.", error);
}

const detenerCola = iniciarColaInformes();

const telegram = crearAsistenteTelegram({
  token: process.env.TELEGRAM_BOT_TOKEN,
  chatIds: (process.env.TELEGRAM_CHAT_IDS || "").split(",").map((id) => id.trim()),
  responder: (chatId, texto) => responderConMemoria("TELEGRAM", chatId, texto),
  transcribir: transcribirAudio,
});
telegram.iniciar();

const server = app.listen(env.port, env.host, () => {
  console.log(`Backend disponible en http://${env.host}:${env.port}`);
});

function closeServer(signal) {
  detenerCola();
  telegram.detener();
  console.log(`\n${signal}: cerrando backend...`);

  server.close((error) => {
    if (error) {
      console.error("No se pudo cerrar el backend correctamente.", error);
      process.exit(1);
    }

    process.exit(0);
  });
}

process.on("SIGINT", () => closeServer("SIGINT"));
process.on("SIGTERM", () => closeServer("SIGTERM"));
