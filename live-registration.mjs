export const SOCKET_LEASE_VERSION = 1;
export const SOCKET_HEARTBEAT_INTERVAL_MS = 5_000;
export const SOCKET_LEASE_STALE_MS = 20_000;

export function registrationLeaseIsCurrent(registration, modifiedMs, now = Date.now()) {
  // Registrations from older UltraAgent processes have no lease marker. Keep
  // them compatible until those processes are restarted on the leased format.
  if (registration?.leaseVersion === undefined) return true;
  if (registration.leaseVersion !== SOCKET_LEASE_VERSION || !Number.isFinite(modifiedMs)) return false;
  const age = now - modifiedMs;
  return age >= -SOCKET_HEARTBEAT_INTERVAL_MS && age <= SOCKET_LEASE_STALE_MS;
}
