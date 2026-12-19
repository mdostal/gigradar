import { trackerIdPattern } from "@/lib/trackers/id";

export function TrackerIntegrationPrompt({ sourceId, showSource = false }: { sourceId: string; showSource?: boolean }) {
  if (!trackerIdPattern.test(sourceId)) return null;
  return (
    <details className="my-2 rounded-md border border-theme-surface-border p-2 text-sm text-theme-text">
      <summary className="cursor-pointer">
        {showSource && `${sourceId} · `}Integrate tracking for this board?
      </summary>
      <p className="mt-2">Save the source and capture a board login first. From your gigradar checkout, run:</p>
      <code className="block overflow-x-auto py-2">{`npm run tracker:scaffold -- ${sourceId} --url <applications-page-url>`}</code>
    </details>
  );
}
