// Reads the repeated blocks of the settings form. A block whose name is empty
// is left out, which is also how the owner removes one.
import { splitList } from "@/lib/in-person/settings";

const text = (form: FormData, key: string) => {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
};

/** An id from a name, so the owner never types one. A saved id is kept, because records point to it. */
function idFor(saved: string, label: string, taken: Set<string>): string {
  const base = saved || label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "item";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

function blocks(form: FormData, prefix: string): number[] {
  const count = Number(text(form, `${prefix}Count`));
  return Number.isInteger(count) && count >= 0 && count <= 40 ? Array.from({ length: count }, (_, i) => i).filter((i) => text(form, `${prefix}${i}.label`)) : [];
}

/** Saved ids first, so a new block can't take the id of one that is further down. */
function withIds<T>(form: FormData, prefix: string, read: (at: string, label: string) => T): Array<T & { id: string }> {
  const taken = new Set<string>();
  const list = blocks(form, prefix).map((i) => ({ at: `${prefix}${i}.`, saved: text(form, `${prefix}${i}.id`), label: text(form, `${prefix}${i}.label`) }));
  const ids = new Map([...list].sort((a, b) => Number(!a.saved) - Number(!b.saved)).map((item) => [item.at, idFor(item.saved, item.label, taken)]));
  return list.map((item) => ({ id: ids.get(item.at)!, ...read(item.at, item.label) }));
}

const needed = (value: string[], what: string, label: string) => {
  if (value.length === 0) throw new Error(`${label}: give at least one of ${what}.`);
  return value;
};

export const readOffers = (form: FormData) => withIds(form, "offer", (at, label) => {
  const help = text(form, `${at}help`);
  const proof = text(form, `${at}proof`);
  if (!help) throw new Error(`${label}: say how you could help.`);
  return {
    label, help, ...(proof ? { proof } : {}),
    words: needed(splitList(text(form, `${at}words`)), "the words that show the problem", label), owners: needed(splitList(text(form, `${at}owners`)), "the roles that own it", label),
  };
});

export const readAgents = (form: FormData) => withIds(form, "agent", (at, label) => {
  const product = text(form, `${at}product`);
  const words = splitList(text(form, `${at}words`));
  if (!product) throw new Error(`${label}: say what it sells.`);
  return { label, product, roles: needed(splitList(text(form, `${at}roles`)), "the roles it is for", label), ...(words.length ? { words } : {}) };
});
