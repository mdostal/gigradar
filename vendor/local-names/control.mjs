// A private socket doubles as the startup lock. Only its owner publishes
// state. Never signal a pid from disk (it may have been recycled).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ensureDir, registryDir } from './registry.mjs';

function endpoint(dir) {
  const file = path.resolve(ensureDir(dir), '.fd');
  // Unix socket paths can be silently truncated by libuv.
  if (Buffer.byteLength(file) > (process.platform === 'darwin' ? 103 : 107))
    throw new Error('Local names folder path too long for control socket');
  return file;
}

export function control(command, dir = registryDir()) {
  const file = endpoint(dir);
  return new Promise((resolve, reject) => {
    const socket = net.connect(file, () => socket.write(command));
    let reply = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('Front door control timed out')));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      reply += chunk;
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(reply));
      } catch {
        reject(new Error('Invalid front door reply'));
      }
    });
    socket.on('error', (e) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(e.code)) resolve(null);
      else reject(e);
    });
  });
}

/** `tailnet()` answers the `tailnet` command, next to the state. */
export async function acquire(dir, status, stop, tailnet) {
  const file = endpoint(dir);
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.setTimeout(3000, () => socket.destroy());
    socket.once('data', async (data) => {
      try {
        const state = await status;
        if (state && data.toString() === 'stop') await stop();
        const more = state && data.toString() === 'tailnet' && (await tailnet?.());
        socket.end(JSON.stringify(more ? { ...state, tailnet: more } : state));
      } catch {
        socket.destroy();
      }
    });
  });
  const bind = () =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, () => {
        server.off('error', reject);
        resolve();
      });
    });
  for (let attempt = 0; ; attempt++) {
    try {
      await bind();
      return { release: () => server.close() };
    } catch (e) {
      if (e.code !== 'EADDRINUSE' || attempt >= 4) throw e;
      const before = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!before) continue;
      if (!before.isSocket()) throw e;
      const already = await control('status', dir);
      if (already) return { already };
      // SIGKILL leaves a socket on disk. Don't remove a replacement.
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.ino === before.ino) fs.unlinkSync(file);
    }
  }
}
