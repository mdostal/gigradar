import { isStorageStateShape, readStorageStateFile } from "./browser-session.js";
import { writeStorageStateAtomically } from "./session-capture.js";
import { injectSecret } from "../pantheon/secrets.js";
import {
  PORTUNUS_SESSION_ACCOUNT,
  PORTUNUS_SESSION_TTL_SECONDS,
  readSessionViaPortunus,
  writeSessionViaPortunus,
  type SessionBackend,
  type SessionBackendId,
} from "./session-backend.js";

type BackendFactory = (sourceId: string, localPath?: string) => SessionBackend;

const backends: Record<SessionBackendId, BackendFactory> = {
  local: (sourceId, localPath) => {
    if (!localPath) {
      throw new Error(`Source "${sourceId}" is using the local session backend but no storageState path was supplied.`);
    }
    return {
      read: async () => readStorageStateFile(localPath),
      write: async (value) => writeStorageStateAtomically(localPath, value),
    };
  },
  portunus: (sourceId) => ({
    read: () => readSessionViaPortunus(sourceId, PORTUNUS_SESSION_ACCOUNT),
    write: (value) => writeSessionViaPortunus(sourceId, PORTUNUS_SESSION_ACCOUNT, value, PORTUNUS_SESSION_TTL_SECONDS),
  }),
  pantheon: (sourceId) => ({
    async read() {
      // A source ID is a single selector value, never a selector fragment.
      if (!/^[a-zA-Z0-9_-]+$/.test(sourceId)) {
        throw new Error("Invalid source ID for the Pantheon session backend.");
      }

      let value: unknown;
      try {
        const json = await injectSecret(`provider=${sourceId},kind=browser-session,project=gigradar`, "GIGRADAR_SESSION");
        value = JSON.parse(json);
      } catch {
        // Facade responses, transport errors, and JSON parse errors can contain secrets.
        throw new Error(`Could not load the Pantheon browser session for "${sourceId}". Check the vault entry and facade connection.`);
      }
      if (!isStorageStateShape(value)) {
        throw new Error(`The Pantheon browser session for "${sourceId}" has an invalid storageState shape.`);
      }
      return value;
    },
    async write() {
      throw new Error("The Pantheon session backend is read-only. Update the browser session in the vault.");
    },
  }),
};

export function openSessionBackend(sourceId: string, backend: SessionBackendId = "local", localPath?: string): SessionBackend {
  return backends[backend](sourceId, localPath);
}
