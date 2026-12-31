// The Linux launcher passes only already-bound loopback listeners to Node.
import { startFrontDoor } from './front-door.mjs';

const [dir, ipv4, ipv6] = process.argv.slice(2);
const door = await startFrontDoor({ dir, ipv4: Number(ipv4), ipv6: Number(ipv6) });
if (!door.already) {
  process.once('SIGINT', door.close);
  process.once('SIGTERM', door.close);
}
