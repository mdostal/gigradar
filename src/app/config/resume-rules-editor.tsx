import type { ResumeRecord, ResumeRule } from "@/lib/types";

export function ResumeRulesEditor({ resumes, rules, defaultId, onChange }: {
  resumes: ResumeRecord[];
  rules: ResumeRule[];
  defaultId: string;
  onChange: (rules: ResumeRule[], defaultId: string) => void;
}) {
  const fieldClass = "w-full rounded border border-theme-surface-border bg-theme-surface px-2 py-1";
  const options = (selected: string) => [
    ...(selected && !resumes.some((resume) => resume.id === selected)
      ? [<option key={selected} value={selected}>Missing resume ({selected})</option>]
      : []),
    ...resumes.map(({ id, label }) => <option key={id} value={id}>{label}</option>),
  ];

  return (
    <fieldset className="my-4 space-y-3 rounded border border-theme-surface-border p-3 text-sm">
      <legend className="font-medium">Resume rules</legend>
      <p>Rules run from top to bottom. A title pattern or keyword match selects the resume.</p>
      <label className="block">
        Default resume
        <select className={fieldClass} value={defaultId} onChange={(event) => onChange(rules, event.target.value)}>
          <option value="">No default</option>
          {options(defaultId)}
        </select>
      </label>
      {rules.map((rule, index) => {
        const update = (edits: Partial<ResumeRule>) =>
          onChange(rules.map((existing, i) => i === index ? { ...existing, ...edits } : existing), defaultId);
        return (
          <fieldset key={index} className="grid gap-2 rounded border border-theme-surface-border p-2 sm:grid-cols-2">
            <legend>Rule {index + 1}</legend>
            <label>
              Title pattern (regular expression)
              <input className={fieldClass} value={rule.pattern ?? ""} onChange={(event) => update({ pattern: event.target.value })} />
            </label>
            <label>
              Keywords (comma separated)
              <input className={fieldClass} value={rule.keywords?.join(",") ?? ""} onChange={(event) => update({ keywords: event.target.value.split(",") })} />
            </label>
            <label>
              Resume
              <select className={fieldClass} value={rule.resumeId} onChange={(event) => update({ resumeId: event.target.value })}>
                {options(rule.resumeId)}
              </select>
            </label>
            <label>
              Note
              <input className={fieldClass} value={rule.note ?? ""} onChange={(event) => update({ note: event.target.value })} />
            </label>
            <div className="flex gap-3">
              <button type="button" disabled={index === 0} className="underline disabled:opacity-50" onClick={() => {
                const reordered = [...rules];
                [reordered[index - 1], reordered[index]] = [reordered[index]!, reordered[index - 1]!];
                onChange(reordered, defaultId);
              }}>Move up</button>
              <button type="button" className="underline" onClick={() => onChange(rules.filter((_, i) => i !== index), defaultId)}>Remove rule</button>
            </div>
          </fieldset>
        );
      })}
      <button type="button" disabled={resumes.length === 0} className="underline disabled:opacity-50" onClick={() =>
        onChange([...rules, { resumeId: resumes[0]!.id }], defaultId)
      }>Add rule</button>
    </fieldset>
  );
}
