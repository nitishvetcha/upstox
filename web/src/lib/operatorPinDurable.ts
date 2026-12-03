// Durable copy of the operator PIN record, so a redeploy on ephemeral disk does not leave the sign-in gate open.
// Kept out of operatorPin.ts so the request proxy does not import the database client.
import { durableIo, type DurableIo } from "./services/durableState.ts";
import { currentRecord, restoreRecord, type PinRecord } from "./operatorPin.ts";

export const OPERATOR_PIN_DURABLE = "operator_pin";

// Called after a successful setup or change. Failure is reported, not thrown: the local record is already written.
export async function mirrorPinRecord(rec: PinRecord | null, io: DurableIo = durableIo): Promise<boolean> {
  if (!rec || !io.enabled()) return false;
  return io.save(OPERATOR_PIN_DURABLE, { v: 1, salt: rec.salt, hash: rec.hash, failures: 0, lockedUntil: null });
}

// Restores the PIN from the durable copy when no local record exists. Fail-closed: an unreadable or malformed
// remote copy changes nothing. Returns true when a local record is available afterwards.
export async function restorePinFromDurable(io: DurableIo = durableIo): Promise<boolean> {
  if (currentRecord()) return true;
  if (!io.enabled()) return false;
  const remote = await io.load(OPERATOR_PIN_DURABLE);
  if (!remote.ok || remote.value === null) return false;
  return restoreRecord(remote.value);
}
