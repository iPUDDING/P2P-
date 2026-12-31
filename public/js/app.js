// Conexión: entrar a la sala, unir los dos navegadores, verificar y reconectar.
// Lo que se ve en pantalla está en ui.js.
//
// Regla para no pisarse: de los dos, quien YA estaba en la sala inicia la conexión
// directa; quien acaba de llegar (o volvió) se la pide con { restart: true }.
import * as ui from './ui.js';
import { Signaling } from './signaling.js';
import { PeerLink } from './peer.js';
import { Session } from './session.js';
import { TransferManager, chunkSizeFor } from './transfer.js';
import { createStore } from './storage.js';
import { generateRoomCode } from './words.js';
import { inviteHash, parseInvite } from './invite.js';
import { randomBytes, randomUint32, toBase64Url } from './util.js';

const DEFAULT_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], lanUrls: [] };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const RETRY_REQUEST = 6000; //  volver a pedir la conexión si no llegó la oferta
const PEER_GONE = 20000; //     sin la otra persona este tiempo, se muestra otra vez la invitación
const NETWORK_HINT =
  'Si no conecta, probá con los dos en la misma red wifi y sin VPN. Algunas redes, ' +
  'como las del trabajo o los datos móviles, bloquean las conexiones directas.';

let config = DEFAULT_CONFIG;
let store = null;
let manager = null;
let signaling = null;
let tabId = '';
let leaving = false;

// Todo lo que pertenece a la sala en la que estamos.
const room = {
  code: '',
  secret: null, //        secreto del enlace (null si se escribió el código a mano)
  created: false, //      la creamos nosotros
  closed: false, //       se salió o se cortó: ignorar lo que llegue
  peer: null, //          pestaña de la otra persona, según el servidor
  peerPresent: false,
  initiator: false,
  link: null, //          intento de conexión actual (PeerLink)
  linkPeer: null, //      con qué pestaña es ese intento
  linkStarted: 0,
  session: null, //       sesión cifrada sobre esa conexión
  resumeSecret: null, //  para reconocer a la misma persona al reconectar
  wasReady: false,
  failures: 0,
  retryTimer: 0,
  goneTimer: 0,
};

const connected = () => Boolean(room.link?.connected);
const isReady = () => Boolean(room.session?.isReady);

/** sessionStorage puede fallar (modo privado, datos bloqueados): nunca es imprescindible. */
const remember = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // se sigue sin recordar
    }
  },
};

// ───────────── entrar y salir ─────────────

function createRoom() {
  const code = generateRoomCode();
  const secret = randomBytes(16);
  history.replaceState(null, '', inviteHash(code, secret));
  remember.set('p2p-created', code);
  enterRoom(code, secret, true);
}

function joinRoom(text) {
  const invite = parseInvite(text);
  if (!invite) return ui.joinError(true);
  history.replaceState(null, '', inviteHash(invite.room, invite.secret));
  return enterRoom(invite.room, invite.secret, false);
}

