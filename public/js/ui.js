// Todo lo que se ve en pantalla. La lógica de conexión está en app.js.
import qrcode from '../vendor/qrcode.mjs';
import { formatBytes, formatDuration, cleanFileName } from './util.js';
import { isFinished } from './transfer.js';
import { buildZip, zipFits } from './zip.js';

const $ = (id) => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const APP_TITLE = 'P2P Share';

const PANELS = {
  start: 'panel-start',
  waiting: 'panel-invite',
  verify: 'panel-verify',
  ready: 'panel-composer',
  lost: 'panel-composer',
  problem: 'panel-problem',
};
const LINK_STATE = {
  start: 'idle', connecting: 'linking', waiting: 'waiting', linking: 'linking',
  verify: 'verify', ready: 'ready', lost: 'lost', problem: 'idle',
};

const FAILURES = {
  send: {
    read: 'No se pudo leer el archivo (¿lo moviste o cambió?)',
    space: 'El otro dispositivo no tiene espacio',
    write: 'El otro dispositivo no pudo guardarlo',
    integrity: 'Llegó distinto al original',
  },
  receive: {
    space: 'No hay espacio suficiente en este dispositivo',
    write: 'Este navegador no pudo guardarlo',
    integrity: 'Llegó dañado',
  },
};

let manager = null;
let online = false;
let unseen = 0;
let frame = 0;
const rows = new Map();
const dirty = new Set();
const speeds = new Map(); // key → { samples: [[momento, bytes]], rate, movedAt }
const SPEED_WINDOW = 5000;

export let phase = 'start';

// ───────────── estado general ─────────────

export function setPhase(next) {
  phase = next;
  for (const id of new Set(Object.values(PANELS))) $(id).hidden = PANELS[next] !== id;
  $('link').dataset.state = LINK_STATE[next];
  $('leave').hidden = next === 'start' || next === 'problem';
  const offline = next === 'lost';
  $('panel-composer').dataset.offline = String(offline);
  for (const id of ['pick-files', 'pick-folder']) $(id).disabled = offline;
  $('message-form').querySelector('button').disabled = offline;
  if (next !== 'ready') setBadge(next === 'verify' ? 'Sin verificar' : '');
  if (next !== 'waiting' && next !== 'linking' && next !== 'lost') setHint('');
}

export function setStatus(text) {
  if ($('status').textContent !== text) $('status').textContent = text;
}

export function setHint(text) {
  $('hint').textContent = text;
  $('hint').hidden = !text;
}

export function setBadge(text) {
  $('badge').textContent = text;
}

export function showProblem(title, text) {
  setPhase('problem');
  setStatus('');
  $('problem-title').textContent = title;
  $('problem-text').textContent = text;
  $('problem-title').focus();
}

export function joinError(show) {
  $('join-error').hidden = !show;
}

// ───────────── invitación y verificación ─────────────

function drawQr(url) {
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  let d = '';
  for (let row = 0; row < count; row++) {
    for (let column = 0; column < count; column++) {
      if (qr.isDark(row, column)) d += `M${column + 4} ${row + 4}h1v1h-1z`;
    }
  }
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${count + 8} ${count + 8}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Código QR con el enlace de la sala');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000');
  svg.append(path);
  $('qr').replaceChildren(svg);
}

async function copy(text, button) {
  const label = button.dataset.label ?? (button.dataset.label = button.textContent);
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copiado';
  } catch {
    window.prompt('Copiá este texto:', text);
    return;
  }
  setTimeout(() => (button.textContent = label), 1500);
}

let invite = { url: '', code: '' };

export function showInvite({ url, code, reachable, created }) {
  invite = { url, code };
  $('invite-title').textContent = created ? 'Invitá a la otra persona' : 'Esperando a la otra persona';
  $('room-code').textContent = code;
  // Quien entró a una sala ajena no necesita mostrar el QR.
  const withQr = reachable && created;
  $('qr').hidden = !withQr;
  // Un enlace que solo abre en esta computadora no merece ser la acción principal.
  $('copy-link').classList.toggle('primary', reachable);
  $('share-link').hidden = !reachable || !navigator.share;
  if (!created) {
    $('invite-help').textContent = 'Cuando la otra persona abra la sala, se conectan solos.';
  } else if (reachable) {
    drawQr(url);
    $('invite-help').textContent = 'Que escanee el código QR con la cámara del celular, o mandale el enlace.';
  } else {
    $('invite-help').textContent =
      'Ojo: así como está, el enlace solo abre en esta computadora. Para el celular u otra persona, cerrá P2P Share y abrí "compartir-por-internet".';
  }
}

