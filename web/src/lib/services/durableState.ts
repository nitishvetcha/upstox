// Shared durable-state helpers. Every mirror is fail-closed: it reads the remote copy first and refuses to write
// when that read fails, so a local array can never replace remote records it does not know about.
import { loadDurableState, saveDurableState, supabaseEnabled } from "./supabasePersistence.ts";

export type DurableLoad = { ok: true; value: unknown | null } | { ok: false };
export interface DurableIo {
  enabled: () => boolean;
  load: (name: string) => Promise<DurableLoad>;
  save: (name: string, value: unknown) => Promise<boolean>;
}
export const durableIo: DurableIo = { enabled: supabaseEnabled, load: loadDurableState, save: saveDurableState };

// Union of two id-keyed lists: local wins on a conflict; ids in removedIds are dropped from both.
export function unionById<T extends { id: string }>(local: T[], remote: unknown[], removedIds: string[] = []): T[] {
  const byId = new Map<string, T>();
  for (const item of remote) {
    const x = item as T;
    if (x && typeof x === "object" && typeof x.id === "string") byId.set(x.id, x);
  }
  for (const item of local) byId.set(item.id, item);
  return [...byId.values()].filter((x) => !removedIds.includes(x.id));
}

// Mirror an id-keyed array. Returns false (and writes nothing) when the remote copy cannot be read.
export async function mirrorById<T extends { id: string }>(
  name: string,
  local: T[],
  removedIds: string[] = [],
  io: DurableIo = durableIo,
): Promise<boolean> {
  if (!io.enabled()) return false;
  const remote = await io.load(name);
  if (!remote.ok) return false;
  const remoteList = Array.isArray(remote.value) ? remote.value : [];
  return io.save(name, unionById(local, remoteList, removedIds));
}

// Read a durable id-keyed array into a local list (union, local wins). Null when the remote cannot be read.
export async function fetchById<T extends { id: string }>(name: string, local: T[], io: DurableIo = durableIo): Promise<T[] | null> {
  if (!io.enabled()) return null;
  const remote = await io.load(name);
  if (!remote.ok) return null;
  return unionById(local, Array.isArray(remote.value) ? remote.value : []);
}
