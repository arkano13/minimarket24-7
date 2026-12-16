import { createReconnectController } from '../../lib/reconnect-controller.js';
import { describeDisconnect } from '../../lib/whatsapp-disconnect.js';

// getVersion: devuelve la versión de WhatsApp Web a anunciar (igual que el
// HotelBot con fetchLatestWaWebVersion). Con la versión por defecto de
// Baileys, WhatsApp rechaza la vinculación al final con un 401.
// onLoggedOut: si se pasa, al recibir 401 (sesión cerrada) se aparta la
// sesión y se vuelve a conectar solo, listo para un código nuevo, igual que
// el HotelBot. Sin él, el 401 detiene la conexión.
function conTiempoMaximo(promesa, ms) {
  let timer;
  const limite = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Se superó el tiempo máximo de ${ms / 1000} s.`)), ms);
  });
  return Promise.race([promesa, limite]).finally(() => clearTimeout(timer));
}

export function createWhatsAppConnection({ loadAuth, makeSocket, toQr, socketOptions = {},
  onMessage, logger = console, reconnectOptions = {}, getVersion = null, onLoggedOut = null, now = () => Date.now(),
  messageTimeoutMs = 3 * 60_000 }) {
  let socket = null;
  let status = 'conectando';
  let qr = null;
  let ready = false;
  let lastDisconnect = null;
  let stopped = false;
  let resetting = false;
  let detach = () => {};
  let credentials = Promise.resolve();
  let incoming = Promise.resolve();
  const procesados = new Set();
  const PENDIENTE_MAX_MS = 15 * 60_000;

  function esMensajeReciente(message) {
    const segundos = Number(message?.messageTimestamp?.toNumber?.() ?? message?.messageTimestamp);
    return Number.isFinite(segundos) && segundos > 0 && now() - segundos * 1000 <= PENDIENTE_MAX_MS;
  }

  // Un mismo mensaje puede llegar dos veces (pendiente y luego en vivo).
  function yaProcesado(message) {
    const id = message?.key?.id;
    if (!id) return false;
    if (procesados.has(id)) return true;
    procesados.add(id);
    if (procesados.size > 1000) procesados.delete(procesados.values().next().value);
    return false;
  }
  const reconnect = createReconnectController(connect, {
    ...reconnectOptions,
    onError: error => logger.error('No se pudo iniciar WhatsApp:', error.message),
  });

  async function connect() {
    await credentials;
    if (stopped) return;
    const { state, saveCreds } = await loadAuth();
    if (stopped) return;
    const registered = Boolean(state.creds.registered);
    let opened = false;
    let qrVersion = 0;
    let version = null;
    if (getVersion) {
      try { version = await getVersion(); }
      catch (error) { logger.error('No se pudo obtener la versión de WhatsApp Web, se usa la de Baileys:', error.message); }
      if (stopped) return;
    }
    const current = makeSocket({ ...socketOptions, ...(version ? { version } : {}), auth: state });
    socket = current;
    status = 'conectando';
    ready = false;
    const onCreds = () => {
      if (socket !== current) return;
      credentials = credentials.then(saveCreds).catch(error => {
        logger.error('No se guardaron las credenciales de WhatsApp:', error.message);
      });
    };
    const onUpdate = update => {
      if (socket !== current) return;
      if (update.connection === 'close') {
        qrVersion++;
        const code = update.lastDisconnect?.error?.output?.statusCode ?? 500;
        lastDisconnect = describeDisconnect({ error: update.lastDisconnect?.error, code, registered, opened });
        logger.error('WhatsApp desconectado:', JSON.stringify(lastDisconnect));
        detach();
        socket = null;
        ready = false;
        qr = null;
        status = code === 401 ? 'desvinculado' : code === 440 ? 'reemplazada' : 'conectando';
        if (code === 401 && onLoggedOut) {
          // Igual que el HotelBot: sesión cerrada -> apartar y empezar limpia.
          void credentials
            .then(() => onLoggedOut())
            .catch(error => logger.error('No se pudo apartar la sesión cerrada:', error.message))
            .then(() => {
              if (stopped) return;
              status = 'conectando';
              reconnect.retry();
            });
          return;
        }
        if (code === 401 || code === 440) reconnect.stop();
        else {
          // 428 sin sesión = venció la ventana de vinculación (QR/código).
          // Se pide otra enseguida para que la página siempre tenga un QR.
          if (code === 428 && !registered) reconnect.resetBackoff();
          reconnect.retry();
        }
        return;
      }
      if (update.connection === 'open') {
        qrVersion++;
        opened = true;
        status = 'conectado';
        ready = false;
        qr = null;
        lastDisconnect = null;
        reconnect.connected();
        logger.log('Bot de WhatsApp del asistente conectado.');
        return;
      }
      if (update.connection === 'connecting' || update.qr) ready = true;
      if (update.qr) {
        status = 'esperando_qr';
        const version = ++qrVersion;
        Promise.resolve().then(() => toQr(update.qr)).then(image => {
          if (socket === current && version === qrVersion) qr = image;
        }).catch(error => logger.error('No se pudo generar el QR:', error.message));
      }
    };
    const onMessages = event => {
      if (socket !== current) return;
      // Mensajes en vivo ('notify') y también los que quedaron pendientes
      // mientras el bot se reconectaba ('append' recientes): WhatsApp
      // entrega estos últimos así y antes se descartaban (el jefe escribía
      // justo en una reconexión y no recibía respuesta). El historial
      // viejo ('append' de más de 15 minutos) se sigue ignorando.
      const recientes = event.type === 'notify'
        ? (event.messages ?? [])
        : event.type === 'append'
          ? (event.messages ?? []).filter(esMensajeReciente)
          : [];
      for (const message of recientes) {
        if (yaProcesado(message)) continue;
        // Con tiempo máximo: un mensaje que se queda colgado no debe
        // bloquear para siempre a los que vienen detrás.
        incoming = incoming.then(async () => {
          if (!stopped && socket === current) await conTiempoMaximo(onMessage(message), messageTimeoutMs);
        }).catch(error => logger.error('Error procesando mensaje WhatsApp:', error.message));
      }
    };
    current.ev.on('creds.update', onCreds);
    current.ev.on('connection.update', onUpdate);
    current.ev.on('messages.upsert', onMessages);
    detach = () => {
      current.ev.off('creds.update', onCreds);
      current.ev.off('connection.update', onUpdate);
      current.ev.off('messages.upsert', onMessages);
    };
  }

  return {
    getState: () => ({ socket, status, qr, ready, lastDisconnect }),
    start: () => reconnect.start(),
    // Empieza una sesión nueva SOLO si WhatsApp ya cerró la actual (401).
    // prepare() aparta los archivos de la sesión muerta antes de reconectar;
    // loadAuth() los lee de nuevo y arranca sin credenciales (listo para
    // vincular por código o QR).
    async reset(prepare) {
      if (status !== 'desvinculado') {
        const error = new Error('Solo se puede empezar una sesión nueva cuando WhatsApp cerró la sesión (401).');
        error.code = 'NO_DESVINCULADO';
        throw error;
      }
      if (resetting || stopped) return;
      resetting = true;
      try {
        await credentials;
        detach();
        detach = () => {};
        const current = socket;
        socket = null;
        current?.end?.(undefined);
        await prepare();
        lastDisconnect = null;
        qr = null;
        ready = false;
        status = 'conectando';
        reconnect.resume();
        void reconnect.start();
      } finally {
        resetting = false;
      }
    },
    async stop() {
      stopped = true;
      reconnect.stop();
      detach();
      const current = socket;
      socket = null;
      status = 'detenido';
      ready = false;
      qr = null;
      // end(undefined) = cierre normal. Así WhatsApp no lo toma como un
      // conflicto de sesión en cada redeploy (lo mismo hace el HotelBot).
      current?.end(undefined);
      await credentials;
    },
  };
}