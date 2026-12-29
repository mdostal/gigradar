// One key per hiring post, whatever form its link has. Only the SHA-256 is
// stored, so an erased post is still known without keeping its link.
import { createHash } from "node:crypto";

const TRACKING = /^(utm_\w+|fbclid|gclid|igshid|mc_[ce]id|trk\w*|trackingId|lipi|rcm|ref|ref_src)$/i;

function canonical(link: string): string {
  let url: URL;
  try { url = new URL(link); } catch { throw new Error("the post link is not a link"); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("the post link must be an http(s) link without user name or password");
  }
  const host = url.host.replace(/^(www|m|mobile)\./, "");
  const path = url.pathname.replace(/%3A/gi, ":").replace(/\/+$/, "");
  const linkedin = /(^|\.)linkedin\.com$/.test(host);
  if (linkedin) {
    // The same number means another post under another kind, so the kind stays in the key.
    const id = [...`${path} ${url.searchParams.get("highlightedUpdateUrn") ?? ""}`.matchAll(/(?<![a-z0-9])(activity|share|ugcPost)[:-](\d{10,})/gi)].at(-1);
    if (id) return `linkedin:${id[1]!.toLowerCase()}:${id[2]}`;
  }
  // X and Reddit name the post by its id; the rest of the path and every parameter only vary.
  const status = /(^|\.)(x|twitter)\.com$/.test(host) && /\/status(?:es)?\/(\d+)/.exec(path);
  if (status) return `x:${status[1]}`;
  const reddit = /(^|\.)reddit\.com$/.test(host);
  if (reddit && /^\/(r|u|user)\/[^/]+\/s\//i.test(path)) throw new Error("the link is a share link; open it and copy the link of the post itself");
  const thread = reddit ? /^(?:\/(?:r|u|user)\/[^/]+)?\/(?:comments|gallery)\/(\w+)(?:\/[^/]*\/(\w+))?/i.exec(path) : host === "redd.it" ? /^\/(\w+)$/.exec(path) : null;
  if (thread) return `reddit:${thread[1]}:${thread[2] ?? url.searchParams.get("comment") ?? ""}`.toLowerCase(); // a comment is a post of its own
  if ((!path && !url.search) || (linkedin && /^\/(feed|search)(\/|$)/.test(path))) {
    throw new Error("the link names a page, not one post; copy the link of the post itself");
  }
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  return `${host}${path}?${url.searchParams}`;
}

export function postKey(link: string): string {
  return createHash("sha256").update(canonical(link)).digest("hex");
}
