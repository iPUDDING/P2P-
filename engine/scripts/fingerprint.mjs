// Huella del contenido de una carpeta (sin importar los finales de línea), para comparar dos armados.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2]);
const names = fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.relative(root, path.join(e.parentPath, e.name)).replaceAll('\\', '/')).sort();
const groups = new Map();
for (const name of names) {
  let data = fs.readFileSync(path.join(root, name));
  if (!data.includes(0)) data = Buffer.from(data.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
  const parts = name.split('/');
  const group = parts.slice(0, parts[1] === 'node_modules' ? 3 : 2).join('/');
  if (!groups.has(group)) groups.set(group, crypto.createHash('sha256'));
  groups.get(group).update(`${name}\0${crypto.createHash('sha256').update(data).digest('hex')}\n`);
}
const list = [...groups].map(([group, hash]) => `${group} ${hash.digest('hex').slice(0, 16)}`);
if (process.argv.includes('--detalle')) console.log(list.join('\n'));
console.log(`${names.length} archivos, huella ${crypto.createHash('sha256').update(list.join('\n')).digest('hex')}`);
