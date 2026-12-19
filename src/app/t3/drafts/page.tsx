import { getGig, listDrafts } from "@/lib/store";
import { DraftReview } from "@/app/drafts/draft-editor";

export const dynamic = "force-dynamic";

export default function DraftsPage() {
  const drafts = listDrafts({ status: "draft" }).map(({ gigKey, content }) => ({
    gigKey,
    title: getGig(gigKey)?.title ?? gigKey,
    coverText: content.coverText,
    answers: content.answers,
    warnings: content.warnings,
  }));
  return <DraftReview drafts={drafts} />;
}
