import { coverLetterSettingsSchema, type CoverLetterSettings } from "../apply/cover-letter.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export function listCoverLetterSettings({ db = getDb() }: DbOption = {}): Map<number, CoverLetterSettings> {
  const rows = db.prepare("SELECT queue_id, settings_json FROM apply_cover_letter_settings").all() as
    { queue_id: number; settings_json: string }[];
  return new Map(rows.map((row) => [row.queue_id, coverLetterSettingsSchema.parse(JSON.parse(row.settings_json))]));
}

export function saveCoverLetterSettings(id: number, settings: CoverLetterSettings, { db = getDb() }: DbOption = {}): boolean {
  const result = db.prepare(`
    INSERT INTO apply_cover_letter_settings (queue_id, settings_json)
    SELECT id, ? FROM apply_queue WHERE id = ? AND state <> 'done'
    ON CONFLICT (queue_id) DO UPDATE SET settings_json = excluded.settings_json
  `).run(JSON.stringify(coverLetterSettingsSchema.parse(settings)), id);
  return result.changes > 0;
}
