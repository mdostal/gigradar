// gigradar's binding of the Experience Graph (src/lib/experience-graph/) to
// its own SQLite store. Existing importers keep using this path.
import { configureExperienceGraphStorage } from "../experience-graph/storage.js";
import { getDb, withTransaction } from "./db.js";

configureExperienceGraphStorage({ defaultDb: getDb, withTransaction });

export * from "../experience-graph/index.js";
