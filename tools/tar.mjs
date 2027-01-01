// data.tar.gz of a release. Written and read here, so that the same files always give the same bytes: no time, no owner, a
// fixed mode, names in order. Holds plain files only.
import { gunzipSync, gzipSync } from 'node:zlib';

const BLOCK = 512;
// What a release may hold; reading refuses any other name, so nothing can point outside the folder it is read into.
const NAME = /^(?:(?:migrations|seed)\/[A-Za-z0-9_-]+\.sql|schema\.sql)$/;

const octal = (n, width) => `${n.toString(8).padStart(width - 1, '0')}\0`;

function header(name, size) {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100);
  h.write(octal(0o644, 8), 100);
  h.write(octal(0, 8), 108); // uid
  h.write(octal(0, 8), 116); // gid
  h.write(octal(size, 12), 124);
  h.write(octal(0, 12), 136); // mtime
  h.write('        ', 148); // the checksum counts as blanks
  h.write('0', 156);
  h.write('ustar\x0000', 257);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** files: Map of name → Buffer. */
export function pack(files) {
  const parts = [];
  for (const name of [...files.keys()].sort()) {
    const body = files.get(name);
    if (!NAME.test(name)) throw new Error(`${name}: not a name a release holds`);
    parts.push(header(name, body.length), body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

/** The files of a data.tar.gz as a Map of name → Buffer. */
export function unpack(gz) {
  const tar = gunzipSync(gz);
  const files = new Map();
  for (let at = 0; at + BLOCK <= tar.length && tar[at]; ) {
    const name = tar.toString('utf8', at, at + 100).replace(/\0.*$/s, '');
    const size = parseInt(tar.toString('ascii', at + 124, at + 135), 8);
    if (!NAME.test(name) || tar.toString('ascii', at + 156, at + 157) !== '0') {
      throw new Error(`data.tar.gz holds ${JSON.stringify(name)}, which a release does not`);
    }
    files.set(name, tar.subarray(at + BLOCK, at + BLOCK + size));
    at += BLOCK + size + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  return files;
}
