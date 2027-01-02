// Intentionally independent of Next, config, SQLite, schedulers and senders.
// A preview must remain safe even in an already-configured install.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixture = new URL("../demo/listings.json", import.meta.url);
const labels = { all: "All listings", match: "Matches", review: "Needs review", repost: "Reposts", scam: "Scam warnings", rejected: "Not a fit" };
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export function renderBoard(listings, filter = "all") {
  const selected = listings.filter((gig) => filter === "all" || gig.status === filter);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GigRadar — demo board</title><style>
  :root{color-scheme:light dark;font-family:system-ui,sans-serif;background:#101b21;color:#edf3ef}*{box-sizing:border-box}body{margin:0}main{max-width:1080px;margin:auto;padding:28px 20px 64px}header{border-bottom:1px solid #42534f;padding-bottom:24px}h1{font-size:clamp(2rem,5vw,3.25rem);letter-spacing:-.04em;margin:20px 0 12px}h2{font-size:1.2rem}p{line-height:1.6}.brand{font-weight:700;letter-spacing:.08em}.banner{padding:14px 18px;background:#263c33;border:1px solid #6ba88a;border-radius:10px;margin:20px 0}.muted{color:#bacbc5}.stats{display:flex;gap:28px;flex-wrap:wrap;margin:26px 0}.stats strong{font-size:1.8rem;display:block}nav{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0}a{color:#a8e4cc}nav a{padding:9px 12px;border:1px solid #536b62;border-radius:20px;text-decoration:none}nav a[aria-current]{background:#bcebd6;color:#10251b}article{border:1px solid #42534f;border-radius:12px;padding:18px 22px;margin:12px 0;background:#18272d}summary{cursor:pointer;line-height:1.7}summary strong{font-size:1.1rem}.row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.badge{font-size:.8rem;border:1px solid #769386;border-radius:5px;padding:3px 8px}.scam,.rejected{color:#ffc4bc;border-color:#bc776e}.repost,.review{color:#f5dba4;border-color:#b49b66}li{margin:8px 0;line-height:1.5}button{padding:9px 14px;border:1px solid #63736d;border-radius:6px;background:#27352f;color:#bcc7c0}footer{margin-top:28px;border-top:1px solid #42534f;padding-top:16px}a:focus-visible,summary:focus-visible{outline:3px solid #f5dba4;outline-offset:4px}
  </style></head><body><main><header><div class="brand">GIGRADAR / DEMO</div><h1>Your next role, with reasons.</h1><p class="muted">A sample search for remote contract and fractional work, up to 20 hours a week.</p><div class="banner"><strong>Demo mode · Sending is unavailable.</strong><br>All listings are made up. Your real data and settings are never loaded.</div></header>
  <div class="stats" aria-label="Board summary">${[ [listings.length, "sample listings"], [listings.filter(g => g.status === "match").length, "matches"], [listings.filter(g => g.status === "repost").length, "repost"], [listings.filter(g => g.status === "scam").length, "scam warning"] ].map(([n, label]) => `<div><strong>${n}</strong>${label}</div>`).join("")}</div>
  <nav aria-label="Filter listings">${Object.entries(labels).map(([key, label]) => `<a href="/?status=${key}"${filter === key ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav><h2>${escape(labels[filter])} · ${selected.length}</h2><p class="muted">Open a listing for its sample checks. Scores and warnings are illustrative, not live analysis.</p>
  ${selected.map(gig => `<article id="${escape(gig.id)}"><details><summary><span class="row"><strong>${escape(gig.title)}</strong><span class="badge ${escape(gig.status)}">${escape(labels[gig.status])}</span></span><span class="muted">${escape(gig.company)} · ${escape(gig.location)}</span></summary><p>${escape(gig.description)}</p><p><strong>${escape(gig.pay)}</strong> · ${escape(gig.hours)} · ${escape(gig.kind)}</p><p>Sample fit score: ${gig.score}/100</p><ul>${gig.reasons.map(reason => `<li>${escape(reason)}</li>`).join("")}</ul>${gig.repostOf ? `<p><a href="/?status=all#${escape(gig.repostOf)}">View the original listing</a></p>` : ""}<button disabled>Sending unavailable in demo</button></details></article>`).join("")}
  <footer class="muted">Read-only preview · No keys, accounts or live connections.<br>Stop with Ctrl-C. To set up your own search, exit the demo and run <code>npm run dev</code>.</footer></main></body></html>`;
}

export async function startDemo() {
  // mkdtemp creates a new directory; never accept a path pointing at user data.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-demo-"));
  fs.chmodSync(dataDir, 0o700);
  let server;
  try {
    fs.copyFileSync(fixture, path.join(dataDir, "listings.json"));
    fs.chmodSync(path.join(dataDir, "listings.json"), 0o600);
    const listings = JSON.parse(fs.readFileSync(path.join(dataDir, "listings.json"), "utf8"));
    server = http.createServer((req, res) => {
      const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'" };
      const reply = (code, body) => { res.writeHead(code, headers); res.end(req.method === "HEAD" ? undefined : body); };
      if (req.headers.host !== `127.0.0.1:${server.address().port}`) return reply(403, "This demo is available only at its printed local address.");
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        return reply(405, "Read-only demo. Sending and changes are unavailable.");
      }
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/") return reply(404, "No such demo page.");
      const filter = url.searchParams.get("status") || "all";
      if (!Object.hasOwn(labels, filter)) return reply(400, "Unknown demo filter.");
      headers["content-type"] = "text/html; charset=utf-8";
      reply(200, renderBoard(listings, filter));
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return {
      url: `http://127.0.0.1:${server.address().port}`,
      dataDir,
      close: async () => {
        await new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve());
          server.closeAllConnections();
        });
        fs.rmSync(dataDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    server?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

export async function runDemo(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: gigradar demo [--no-open]\nStarts an isolated, read-only sample board. Ctrl-C stops it.");
    return;
  }
  if (args.some(arg => arg !== "--no-open")) throw new Error("Usage: gigradar demo [--no-open]");
  const demo = await startDemo();
  console.log(`GigRadar demo: ${demo.url}\nDemo data: ${demo.dataDir}\nMade-up listings only. Sending is unavailable. Ctrl-C stops the demo.`);
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    await demo.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  if (!args.includes("--no-open")) {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
    const openArgs = process.platform === "win32" ? ["url.dll,FileProtocolHandler", demo.url] : [demo.url];
    const child = spawn(command, openArgs, { stdio: "ignore" });
    child.once("error", () => console.log(`Open ${demo.url} in your browser.`));
    child.once("exit", code => { if (code) console.log(`Open ${demo.url} in your browser.`); });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDemo().catch(error => { console.error(error.message); process.exitCode = 1; });
}
