import fs from "node:fs";
import path from "node:path";
import { getDefaultDataDir } from "../store/path.js";
import { trackerIdPattern } from "./id.js";
import { trackerRecipe, type TrackerRecipe } from "./recipe.js";

export function trackerRecipeDirectory(): string {
  return path.join(getDefaultDataDir(), "trackers");
}

export function localTrackerRecipes(): TrackerRecipe[] {
  const directory = trackerRecipeDirectory();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  return entries.flatMap((entry) => {
    const id = entry.name.slice(0, -5);
    if (!entry.isFile() || !entry.name.endsWith(".json") || !trackerIdPattern.test(id)) return [];
    try {
      const recipe = trackerRecipe.safeParse(JSON.parse(fs.readFileSync(path.join(directory, entry.name), "utf8")));
      if (recipe.success && recipe.data.id === id) return [recipe.data];
    } catch {
      // A broken user recipe must not take down other trackers.
    }
    console.warn(`Ignoring invalid local tracker recipe for ${id}.`);
    return [];
  });
}
