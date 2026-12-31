import { HostApiError } from "@ipab/host-client";
import type { KernelClient } from "@ipab/kernel-client";
import {
  parseRosterJws,
  parseRosterU64,
  verifyRosterJws,
} from "./roster-jws.js";
import type { VerifiedRoot } from "./trust-root.js";

export async function installVerifiedRoster(
  roster: string,
  getRoot: () => Promise<VerifiedRoot | null>,
  getKernel: () => KernelClient,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const parsed = parseRosterJws(roster);
  const root = await getRoot();
  if (!root) throw unavailable("Local Trust root is unavailable.");
  signal.throwIfAborted();
  const kernel = getKernel();
  const authority = await kernel.trust.inspect({ signal });
  if (authority.root !== root.id) {
    throw unavailable("Local Trust root does not match the kernel Authority.");
  }
  const candidate = verifyRosterJws(parsed, root);
  if (authority.roster !== null) {
    let current: ReturnType<typeof verifyRosterJws>;
    try {
      current = verifyRosterJws(parseRosterJws(authority.roster), root);
      if (
        current.generation !== parseRosterU64(authority.generation) ||
        current.epoch !== parseRosterU64(authority.epoch)
      ) {
        throw unavailable("Kernel Authority does not match its signed roster.");
      }
    } catch (error) {
      if (error instanceof HostApiError && error.statusCode === 503)
        throw error;
      throw unavailable("Current kernel roster could not be verified.");
    }
    if (
      candidate.generation < current.generation ||
      (candidate.generation === current.generation &&
        roster !== authority.roster) ||
      candidate.epoch < current.epoch
    ) {
      throw new HostApiError(
        "FORBIDDEN",
        "Signed roster rolls back or conflicts with the current Authority.",
        403,
      );
    }
  }
  signal.throwIfAborted();
  return kernel.trust.install({ roster }, { signal });
}

function unavailable(message: string): HostApiError {
  return new HostApiError("TRUST_UNAVAILABLE", message, 503);
}
