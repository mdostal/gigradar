// Passed directly to Playwright. Only the selected values leave the page.
export function readLaddersSettings(target: string) {
  if (location.origin + location.pathname !== target ||
      document.querySelector('input[type=password], form[action*="login"], form[action*="sign-in"]') ||
      /^(404|page not found|sign in|log in)\b/i.test(document.querySelector("h1")?.textContent?.trim() ?? "")) {
    return null;
  }
  if (location.pathname === "/account-info") {
    for (const input of document.querySelectorAll<HTMLInputElement>("form input")) {
      if (!["text", "number", "tel"].includes(input.type || "text")) continue;
      const labels = Array.from(input.labels ?? [], label => label.textContent);
      const home = [input.name, input.id, input.getAttribute("aria-label"), ...labels]
        .some(label => /^home[ _-]*(zip([ _-]*code)?|postal[ _-]*code)\s*[:*]?$/i.test(label?.trim() ?? ""));
      if (!home) continue;
      const zip = input.value.trim();
      return /^\d{5}(-\d{4})?$/.test(zip) ? { zip: zip.slice(0, 5) } : null;
    }
    return null;
  }
  if (location.pathname !== "/my-resume") return null;
  const resumes = [];
  for (const row of document.querySelectorAll("[data-resume], .resume-item, .resume-card, tr, li")) {
    const name = row.querySelector("[data-resume-name], .resume-name, .file-name")?.textContent?.trim();
    const date = row.querySelector("[data-upload-date], .upload-date, time");
    const uploaded = (date?.getAttribute("datetime") ?? date?.textContent)?.trim();
    if (!name && !date) continue;
    if (!name && !row.matches("[data-resume], .resume-item, .resume-card")) continue;
    if (!name || name.length > 255 || !uploaded || uploaded.length > 60 || !/\d/.test(uploaded)) return null;
    resumes.push({ name, uploaded });
  }
  return resumes.length || document.querySelector("[data-no-resumes], .no-resumes") ? { resumes } : null;
}
