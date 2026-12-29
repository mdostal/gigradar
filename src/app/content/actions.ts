"use server";

import { revalidatePath } from "next/cache";
import { ContentConfigSchema, MAX_CONTENT_BYTES } from "@/lib/content/schema";
import { ingestContentFile, ingestContentUrl, refreshContentSources } from "@/lib/content/ingest";
import { readRawConfig } from "@/lib/config/save";
import { addContent, deleteContent, editContent } from "@/lib/store/content";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

export async function changeContent(_previous: string, form: FormData): Promise<string> {
  enterProfile(await renderedProfile());
  const get = (name: string) => String(form.get(name) ?? "");
  let message = "Content saved.";
  try {
    switch (get("action")) {
      case "paste":
        addContent({
          title: get("title"),
          kind: "note",
          source: `Paste: ${get("title").trim()}`,
          text: get("text"),
        });
        break;
      case "upload": {
        const file = form.get("file");
        if (!(file instanceof File) || file.size === 0 || file.size > MAX_CONTENT_BYTES) {
          return "Choose a document up to 1 MiB.";
        }
        await ingestContentFile(file.name, Buffer.from(await file.arrayBuffer()), `Upload: ${file.name}`);
        break;
      }
      case "crawl":
      case "refresh": {
        const result = get("action") === "crawl"
          ? await ingestContentUrl(get("url"))
          : await refreshContentSources(ContentConfigSchema.parse(readRawConfig().content ?? {}).sources ?? []);
        message = `${result.items.length} items available after import.`;
        if (result.errors.length) {
          message += ` ${result.errors.length} skipped. ${result.errors[0]?.message ?? ""}`;
        }
        break;
      }
      case "edit": {
        const useFor = get("useFor");
        if (useFor !== "both" && useFor !== "voice" && useFor !== "evidence") return "Choose a drafting use.";
        editContent(get("id"), {
          tags: get("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
          useFor,
          enabled: form.has("enabled"),
          neverQuote: form.has("neverQuote"),
        });
        break;
      }
      case "delete":
        deleteContent(get("id"));
        message = "Content deleted.";
        break;
      default:
        return "Choose a content action.";
    }
  } catch (error) {
    return error instanceof Error ? error.message : "Unable to change content.";
  }
  revalidatePath("/content");
  return message;
}
