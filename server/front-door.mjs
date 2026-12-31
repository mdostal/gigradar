// Start the computer's shared front door if none runs, then exit. start.mjs
// runs this as its own process with a short list of environment variables:
// the front door outlives GigRadar and serves other programs, so it must get
// neither GigRadar's secrets nor the desktop app's NODE_OPTIONS, which would
// stop it together with the app.
import { ensureFrontDoor } from "../vendor/local-names/app.mjs";

const state = await ensureFrontDoor({ dir: process.argv[2], timeoutMs: 3000 });
process.exit(state ? 0 : 1);
