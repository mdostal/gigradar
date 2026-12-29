// Shared by the client-safe account registry, the source and the tracker.
export const talenthopOrigin = "https://www.talenthop.com";
const root = talenthopOrigin + "/candidates-dashboard";
export const talenthopPages = {
  dashboard: root + "/dashboard",
  alerts: root + "/job-alerts",
  resumes: root + "/job-settings/resumes",
  tracker: root + "/job-tracker",
};

// Retain legacy job links in saved pages and install-specific feeds.
export const talenthopListing = /^\/(?:apply-with-ai\/|jobs?\/(?=[a-z0-9-]*\d)(?=[a-z0-9-]{4,}))([a-z0-9][a-z0-9_-]*)\/?$/i;