function enterRoom(code, secret, created) {
  Object.assign(room, { code, secret, created, closed: false });

  // Si estamos en "localhost", el enlace para otros tiene que usar la dirección de la red.
  const local = LOCAL_HOSTS.has(location.hostname);
  const base = local && config.lanUrls[0] ? `${config.lanUrls[0]}/` : `${location.origin}${location.pathname}`;
  ui.showInvite({
    url: base + inviteHash(code, secret),
    code,
    created,
    reachable: !local || config.lanUrls.length > 0,
  });
  ui.setPhase('connecting');
  ui.setStatus('Entrando a la sala…');

  signaling = new Signaling({
    url: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`,
    room: code,
    id: tabId,
    onMessage: onServerMessage,
    onOnline: onServerStatus,
  });
  signaling.connect();
}

async function leave() {
  const pending = manager.busy || ui.unsavedCount() > 0;
  if (pending && !window.confirm('Hay archivos sin terminar o sin descargar. ¿Salir igual?')) return;
  leaving = true;
  room.closed = true;
  await room.session?.sendControl({ c: 'bye' }).catch(() => {});
  signaling?.send({ type: 'leave' });
  signaling?.close();
  await new Promise((resolve) => setTimeout(resolve, 150)); // que el aviso alcance a salir
  await store.dispose().catch(() => {});
  history.replaceState(null, '', location.pathname);
  location.reload();
}

/** No se puede seguir en esta sala: explicar por qué y salir. */
function abortRoom(title, text) {
  room.closed = true;
  clearTimeout(room.retryTimer);
  clearTimeout(room.goneTimer);
  // Se cierra un momento después, para que el aviso alcance a llegar a la otra persona.
  dropLink('rejected', { linger: 500 });
  manager.interrupt();
  signaling.send({ type: 'leave' });
  signaling.close();
  history.replaceState(null, '', location.pathname);
  ui.showProblem(title, text);
}

// ───────────── lo que dice el servidor ─────────────

function onServerStatus(online) {
  // Con la conexión directa en marcha, el servidor no hace falta.
  if (!online && !room.closed && !connected()) ui.setStatus('No se puede hablar con el servidor. Reintentando…');
}

function onServerMessage(message) {
  if (room.closed) return;
  switch (message.type) {
    case 'joined':
      room.peer = message.peer;
      room.peerPresent = Boolean(message.peer);
      clearTimeout(room.goneTimer);
      if (connected()) return; // solo volvimos al servidor: la conexión directa sigue viva
      dropLink();
      if (!message.peer) return peerGone();
      room.initiator = false;
      ui.setPhase(room.wasReady ? 'lost' : 'linking');
      ui.setStatus('Conectando con la otra persona…');
      return retry();

    case 'peer-joined':
      room.peer = message.peer;
      room.peerPresent = true;
      clearTimeout(room.goneTimer);
      // La misma pestaña volvió al servidor y seguimos conectados: no tocar nada.
      // (Si en realidad recargó la página, su pedido "restart" llega enseguida.)
      if (connected() && (room.linkPeer === message.peer || isReady())) return undefined;
      return startLink(true);

    case 'peer-left':
      room.peerPresent = false;
      if (connected()) return undefined; // si de verdad se fue, la conexión directa lo detecta
      dropLink();
      return peerGone();

    case 'signal':
      return onSignal(message.from, message.data);

    case 'error':
      return onServerError(message.code);

    default:
      return undefined;
  }
}

function onSignal(from, data) {
  if (!data) return;
  // Con una sesión en marcha no se le hace lugar a otra pestaña que no sea la suya.
  const stranger = isReady() && connected() && from !== room.linkPeer;
  if (data.restart) {
    // La otra persona perdió la conexión o recargó la página.
    if (stranger || (room.link && performance.now() - room.linkStarted < 3000)) return;
    room.peer = from;
    room.peerPresent = true;
    startLink(true);
    return;
  }
  if (data.sdp?.type === 'offer' && data.sid !== room.link?.sid) {
    if (stranger) return;
    room.peer = from;
    room.peerPresent = true;
    startLink(false, data.sid);
  }
  if (room.link && data.sid === room.link.sid) room.link.handle(data);
}

function onServerError(code) {
  if (code === 'rate-limited') ui.setStatus('Demasiados intentos seguidos. Esperá un momento…');
  else if (connected()) return;
  else if (code === 'room-full') {
    abortRoom(
      'La sala está llena',
      'Ya hay dos dispositivos en esta sala. Si uno es tuyo, cerrá esa pestaña y volvé a entrar. Si no, creen una sala nueva.',
    );
  } else if (code === 'bad-room') {
    abortRoom('Ese código no sirve', 'Revisá el código o el enlace y probá de nuevo.');
  }
}

// ───────────── conexión directa ─────────────

function startLink(initiator, sid = randomUint32()) {
  clearTimeout(room.retryTimer);
  clearTimeout(room.goneTimer);
  dropLink();
  let link;
  try {
    link = new PeerLink({
      iceServers: config.iceServers,
      initiator,
      sid,
      signal: (data) => signaling.send({ type: 'signal', data }),
      onChannel: (channel) => startSession(link, channel),
      onState: (state) => {
        if (state === 'failed' && room.link === link) onDown('failed');
      },
    });
  } catch (error) {
    console.error(error);
    abortRoom('La configuración de red no sirve', 'El servidor tiene mal escrita la lista ICE_SERVERS.');
    return;
  }
  Object.assign(room, { initiator, link, linkPeer: room.peer, linkStarted: performance.now() });
  ui.setPhase(room.wasReady ? 'lost' : 'linking');
  ui.setStatus(room.wasReady ? 'Reconectando…' : 'Conectando con la otra persona…');
  if (room.failures >= 3) ui.setHint(NETWORK_HINT);
  link.start();
}

/** Descarta la conexión actual, si hay. No decide qué pasa después. */
function dropLink(reason = 'replaced', { linger = 0 } = {}) {
  const { session, link } = room;
  room.session = null; // así su aviso de cierre ya no se atiende
  room.link = null;
  session?.close(reason);
  manager.detach();
  ui.setOnline(false);
  if (!link) return;
  if (linger) setTimeout(() => link.close(), linger);
  else link.close();
}

function startSession(link, channel) {
  if (room.link !== link) return;
  const current = () => room.session === session;
  const session = new Session({
    channel,
    role: link.initiator ? 'initiator' : 'responder',
    room: room.code,
    linkSecret: room.secret,
    previousSecret: room.resumeSecret,
    handlers: {
      verify: ({ sas, mismatch }) => {
        if (!current()) return;
        ui.setPhase('verify');
        ui.setStatus('Antes de mandar nada, confirmen que son ustedes.');
        ui.showSas(sas, mismatch);
      },
      ready: (info) => current() && onReady(info),
      control: (message) => (current() ? manager.handleControl(message) : undefined),
      chunk: (body) => (current() ? manager.handleChunk(body) : undefined),
      closed: (reason) => current() && onDown(reason),
    },
  });
  room.session = session;
  session.start();
}

function onReady({ continuity, resumeSecret, gzip }) {
  room.resumeSecret = resumeSecret;
  room.wasReady = true;
  room.failures = 0;
  ui.setOnline(true);
  ui.setPhase('ready');
  ui.setStatus('Conectados. Lo que mandes va directo y cifrado.');
  manager.attach(room.session, { continuity, gzip, chunkSize: chunkSizeFor(room.link.maxMessageSize) });
  updateBadge();
}

/** La conexión que estaba en curso o en marcha se terminó. */
function onDown(reason) {
  if (reason === 'rejected') {
    return abortRoom(
      'Cortaste la conexión',
      'Los números no coincidían: alguien pudo haberse metido en el medio. Creen una sala nueva y pasen el enlace por otro lado.',
    );
  }
  if (reason === 'rejected-by-peer') {
    return abortRoom(
      'La otra persona cortó la conexión',
      'Vio un número distinto al tuyo. Creen una sala nueva y pasen el enlace por otro lado.',
    );
  }
  if (reason === 'old-version') {
    return abortRoom(
      'La otra persona tiene una versión anterior',
      'Que cierre la pestaña y vuelva a abrir el enlace. Si sigue igual, tiene que actualizar su copia de P2P Share.',
    );
  }
  dropLink(reason);
  if (reason === 'bye') {
    manager.interrupt();
    Object.assign(room, { resumeSecret: null, wasReady: false, failures: 0 });
    return showWaiting('La otra persona salió de la sala.');
  }
  room.failures += 1;
  if (!room.peerPresent) return peerGone();
  ui.setPhase(room.wasReady ? 'lost' : 'linking');
  ui.setStatus(room.wasReady ? 'Se cortó la conexión. Reconectando…' : 'No se pudo conectar. Probando de nuevo…');
  if (room.failures >= 3) ui.setHint(NETWORK_HINT);
  return retryLater(Math.min(15000, 500 * 2 ** room.failures));
}

function retryLater(delay) {
  clearTimeout(room.retryTimer);
  room.retryTimer = setTimeout(retry, delay);
}

function retry() {
  // Sin servidor o sin la otra persona no hay nada que intentar: se espera su aviso.
  if (room.closed || room.link || !room.peerPresent || !signaling?.online) return;
  if (room.initiator) {
    startLink(true);
  } else {
    signaling.send({ type: 'signal', data: { restart: true } });
    retryLater(RETRY_REQUEST);
  }
}

function peerGone() {
  clearTimeout(room.retryTimer);
  clearTimeout(room.goneTimer);
  if (!room.wasReady) return showWaiting();
  ui.setPhase('lost');
  ui.setStatus('Se cortó la conexión. Esperando que la otra persona vuelva…');
  room.goneTimer = setTimeout(
    () => showWaiting('La otra persona no volvió. Puede entrar de nuevo con el mismo enlace.'),
    PEER_GONE,
  );
  return undefined;
}

function showWaiting(status) {
  ui.setPhase('waiting');
  ui.setStatus(status ?? (room.created ? 'Esperando a la otra persona…' : 'En esta sala todavía no hay nadie más.'));
  ui.setHint(!status && !room.created && !room.secret ? 'Revisá que el código esté bien escrito.' : '');
}

// ───────────── detalles ─────────────

let beats = 0;
let wakeLock = null;

async function keepAwake() {
  // Que la pantalla del celular no se apague en medio de un envío.
  const wanted = manager.busy && manager.online && document.visibilityState === 'visible';
  if (wanted && !wakeLock && navigator.wakeLock) {
    wakeLock = 'pending';
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } catch {
      wakeLock = null;
    }
  } else if (!wanted && wakeLock && wakeLock !== 'pending') {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}

async function updateBadge() {
  const { link } = room;
  if (!link || !isReady()) return;
  const stats = await link.stats().catch(() => null);
  if (!stats || room.link !== link || ui.phase !== 'ready') return;
  if (stats.relayed) ui.setStatus('Conectados a través de un servidor de relé. Va cifrado: el relé no puede leerlo.');
  const how = stats.relayed ? 'Por relé' : 'Directo';
  ui.setBadge(stats.rtt === null ? how : `${how}, ${Math.max(1, Math.round(stats.rtt * 1000))} ms`);
}

function everyHalfSecond() {
  ui.tick();
  keepAwake();
  if (++beats % 4 === 0) updateBadge();
}

/** Al volver a la pestaña o recuperar internet, no esperar el próximo reintento. */
function wakeUp() {
  if (!signaling || room.closed) return;
  signaling.wake();
  retry();
}

async function loadConfig() {
  try {
    const response = await fetch('config.json', { cache: 'no-store' });
    if (response.ok) return { ...DEFAULT_CONFIG, ...(await response.json()) };
  } catch {
    // sin configuración: valores por defecto
  }
  return DEFAULT_CONFIG;
}

/**
 * Identificador de esta pestaña ante el servidor. Sobrevive a una recarga, así la
 * sala no queda "llena" con la conexión anterior. Una pestaña duplicada copia ese
 * dato, por eso se toma un candado: si ya está tomado, se inventa otro.
 */
async function claimTabId() {
  const claim = (id) =>
    new Promise((resolve) => {
      if (!navigator.locks) return resolve(true);
      navigator.locks
        .request(`p2pshare-tab-${id}`, { ifAvailable: true }, (lock) => {
          resolve(lock !== null);
          return lock ? new Promise(() => {}) : undefined; // se mantiene mientras viva la pestaña
        })
        .catch(() => resolve(true));
      return undefined;
    });
  const saved = remember.get('p2p-tab');
  if (saved && (await claim(saved))) return saved;
  const fresh = toBase64Url(randomBytes(12));
  await claim(fresh);
  remember.set('p2p-tab', fresh);
  return fresh;
}

const actions = {
  create: createRoom,
  join: joinRoom,
  leave,
  sasYes: () => {
    room.session?.confirmSas();
    ui.sasConfirmed();
  },
  sasNo: () => room.session?.rejectSas(),
  send: (entries) => manager.addFiles(entries),
  text: (text) => manager.sendText(text).catch(() => false),
};

async function main() {
  if (!window.isSecureContext || !crypto.subtle) {
    ui.showProblem(
      'Esta dirección no es segura',
      'El navegador solo permite cifrar en direcciones que empiezan con https, o en la misma computadora (localhost). Usá el enlace que da "compartir-por-internet".',
    );
    return;
  }
  if (!window.RTCPeerConnection) {
    ui.showProblem(
      'Este navegador no alcanza',
      'No puede hacer conexiones directas. Probá con Chrome, Edge, Firefox o Safari actualizados.',
    );
    return;
  }
  [config, store, tabId] = await Promise.all([loadConfig(), createStore(), claimTabId()]);
  manager = new TransferManager({
    store,
    events: { change: ui.itemChanged, removed: ui.itemRemoved, text: ui.addMessage },
  });
  ui.init(manager, actions);
  setInterval(everyHalfSecond, 500);

  // Pegar otro enlace en la misma pestaña, o volver con "atrás", arranca de nuevo.
  window.addEventListener('hashchange', () => location.reload());
  window.addEventListener('pageshow', (event) => event.persisted && location.reload());
  window.addEventListener('online', wakeUp);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && wakeUp());
  window.addEventListener('beforeunload', (event) => {
    if (leaving || !(manager.busy || ui.unsavedCount())) return;
    event.preventDefault();
    event.returnValue = '';
  });

  const invite = parseInvite(location.hash);
  if (invite) {
    enterRoom(invite.room, invite.secret, remember.get('p2p-created') === invite.room);
  } else {
    ui.setPhase('start');
    if (location.hash.length > 1) ui.joinError(true);
  }
}

main();
