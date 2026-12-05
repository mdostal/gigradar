"use server";

import { analyzeFeedback, MAX_FEEDBACK_LENGTH } from "@/lib/metrics/feedback-analysis";
import { feedbackTexts } from "@/lib/metrics/feedback";
import { METRICS_DATE_RANGE_OPTIONS, type MetricsDateRange } from "@/lib/metrics/metrics-calc";
import { loadMetricsData } from "../metrics-data";

export async function analyzeMetricsFeedback(range: MetricsDateRange, text: string) {
  if (!METRICS_DATE_RANGE_OPTIONS.some((option) => option.value === range)
    || typeof text !== "string" || text.length > MAX_FEEDBACK_LENGTH) {
    throw new Error("Invalid feedback request");
  }
  const { gigs, applications, history } = loadMetricsData();
  return analyzeFeedback(feedbackTexts(gigs, applications, history, range, Date.now()), text);
}
