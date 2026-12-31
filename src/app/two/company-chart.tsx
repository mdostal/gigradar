// Who is who at the company, the main part of a Two for today card. A nested
// list, so it reads in order without the lines; what is guessed says so in words.
import { shortChart, type Chart, type ChartNode } from "@/lib/two-today/company-map";
import { dayWords, Out, profileLink } from "./parts";

function Person({ node }: { node: ChartNode }) {
  const { person, place, marks } = node;
  const profile = profileLink(person);
  const first = place === "first";
  return (
    <div className={`rounded-md border px-3 py-2 ${first ? "border-2 border-brand-accent bg-brand-bg" : "border-brand-border bg-brand-bg"}`}>
      {place && <p className={`text-xs font-semibold ${first ? "text-brand-text" : "text-brand-text-dim"}`}>{first ? "Contact first" : "Second option"}</p>}
      <p className="break-words text-sm">
        <span className="font-medium">{profile ? <Out href={profile} label={`LinkedIn profile of ${person.name}`}>{person.name}</Out> : person.name}</span>
        <span className="text-brand-text-dim">, {person.role ?? "role not known"}</span>
      </p>
      {marks.length > 0 && (
        <ul className="mt-1 flex flex-wrap gap-1 text-xs" aria-label={`About ${person.name}`}>
          {marks.map((mark) => <li key={mark.label} className={`rounded border px-1.5 py-0.5 ${mark.guessed ? "border-dashed border-brand-text-dim text-brand-text-dim" : "border-brand-text-dim text-brand-text"}`}>{mark.label}{mark.guessed && " (guessed)"}</li>)}
        </ul>
      )}
    </div>
  );
}

const elbow = "before:absolute before:left-0 before:top-0 before:h-6 before:w-3 before:rounded-bl before:border-b before:border-l before:border-brand-text-dim";
const down = "not-last:after:absolute not-last:after:left-0 not-last:after:top-0 not-last:after:h-full not-last:after:border-l not-last:after:border-brand-text-dim";

function Tree({ nodes, label, depth = 0 }: { nodes: ChartNode[]; label: string; depth?: number }) {
  return (
    <ul aria-label={label} className={depth === 0 ? "space-y-2" : "ml-2 sm:ml-4"}>
      {nodes.map((node) => (
        <li key={node.person.id} className={depth === 0 ? "" : `relative pl-3 pt-2 ${elbow} ${down} ${node.guessed ? "before:border-dashed" : ""}`}>
          {depth > 0 && node.guessed && <p className="pb-0.5 pl-1 text-xs text-brand-text-dim">Guessed line</p>}
          <Person node={node} />
          {node.reports.length > 0 && <Tree nodes={node.reports} label={`Report to ${node.person.name}`} depth={depth + 1} />}
          {node.hidden > 0 && <p className="ml-2 pl-3 pt-1 text-xs text-brand-text-dim sm:ml-4">And {node.hidden} more who report to {node.person.name}</p>}
        </li>
      ))}
    </ul>
  );
}

function People({ chart }: { chart: Chart }) {
  return (
    <>
      {chart.roots.length > 0 && <Tree nodes={chart.roots} label={`Who reports to whom at ${chart.company}`} />}
      {chart.loose.length > 0 && (
        <div className={chart.roots.length > 0 ? "mt-3" : ""}>
          {chart.source && <p className="mb-1 text-xs text-brand-text-dim">Who they report to is not known</p>}
          <Tree nodes={chart.loose} label={`People at ${chart.company} whose place is not known`} />
        </div>
      )}
    </>
  );
}

export function CompanyChart({ chart }: { chart: Chart }) {
  const short = shortChart(chart);
  const dealframe = chart.mapUrl !== null && /(^|\.)dealframe\.ai$/i.test(new URL(chart.mapUrl).hostname);
  return (
    <section aria-label={`Who is who at ${chart.company}`} className="mt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h4 className="text-sm font-semibold">Who is who at {chart.company}</h4>
        {chart.mapUrl && <p className="text-sm max-sm:leading-[44px] max-sm:[&_a]:inline-block max-sm:[&_a]:min-h-11 max-sm:[&_a]:py-0"><Out href={chart.mapUrl} label={`Open the map of ${chart.company}${dealframe ? " in DealFrame" : ""}`}>{dealframe ? "Open the map in DealFrame" : "Open the map"}</Out></p>}
      </div>
      <p className="mb-2 text-xs text-brand-text-dim">
        {chart.source ? `From ${chart.source}${chart.asOf ? `, ${dayWords(chart.asOf)}` : ""}.` : "No chart of this company yet, so who reports to whom is not known. These are the people GigRadar knows there."}
        {chart.leftOut > 0 && ` ${chart.source} has ${chart.leftOut} more people.`}
      </p>
      <People chart={short ?? chart} />
      {short && (
        <details className="mt-2">
          <summary className="cursor-pointer py-2 text-sm max-sm:py-3">Show all {chart.total} people</summary>
          <People chart={chart} />
        </details>
      )}
    </section>
  );
}
