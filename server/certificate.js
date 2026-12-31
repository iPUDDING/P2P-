// Certificado autofirmado para usar HTTPS dentro de tu red (opción --https),
// armado con el módulo crypto de Node, sin dependencias.
import crypto from 'node:crypto';
import net from 'node:net';

const length = (n) => {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  for (let value = n; value > 0; value = Math.floor(value / 256)) bytes.unshift(value % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
// Codificación DER: etiqueta, largo y contenido.
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const octets = (content) => der(0x04, content);
const bitString = (content, unused = 0) => der(0x03, Buffer.from([unused]), content);

function oid(text) {
  const [first, second, ...rest] = text.split('.').map(Number);
  const bytes = [40 * first + second];
  for (const number of rest) {
    const group = [number & 0x7f];
    for (let n = number >>> 7; n > 0; n >>>= 7) group.unshift(0x80 | (n & 0x7f));
    bytes.push(...group);
  }
  return der(0x06, Buffer.from(bytes));
}

const utcTime = (date) =>
  der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));

function ipBytes(address) {
  if (net.isIPv4(address)) return Buffer.from(address.split('.').map(Number));
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = address.includes('::')
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  return Buffer.from(groups.flatMap((group) => {
    const value = parseInt(group, 16);
    return [value >> 8, value & 0xff];
  }));
}

const extension = (id, value, critical = false) =>
  sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), octets(value));

/**
 * @param {string[]} hosts nombres y direcciones IP con los que se va a entrar
 * @returns {{key: string, cert: string}} en formato PEM
 */
export function createSelfSignedCert(hosts, { days = 397, now = new Date() } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = sequence(oid('1.2.840.10045.4.3.2')); // ECDSA con SHA-256
  const name = sequence(der(0x31, sequence(oid('2.5.4.3'), der(0x0c, Buffer.from('P2P Share (local)')))));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;

  const altNames = hosts.map((host) =>
    net.isIP(host) ? der(0x87, ipBytes(host)) : der(0x82, Buffer.from(host, 'ascii')),
  );
  const extensions = sequence(
    extension('2.5.29.19', sequence(), true), //                       no es autoridad
    extension('2.5.29.15', bitString(Buffer.from([0x80]), 7), true), // firma digital
    extension('2.5.29.37', sequence(oid('1.3.6.1.5.5.7.3.1'))), //      servidor web
    extension('2.5.29.17', sequence(...altNames)),
  );
  const start = new Date(now.getTime() - 24 * 3600 * 1000);
  const end = new Date(now.getTime() + days * 24 * 3600 * 1000);
  const body = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // versión 3
    der(0x02, serial),
    algorithm,
    name,
    sequence(utcTime(start), utcTime(end)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, extensions),
  );
  const signature = crypto.sign('sha256', body, privateKey);
  const certificate = sequence(body, algorithm, bitString(signature));
  const pem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
