import { exchangeIncidents } from "../src/lib/forensics/incident-file.js";

const path = process.env.GIGRADAR_INCIDENT_FILE;
if (!path) throw new Error("Set GIGRADAR_INCIDENT_FILE to a private JSONL file");
console.log(exchangeIncidents(process.argv[2] ?? "", path), "incidents");
