import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fetchAndExtractLink, htmlToText } from "../profile-ingestion/extract.js";
import { addContent } from "../store/content.js";
import { MAX_CONTENT_BYTES, type ContentConfig, type ContentItem } from "./schema.js";

const run = promisify(execFile);
const plain = new Set([".md", ".txt", ".csv", ".html", ".htm"]);
const office = new Set([".doc", ".docx", ".odt", ".rtf"]);
const options = { timeout: 30_000, maxBuffer: MAX_CONTENT_BYTES };

export function supportsContentFile(name: string): boolean {
  const extension = extname(name).toLowerCase();
  return plain.has(extension) || office.has(extension) || extension === ".pdf";
}

export async function extractPdfText(bytes: Buffer): Promise<string> {
  const child = execFile("pdftotext", ["-layout", "-", "-"], options);
  const output = new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (Buffer.byteLength(text) > MAX_CONTENT_BYTES) child.kill();
    });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(text) : reject(new Error("Poppler could not extract the PDF")));
  });
  child.stdin?.on("error", () => { /* A failed child may close its input early. */ });
  child.stdin?.end(bytes);
  return output;
}

export async function ingestContentFile(name: string, bytes: Buffer, source = basename(name), date?: string) {
  const extension = extname(name).toLowerCase();
  if (!supportsContentFile(name)) throw new Error("Unsupported document format");
  if (bytes.length > MAX_CONTENT_BYTES) throw new Error("File exceeds 1 MiB");

  let text: string;
  if (plain.has(extension)) {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (extension === ".html" || extension === ".htm") text = htmlToText(text);
  } else if (extension === ".pdf") {
    text = await extractPdfText(bytes);
  } else {
    const directory = await mkdtemp(join(tmpdir(), "gigradar-content-"));
    try {
      const file = join(directory, "document" + extension);
      await writeFile(file, bytes, { mode: 0o600 });
      await run("soffice", [
        `-env:UserInstallation=${pathToFileURL(join(directory, "office")).href}`,
        "--headless", "--convert-to", "txt:Text (encoded):UTF8", "--outdir", directory, file,
      ], options).catch(() => { throw new Error("LibreOffice could not convert this document"); });
      const converted = join(directory, "document.txt");
      if ((await lstat(converted)).size > MAX_CONTENT_BYTES) throw new Error("Converted text exceeds 1 MiB");
      text = await readFile(converted, "utf8");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  return addContent({ title: basename(name).slice(0, 200), kind: "document", source, date, text });
}

type ImportResult = { items: ContentItem[]; errors: { source: string; message: string }[] };

export async function ingestContentUrl(seed: string): Promise<ImportResult> {
  const root = new URL(seed);
  if (!["http:", "https:"].includes(root.protocol) || root.username || root.password) {
    throw new Error("Use a public HTTP or HTTPS URL without credentials");
  }
  root.hash = "";
  const queue = new Set([root.href]);
  const result: ImportResult = { items: [], errors: [] };
  for (const source of queue) {
    try {
      const page = await fetchAndExtractLink(source, true);
      if ("warning" in page) throw new Error(page.warning);
      if (page.text.trim()) {
        result.items.push(addContent({ title: source.slice(0, 200), kind: "site", source, text: page.text }));
      }
      for (const href of page.links ?? []) {
        if (queue.size >= 20) break;
        if (!URL.canParse(href, source)) continue;
        const url = new URL(href, source);
        if (url.origin !== root.origin || url.username || url.password || url.href.length > 2048) continue;
        url.hash = "";
        queue.add(url.href);
      }
    } catch (error) {
      result.errors.push({ source, message: error instanceof Error ? error.message : "Unable to import page" });
    }
  }
  return result;
}

export async function refreshContentSources(sources: NonNullable<ContentConfig["sources"]>): Promise<ImportResult> {
  const result: ImportResult = { items: [], errors: [] };
  async function walk(path: string): Promise<void> {
    try {
      const stat = await lstat(path);
      if (stat.isDirectory()) {
        for (const entry of await readdir(path)) {
          if (!entry.startsWith(".")) await walk(join(path, entry));
        }
      } else if (stat.isFile() && supportsContentFile(path)) {
        if (stat.size > MAX_CONTENT_BYTES) throw new Error("File exceeds 1 MiB");
        result.items.push(await ingestContentFile(path, await readFile(path), path, stat.mtime.toISOString().slice(0, 10)));
      }
    } catch (error) {
      result.errors.push({ source: path, message: error instanceof Error ? error.message : "Unable to import file" });
    }
  }

  for (const source of sources) {
    if (source.type === "folder") await walk(resolve(source.path));
    else {
      try {
        const imported = await ingestContentUrl(source.url);
        for (const item of imported.items) result.items.push(item);
        for (const error of imported.errors) result.errors.push(error);
      } catch {
        result.errors.push({ source: source.url, message: "Invalid public URL" });
      }
    }
  }
  return result;
}
