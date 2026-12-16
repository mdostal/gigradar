import { ConfigObjectSchema } from "../config/schema.js";
import { readRawConfig } from "../config/save.js";

/** Editor paths have no runner config. Read just this section without resolving secrets. */
export function outboundSettings() {
  return ConfigObjectSchema.shape.outbound.parse(readRawConfig().outbound);
}
