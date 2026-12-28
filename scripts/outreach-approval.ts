// Switches outreach approval through Votum on or off, and decides about replies that stayed held. For the owner.
//   npm run outreach:approval -- on --person alice@example.com --socket /…/votum.sock --opener-file /…/opener.token
//   npm run outreach:approval -- off | held | release <number> | drop <number>
import { outreachApprovalCommand } from "../src/lib/outreach/switch.js";

outreachApprovalCommand(process.argv.slice(2)).then(console.log, (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