export function showSas(sas, mismatch) {
  $('sas').textContent = `${sas.slice(0, 3)} ${sas.slice(3)}`;
  $('mismatch').hidden = !mismatch;
  $('sas-buttons').hidden = false;
  $('sas-waiting').hidden = true;
  $('verify-title').focus();
}

export function sasConfirmed() {
  $('sas-buttons').hidden = true;
  $('sas-waiting').hidden = false;
}

// ───────────── archivos ─────────────

function percent(item) {
  return item.size ? Math.floor((item.transferred / item.size) * 100) : 100;
}

function progressText(item, verb) {
  const speed = speeds.get(item.key)?.rate;
  let text = `${verb} ${percent(item)} %`;
  if (speed > 1024) {
    text += `, ${formatBytes(Math.round(speed))}/s`;
    const left = (item.size - item.transferred) / speed;
    if (left > 2) text += `, faltan ${formatDuration(left)}`;
  }
  return text;
}

function describe(item) {
  const sending = item.direction === 'send';
  switch (item.state) {
    case 'queued':
      return item.paused ? 'En pausa' : online ? 'En cola' : 'Esperando reconexión';
    case 'sending':
      if (item.paused) return `En pausa, ${percent(item)} %`;
      return online ? progressText(item, 'Enviando') : 'Esperando reconexión';
    case 'verifying':
      return 'Verificando en el otro dispositivo';
    case 'receiving':
      if (item.peerPaused) return `En pausa por la otra persona, ${percent(item)} %`;
      return online ? progressText(item, 'Recibiendo') : 'Esperando reconexión';
    case 'done':
      if (sending) return 'Entregado y verificado';
      return item.saved ? 'Descargado' : 'Recibido y verificado';
    case 'cancelled':
      if (item.error === 'peer') return sending ? 'La otra persona lo rechazó' : 'Quien lo envía lo canceló';
      return 'Cancelado';
    case 'interrupted':
      return sending ? 'No llegó: se cortó la conexión' : 'Incompleto: se cortó la conexión';
    default:
      return FAILURES[item.direction][item.error] ?? 'Falló';
  }
}

function actionsFor(item) {
  if (item.direction === 'send') {
    if (!isFinished(item)) return [item.paused ? 'resume' : 'pause', 'cancel'];
    return item.state === 'done' ? ['remove'] : online ? ['retry', 'remove'] : ['remove'];
  }
  if (!isFinished(item)) return ['cancel'];
  return item.state === 'done' ? ['download', 'delete'] : ['remove'];
}

const ACTION_LABELS = {
  pause: 'Pausar', resume: 'Seguir', cancel: 'Cancelar', retry: 'Reenviar',
  remove: 'Quitar', delete: 'Borrar', download: 'Descargar',
};

function createRow(item) {
  const li = document.createElement('li');
  const name = document.createElement('span');
  name.className = 'item-name';
  name.textContent = item.path || item.name;
  const meta = document.createElement('span');
  meta.className = 'item-meta';
  const size = document.createElement('span');
  size.textContent = `${formatBytes(item.size)}, `;
  const state = document.createElement('span');
  state.className = 'item-state';
  meta.append(size, state);
  const actions = document.createElement('span');
  actions.className = 'item-actions';
  const bar = document.createElement('progress');
  bar.max = Math.max(1, item.size);
  bar.setAttribute('aria-label', `Avance de ${item.name}`);
  li.append(name, meta, actions, bar);
  $(item.direction === 'send' ? 'sent' : 'received').append(li);
  const row = { li, state, actions, bar, signature: '' };
  rows.set(item.key, row);
  return row;
}

function renderRow(item) {
  const row = rows.get(item.key) ?? createRow(item);
  const failed = ['error', 'cancelled', 'interrupted'].includes(item.state);
  row.li.className = `item ${item.direction}${item.state === 'done' ? ' done' : ''}${failed ? ' failed' : ''}`;
  row.li.dataset.state = item.state;
  row.state.textContent = describe(item);
  row.bar.value = item.size ? item.transferred : item.state === 'done' ? 1 : 0;
  const actions = actionsFor(item);
  const signature = actions.join();
  if (signature === row.signature) return;
  // Los botones se rehacen solo cuando cambian, para no perder clics a mitad de camino.
  row.signature = signature;
  row.actions.replaceChildren(
    ...actions.map((action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `button small${action === 'download' ? ' primary' : ''}`;
      button.dataset.action = action;
      button.dataset.key = item.key;
      button.textContent = ACTION_LABELS[action];
      button.setAttribute('aria-label', `${ACTION_LABELS[action]}: ${item.name}`);
      return button;
    }),
  );
}

