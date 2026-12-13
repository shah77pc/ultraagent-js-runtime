import test from "node:test";
import assert from "node:assert/strict";
import {
  SOCKET_HEARTBEAT_INTERVAL_MS,
  SOCKET_LEASE_STALE_MS,
  SOCKET_LEASE_VERSION,
  registrationLeaseIsCurrent,
} from "./live-registration.mjs";

test("socket leases reject stale and unknown registrations without breaking legacy workers", () => {
  const now = 1_000_000;
  assert.equal(registrationLeaseIsCurrent({ pid: 1 }, undefined, now), true);
  assert.equal(registrationLeaseIsCurrent({ leaseVersion: SOCKET_LEASE_VERSION }, now, now), true);
  assert.equal(registrationLeaseIsCurrent(
    { leaseVersion: SOCKET_LEASE_VERSION }, now - SOCKET_LEASE_STALE_MS, now,
  ), true);
  assert.equal(registrationLeaseIsCurrent(
    { leaseVersion: SOCKET_LEASE_VERSION }, now - SOCKET_LEASE_STALE_MS - 1, now,
  ), false);
  assert.equal(registrationLeaseIsCurrent(
    { leaseVersion: SOCKET_LEASE_VERSION }, now + SOCKET_HEARTBEAT_INTERVAL_MS + 1, now,
  ), false);
  assert.equal(registrationLeaseIsCurrent({ leaseVersion: 999 }, now, now), false);
});
