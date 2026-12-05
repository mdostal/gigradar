import { listPipeline } from "@/lib/apply/interview-rounds";
import { formatInZone } from "@/lib/apply/zoned-time";
import { NextStep, STAGE_LABEL } from "../pipeline/next-step";
import styles from "./today.module.css";

export function InterviewActions() {
  const entries = listPipeline().filter(({ nextStep }) => nextStep.kind !== "await-reply" && nextStep.kind !== "next-round");
  if (!entries.length) return null;
  return (
    <section aria-labelledby="interview-actions-heading" className={styles.inboxFollowups}>
      <h2 id="interview-actions-heading">Interview actions</h2>
      <ul>
        {entries.map((entry) => (
          <li key={entry.gigKey} className="mb-3">
            <p className="font-semibold">
              {entry.title}{entry.company && ` · ${entry.company}`} · {STAGE_LABEL[entry.stage] ?? entry.stage}
            </p>
            {entry.nextStep.at && entry.nextStep.timeZone && (
              <time dateTime={entry.nextStep.at}>{formatInZone(entry.nextStep.at, entry.nextStep.timeZone)}</time>
            )}
            <NextStep entry={entry} />
          </li>
        ))}
      </ul>
    </section>
  );
}