function renderSections() {
  if (!manager) return;
  $('sent-section').hidden = manager.sends.size === 0;
  $('received-section').hidden = manager.receives.size === 0;
  const complete = [...manager.receives.values()].filter((item) => item.state === 'done');
  $('download-all').hidden = complete.length < 2 || !zipFits(complete);
}

function flush() {
  frame = 0;
  for (const item of dirty) {
    const map = item.direction === 'send' ? manager.sends : manager.receives;
    if (map.has(item.key)) renderRow(item);
  }
  dirty.clear();
  renderSections();
}

export function itemChanged(item) {
  if (item.direction === 'receive' && item.state === 'done' && !item.announced) {
    item.announced = true;
    notify();
  }
  dirty.add(item);
  // Sin animación en pestañas ocultas: se dibuja al volver.
  frame ||= requestAnimationFrame(flush);
}

export function itemRemoved(item) {
  rows.get(item.key)?.li.remove();
  rows.delete(item.key);
  speeds.delete(item.key);
  dirty.delete(item);
  if (item.url) URL.revokeObjectURL(item.url);
  renderSections();
}

export function setOnline(value) {
  if (online === value) return;
  online = value;
  if (!manager) return;
  for (const item of [...manager.sends.values(), ...manager.receives.values()]) itemChanged(item);
}

/** Cada medio segundo: velocidades y puntos en movimiento. */
export function tick() {
  if (!manager) return;
  const now = performance.now();
  const flowing = { send: false, receive: false };
  for (const item of [...manager.sends.values(), ...manager.receives.values()]) {
    if (isFinished(item) || !online) {
      speeds.delete(item.key);
      continue;
    }
    const speed = speeds.get(item.key) ?? { samples: [], rate: 0, movedAt: 0 };
    speeds.set(item.key, speed);
    const { samples } = speed;
    if (samples.length && item.transferred > samples.at(-1)[1]) speed.movedAt = now;
    samples.push([now, item.transferred]);
    // Promedio de los últimos segundos: quien envía avanza de a saltos (cada 1 MB confirmado).
    while (samples.length > 2 && now - samples[1][0] >= SPEED_WINDOW) samples.shift();
    const [since, bytes] = samples[0];
    speed.rate = now - since >= 900 && item.transferred > bytes ? ((item.transferred - bytes) * 1000) / (now - since) : 0;
    if (speed.movedAt && now - speed.movedAt < 2500) flowing[item.direction] = true;
    itemChanged(item);
  }
  $('link').dataset.sending = String(online && flowing.send);
  $('link').dataset.receiving = String(online && flowing.receive);
}

export function unsavedCount() {
  if (!manager) return 0;
  return [...manager.receives.values()].filter((item) => item.state === 'done' && !item.saved).length;
}

function save(url, name) {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

function download(item) {
  item.url ??= URL.createObjectURL(item.blob);
  save(item.url, cleanFileName(item.name));
  item.saved = true;
  itemChanged(item);
}

function downloadAll() {
  const complete = [...manager.receives.values()].filter((item) => item.state === 'done');
  const url = URL.createObjectURL(buildZip(complete));
  save(url, `p2p-share-${new Date().toISOString().slice(0, 10)}.zip`);
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
  for (const item of complete) {
    item.saved = true;
    itemChanged(item);
  }
}

// ───────────── textos ─────────────

export function addMessage({ text, mine }) {
  const li = document.createElement('li');
  li.className = `message${mine ? ' mine' : ''}`;
  const bubble = document.createElement('button');
  bubble.type = 'button';
  bubble.className = 'bubble';
  bubble.textContent = text;
  bubble.title = 'Tocar para copiar';
  const note = document.createElement('span');
  note.className = 'message-note';
  const label = mine ? 'Vos' : 'La otra persona';
  note.textContent = label;
  bubble.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      note.textContent = 'Copiado';
      setTimeout(() => (note.textContent = label), 1500);
    } catch {
      window.prompt('Copiá este texto:', text);
    }
  });
  li.append(bubble, note);
  // Si es solo una dirección web, ofrecer abrirla (nunca se abre sola).
  if (!mine && /^https?:\/\/\S+$/i.test(text.trim())) {
    const open = document.createElement('a');
    open.href = text.trim();
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    open.textContent = 'Abrir enlace';
    const wrapper = document.createElement('span');
    wrapper.className = 'message-note';
    wrapper.append(open);
    li.append(wrapper);
  }
  const list = $('messages');
  list.append(li);
  while (list.children.length > 50) list.firstElementChild.remove();
  $('messages-section').hidden = false;
  if (!mine) notify();
}

function notify() {
  if (document.visibilityState === 'hidden') document.title = `(${++unseen}) ${APP_TITLE}`;
}

