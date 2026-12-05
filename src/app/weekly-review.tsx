import type { Reference } from "@/lib/accounts/profile-audit-rules";
import { getWeeklyReview, listOpenReviewActions } from "@/lib/store/weekly-reviews";
import { ReviewActionControls } from "./weekly-review-actions";

function sourceLabel(source: Reference["source"]) {
  if ("accountId" in source) return `${source.accountId} · ${source.view}`;
  if ("config" in source) return source.config;
  if ("citations" in source) return source.citations.join(", ");
  return source.checkedAt;
}

function ReviewReference({ reference }: { reference: Reference }) {
  const label = sourceLabel(reference.source);
  const url = "url" in reference.source ? reference.source.url : undefined;
  return <div>{url ? <a className="underline" href={url}>{label}</a> : label} · {JSON.stringify(reference.value)}</div>;
}

export function WeeklyReviews({ slot }: { slot?: string }) {
  const { history, review } = getWeeklyReview(slot);
  if (!history.length) return null;
  return (
    <section aria-labelledby="weekly-review" className="mt-6 space-y-3 rounded-lg border p-4">
      <h2 id="weekly-review" className="text-lg font-semibold">Weekly account review</h2>
      <form action="/#weekly-review" className="flex flex-wrap gap-2 text-sm">
        <label htmlFor="review-week">Week of</label>
        <select id="review-week" name="reviewWeek" defaultValue={review?.slot ?? history[0]?.slot} className="rounded border bg-brand-surface">
          {history.map(({ slot }) => <option key={slot}>{slot}</option>)}
        </select>
        <button className="underline">View review</button>
      </form>
      {!review ? <p>Review unavailable.</p> : <>
        <p>Captured <time dateTime={review.takenAt}>{review.takenAt.slice(0, 10)}</time></p>
        {review.accounts.map((account) => (
          <article id={`review-account-${account.accountId}`} key={account.accountId} className="space-y-2 border-t py-3">
            <h3 className="font-semibold">{account.label} · {account.platform}</h3>
            {account.needsHuman && <details open>
              <summary className="cursor-pointer">Needs human capture</summary>
              <p>Open these pages in your signed-in browser and pass the saved HTML to the listed MCP tool.</p>
              {account.needsHuman.missing.map((surface) => <p key={surface}>Configure the {surface} page address first.</p>)}
              <ul className="space-y-2">
                {account.needsHuman.pages.map((page) => (
                  <li key={JSON.stringify([page.kind, page.url])}>
                    <a className="underline" href={page.url}>{page.label}</a>
                    <pre className="whitespace-pre-wrap break-all text-xs">{page.tool}({JSON.stringify(page.arguments)})</pre>
                  </li>
                ))}
              </ul>
            </details>}
            <p className="text-sm">{account.changes.length} changes · {account.findings.length} profile findings</p>
            {account.changes.length > 0 && <details>
              <summary className="cursor-pointer">What changed</summary>
              <ul>{account.changes.map(({ description, url }, i) => (
                <li key={i}><a className="underline" href={url}>{description}</a></li>
              ))}</ul>
            </details>}
            {account.findings.length > 0 && <details>
              <summary className="cursor-pointer">Profile findings</summary>
              <ul className="space-y-2">{account.findings.map(({ kind, field, observed, expected }, i) => (
                <li key={i}>
                  <strong>{field} · {kind}</strong>
                  <ReviewReference reference={observed} />
                  {expected && <ReviewReference reference={expected} />}
                </li>
              ))}</ul>
            </details>}
            {account.suggestions.length > 0 && <ol className="list-decimal space-y-2 pl-5">
              {account.suggestions.map((action) => <li key={action.id}>
                <a className="font-medium underline" href={action.url}>{action.title}</a> · {action.status}
                <p>{action.proposedText}</p>
                <p className="text-sm">{action.prep}</p>
                {action.status === "open" && <ReviewActionControls id={action.id} />}
              </li>)}
            </ol>}
          </article>
        ))}
        {review.improvementIdeas.length > 0 && <details>
          <summary className="cursor-pointer">GigRadar improvement ideas</summary>
          <ul className="space-y-2">{review.improvementIdeas.map((idea, i) => (
            <li key={i}>{idea.accountId} · {idea.url
              ? <a className="underline" href={idea.url}>{idea.description}</a>
              : idea.description}</li>
          ))}</ul>
        </details>}
      </>}
    </section>
  );
}

export function WeeklyReviewToday() {
  const actions = listOpenReviewActions();
  const { review } = getWeeklyReview();
  const needsHuman = review?.accounts.filter((account) => account.needsHuman) ?? [];
  if (!actions.length && !needsHuman.length) return null;
  return (
    <section aria-labelledby="weekly-review-today" className="mt-4 space-y-2 rounded-lg border p-4">
      <h2 id="weekly-review-today" className="font-semibold"><a href="/#weekly-review" className="underline">Weekly account actions</a></h2>
      {needsHuman.map(({ accountId, label }) => (
        <p key={accountId}><a href={`/#review-account-${accountId}`} className="underline">{label} needs human capture</a></p>
      ))}
      <ul className="divide-y">{actions.map((action) => (
        <li key={action.id} className="py-2">
          <a href={action.url} className="font-medium underline">{action.title}</a> · {action.status}
          <p>{action.proposedText}</p>
          <p className="text-sm">{action.prep}</p>
          <ReviewActionControls id={action.id} />
        </li>
      ))}</ul>
    </section>
  );
}
