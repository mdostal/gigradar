import {
  getWorkboardSummary,
  listWorkboardEvents,
  listWorkboardItems,
  listWorkboardWidgets,
} from "@/lib/store/workboard";
import { WorkboardClient, type WorkboardTab } from "./workboard-client";

export const dynamic = "force-dynamic";

function parseInitialTab(raw: string | undefined): WorkboardTab {
  if (raw === "drafts" || raw === "custom" || raw === "shipped" || raw === "queue") {
    return raw;
  }
  return "queue";
}

export default async function WorkboardPage({
  searchParams,
}: {
  searchParams?: Promise<{ tab?: string }>;
}) {
  const params = searchParams ? await searchParams : {};
  const items = listWorkboardItems({ limit: 250 });
  const widgets = listWorkboardWidgets({ limit: 100 });
  const events = listWorkboardEvents({ limit: 120 });
  const summary = getWorkboardSummary();

  return (
    <WorkboardClient
      items={items}
      widgets={widgets}
      events={events}
      summary={summary}
      initialTab={parseInitialTab(params.tab)}
    />
  );
}