// ───────────── arrastrar, pegar y elegir ─────────────

async function walk(entry, prefix, found) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    found.push({ file, path: prefix + file.name });
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    // readEntries entrega de a 100: hay que pedir hasta que no quede nada.
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return;
    for (const child of batch) await walk(child, `${prefix}${entry.name}/`, found);
  }
}

async function droppedFiles(transfer) {
  // Hay que pedir las entradas antes de cualquier "await", o el navegador las descarta.
  const items = [...transfer.items]
    .filter((item) => item.kind === 'file')
    .map((item) => ({ entry: item.webkitGetAsEntry?.(), file: item.getAsFile() }));
  const found = [];
  for (const { entry, file } of items) {
    try {
      if (entry) await walk(entry, '', found);
      else if (file) found.push({ file, path: file.name });
    } catch (error) {
      console.warn('No se pudo leer', entry?.name, error.message);
    }
  }
  return found;
}

const fromInput = (input) =>
  [...input.files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

/**
 * @param {TransferManager} transfers
 * @param {{create, join, leave, sasYes, sasNo, send, text}} actions
 */
export function init(transfers, actions) {
  manager = transfers;
  const canSend = () => phase === 'ready';

  $('create').addEventListener('click', actions.create);
  $('join-form').addEventListener('submit', (event) => {
    event.preventDefault();
    actions.join($('join-code').value);
  });
  $('join-code').addEventListener('input', () => joinError(false));
  $('leave').addEventListener('click', actions.leave);
  $('copy-link').addEventListener('click', (event) => copy(invite.url, event.currentTarget));
  $('copy-code').addEventListener('click', (event) => copy(invite.code, event.currentTarget));
  $('share-link').addEventListener('click', () => {
    navigator.share({ title: APP_TITLE, url: invite.url }).catch(() => {});
  });
  $('sas-yes').addEventListener('click', actions.sasYes);
  $('sas-no').addEventListener('click', actions.sasNo);

  // En pantallas táctiles no se arrastra, y elegir carpetas no suele funcionar.
  const touch = matchMedia('(pointer: coarse)').matches;
  if (touch) $('drop-title').textContent = 'Elegí qué querés mandar';
  $('pick-folder').hidden = touch || !('webkitdirectory' in HTMLInputElement.prototype);
  $('pick-files').addEventListener('click', () => $('file-input').click());
  $('pick-folder').addEventListener('click', () => $('folder-input').click());
  for (const id of ['file-input', 'folder-input']) {
    $(id).addEventListener('change', (event) => {
      if (canSend()) actions.send(fromInput(event.target));
      event.target.value = '';
    });
  }

  $('message-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('message');
    const text = input.value.trim();
    if (text && canSend() && (await actions.text(text))) input.value = '';
  });

  // Soltar algo fuera de la zona no debe hacer que el navegador lo abra y se pierda todo.
  let depth = 0;
  const carriesFiles = (event) => event.dataTransfer?.types.includes('Files');
  const highlight = (on) => $('drop').classList.toggle('over', on && canSend());
  window.addEventListener('dragenter', (event) => {
    if (carriesFiles(event)) highlight(++depth > 0);
  });
  window.addEventListener('dragleave', (event) => {
    if (carriesFiles(event)) highlight(--depth > 0);
  });
  window.addEventListener('dragover', (event) => {
    if (event.target.matches?.('input') && !carriesFiles(event)) return;
    event.preventDefault();
    if (carriesFiles(event)) event.dataTransfer.dropEffect = canSend() ? 'copy' : 'none';
  });
  window.addEventListener('drop', async (event) => {
    if (event.target.matches?.('input') && !carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    highlight(false);
    if (!carriesFiles(event) || !canSend()) return;
    const found = await droppedFiles(event.dataTransfer);
    if (found.length && canSend()) actions.send(found);
  });
  window.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length || !canSend()) return;
    event.preventDefault();
    actions.send(files.map((file) => ({ file, path: file.name })));
  });

  for (const id of ['sent', 'received']) {
    $(id).addEventListener('click', (event) => {
      const button = event.target.closest('button[data-action]');
      if (!button) return;
      const { action, key } = button.dataset;
      const item = manager.sends.get(key) ?? manager.receives.get(key);
      if (!item) return;
      if (action === 'download') download(item);
      else if (action === 'delete') {
        if (item.saved || window.confirm(`¿Borrar "${item.name}"? Todavía no lo descargaste.`)) manager.remove(key);
      } else if (action === 'remove') manager.remove(key);
      else manager[action](key);
    });
  }
  $('download-all').addEventListener('click', downloadAll);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    unseen = 0;
    document.title = APP_TITLE;
  });
}
