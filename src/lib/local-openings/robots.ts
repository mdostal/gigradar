// A small robots.txt reader for the `employer-page` adapter (PANT-3982).
//
// Picks the group for gigradar's user agent (falling back to `*`) and
// applies the longest matching Allow/Disallow rule, `*` and `$` included, as
// RFC 9309 describes. Pure: the caller fetches robots.txt.

export const LOCAL_OPENINGS_USER_AGENT = "gigradar";

interface Rule { allow: boolean; pattern: string }

function groups(text: string): Map<string, Rule[]> {
  const out = new Map<string, Rule[]>();
  let agents: string[] = [];
  let inRules = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (key === "user-agent") {
      if (inRules) { agents = []; inRules = false; }
      agents.push(value.toLowerCase());
      for (const a of agents) if (!out.has(a)) out.set(a, []);
    } else if (key === "allow" || key === "disallow") {
      inRules = true;
      if (key === "disallow" && !value) continue;
      for (const a of agents) out.get(a)!.push({ allow: key === "allow", pattern: value });
    }
  }
  return out;
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const re = new RegExp("^" + body.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + (anchored ? "$" : ""));
  return re.test(path);
}

/** True when robots.txt lets `userAgent` read `url`. An empty or missing robots.txt allows everything. */
export function robotsAllows(robotsTxt: string, url: string, userAgent = LOCAL_OPENINGS_USER_AGENT): boolean {
  const all = groups(robotsTxt);
  const ua = userAgent.toLowerCase();
  const own = [...all.keys()].find((a) => a !== "*" && ua.includes(a));
  const rules = (own ? all.get(own) : all.get("*")) ?? [];
  const u = new URL(url);
  let path = u.pathname + u.search;
  try { path = decodeURIComponent(u.pathname) + u.search; } catch { /* keep the encoded path */ }
  let best: Rule | null = null;
  for (const rule of rules) {
    if (!matches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best ? best.allow : true;
}
