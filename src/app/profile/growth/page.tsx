import { computeSkillBridge, findArchetype, type SkillBridgeItem, type SkillBridgeReport } from "@/lib/career-growth/skill-bridge";
import { readRawConfig } from "@/lib/config/save";
import type { Config } from "@/lib/types";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

// Single-user local app, no CDN — see src/app/page.tsx's header comment.
export const dynamic = "force-dynamic";

const BUCKETS: Array<{ key: "verified" | "rusty" | "bridge" | "delta"; title: string; blurb: string }> = [
  { key: "verified", title: "Verified", blurb: "Backed by evidence and recently practised." },
  { key: "rusty", title: "Rusty", blurb: "Backed by evidence, but not practised for a while." },
  { key: "bridge", title: "Bridges", blurb: "Not held directly; you said experience you have transfers to it." },
  { key: "delta", title: "Delta", blurb: "Nothing in your graph backs it yet. Unknown, not missing." },
];

function Item({ item }: { item: SkillBridgeItem }) {
  return (
    <li className="my-2">
      <p>
        {item.requirement} <span className="text-sm opacity-75">(weight {item.weight}{item.known ? `, ${item.known}` : ""})</span>
      </p>
      {item.evidence.map(({ source, passage }, index) => (
        <blockquote key={index} className="border-l pl-3 text-sm">
          {passage} <span className="opacity-75">({source})</span>
        </blockquote>
      ))}
      {item.bridges.map((bridge) => (
        <p key={bridge.edgeId} className="text-sm">
          From {bridge.from.name} ({bridge.relation}): {bridge.rationale}. <span className="opacity-75">{bridge.framing}</span>
        </p>
      ))}
    </li>
  );
}

function Report({ report }: { report: SkillBridgeReport }) {
  const { summary } = report;
  return (
    <section>
      <p className="my-2">
        {report.target.title ?? "Target"}: {report.target.requirements} requirements, {Math.round(summary.coverage * 100)}% covered ({summary.verified}{" "}
        verified, {summary.rusty} rusty, {summary.bridge} bridged, {summary.delta} delta).
      </p>
      {BUCKETS.map(({ key, title, blurb }) =>
        report[key].length ? (
          <details key={key} open className="my-3">
            <summary className="cursor-pointer font-medium">
              {title} ({report[key].length})
            </summary>
            <p className="text-sm opacity-75">{blurb}</p>
            <ul>{report[key].map((item) => <Item key={item.requirement} item={item} />)}</ul>
          </details>
        ) : null,
      )}
      {!!report.plan.length && (
        <>
          <h2 className="mt-4 text-xl font-semibold">Plan</h2>
          <ol className="list-decimal pl-6">
            {report.plan.map((step) => (
              <li key={step.requirement} className="my-2">
                {step.requirement}: {step.action} <span className="text-sm opacity-75">({step.effort})</span>
                <ul className="list-disc pl-6 text-sm">{step.steps.map((s, index) => <li key={index}>{s}</li>)}</ul>
              </li>
            ))}
          </ol>
        </>
      )}
      <p className="my-2 text-sm opacity-75">{report.note}</p>
    </section>
  );
}

/**
 * PANT-2180: the Career Growth / Skill-Bridge view. Compares the career
 * graph with a configured role archetype or a pasted job description; the
 * same deterministic engine as the MCP tool get_skill_bridge. Writes nothing.
 */
export default async function GrowthPage({ searchParams }: { searchParams: Promise<{ archetype?: string; title?: string; text?: string }> }) {
  const { archetype, title, text } = await searchParams;
  const archetypes = (readRawConfig() as Partial<Config>).careerGrowth?.archetypes ?? [];
  let report: SkillBridgeReport | null = null;
  let problem: string | null = null;
  if (archetype) {
    const found = findArchetype(archetypes, archetype);
    if (found) report = computeSkillBridge({ title: found.name, requirements: found.requirements });
    else problem = `No archetype "${archetype}" in careerGrowth.archetypes.`;
  } else if (text?.trim()) {
    report = computeSkillBridge({ title: title?.trim() || undefined, text });
  }
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-4xl p-6">
        <h1 className="text-2xl font-semibold">Career growth</h1>
        <p className="my-2 text-sm opacity-75">
          What a target role asks for, sorted by what your career graph can back: verified, rusty, bridged from experience you have, or not
          known yet.
        </p>
        {!!archetypes.length && (
          <form className="my-3 flex gap-2">
            <select name="archetype" defaultValue={archetype ?? ""} aria-label="Archetype" className="border p-1">
              {archetypes.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name}
                </option>
              ))}
            </select>
            <button type="submit" className="border px-3 py-1">
              Compare with archetype
            </button>
          </form>
        )}
        <form className="my-3">
          <input name="title" defaultValue={title ?? ""} placeholder="Role title (optional)" aria-label="Role title" className="w-full border p-1" />
          <textarea name="text" defaultValue={text ?? ""} rows={6} placeholder="Paste a job description" aria-label="Job description" className="my-1 w-full border p-1" />
          <button type="submit" className="border px-3 py-1">
            Compare with job description
          </button>
        </form>
        {problem && <p className="text-theme-tier-red">{problem}</p>}
        {report && <Report report={report} />}
      </main>
    </>
  );
}
