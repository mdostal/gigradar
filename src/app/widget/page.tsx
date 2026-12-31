import { buildLivingList } from "@/lib/living-list";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { LivingList } from "../components/living-list/living-list";

export const dynamic = "force-dynamic";

export default function WidgetPage() {
  const snapshot = buildLivingList();
  return (
    <main className="mx-auto max-w-md p-3">
      <RenderedProfileMarker />
      <LivingList initialSnapshot={snapshot} variant="widget" />
    </main>
  );
}
