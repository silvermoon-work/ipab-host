# `@ipab/host`

Local L1 host runtime for IPAB: manages the L0 `ipab-kernel` process, 7-table
SQLite L1 state store, watchdog, snapshot/cursor reconciler, trust stop-loss
monitor, service manager, activity manager, CAS handoff notes, local UDS /
Windows Named Pipe IPC server, OS service spec generator, and device doctor. The
host does not listen on TCP, including when opening an Activity.

## Scope

- The sole package in the IPAB monorepo declaring production dependencies on
  `@ipab/kernel` and `@ipab/kernel-client`.
- Depends on `@ipab/host-client` for shared DTOs, error envelopes, endpoint
  derivation, and configuration utilities.
- Exposes OS-managed service operations via `@ipab/host/managed-service`.
- Verifies signed roster installations against the local Trust root before
  forwarding to the kernel, which retains final authority and persistence.
