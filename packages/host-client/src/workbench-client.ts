import { statSync } from "node:fs";
import type { Readable } from "node:stream";
import type { L1HostStatusResponse, OpenBytes } from "./host-api.js";
import { HostError, syntax } from "./host-error.js";
import type {
  ActivityView,
  ActivityWaitInput,
  ActivityWaitResult,
  AttachmentRecord,
  Authority,
  Availability,
  ContentCommitRequest,
  ContentCommitResponse,
  ContentInspectRequest,
  ContentListRequest,
  ContentProbeRequest,
  DownloadCarOptions,
  DownloadCarResult,
  DownloadFileOptions,
  DownloadFileResult,
  Evidence,
  HandoffNoteCurrent,
  HandoffNoteHistoryEntry,
  HandoffNoteSetResult,
  Head,
  TrustApplyRequest,
  Inspection,
  LogWindow,
  OpenActivityInput,
  OpenActivityResult,
  Page,
  Payload,
  Receipt,
  RegisterServiceInput,
  ServiceView,
  TrustApplyResponse,
  TrustInstallRequest,
  TrustListRequest,
  UpdateServiceInput,
  Verdict,
} from "./host-types.js";
import type { DeriveL1EndpointDeps } from "./l1-endpoint.js";
import {
  L1IpcClient,
  type L1IpcCallOptions,
  type OpenEventsClientOptions,
} from "./l1-ipc-client.js";
import { isL1TransportUnavailableError } from "./l1-ipc-wire.js";

export type WorkbenchTarget = {
  readonly kind: "local";
  readonly stateDir: string;
};

/**
 * Narrow semantic workbench client exposed to CLI commands and MCP tools.
 * Contains no raw KernelClient and no arbitrary route/path escape hatch.
 */
export interface WorkbenchClient {
  createTemporaryRoot?(
    input: { cid: string | null; ttlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<TemporaryRoot>;
  // ── Host ──
  hostStatus(opts?: L1IpcCallOptions): Promise<L1HostStatusResponse>;
  hostShutdown(opts?: L1IpcCallOptions): Promise<{ stopping: true }>;

  // ── Services ──
  serviceRegister(
    input: RegisterServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceList(opts?: L1IpcCallOptions): Promise<{ services: ServiceView[] }>;
  serviceInspect(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceEnable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceAuthorize(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceDisable(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceStart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceStop(serviceId: string, opts?: L1IpcCallOptions): Promise<ServiceView>;
  serviceRestart(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceUpdate(
    serviceId: string,
    patch: UpdateServiceInput,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;
  serviceRemove(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ serviceId: string; removed: boolean }>;
  serviceResetFailed(
    serviceId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ServiceView>;

  // ── Activities ──
  activityOpen(
    input: Omit<OpenActivityInput, "signal">,
    opts?: L1IpcCallOptions,
  ): Promise<OpenActivityResult>;
  activityList(
    opts?: L1IpcCallOptions,
  ): Promise<{ activities: ActivityView[] }>;
  activityInspect(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityAttach(
    input: { activityId: string; participantId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord>;
  activityHeartbeat(
    input: { attachmentId: string; leaseTtlMs?: number },
    opts?: L1IpcCallOptions,
  ): Promise<AttachmentRecord>;
  activityDetach(
    attachmentId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{
    attachmentId: string;
    activityId: string;
    remainingAttachments: number;
  }>;
  activitySuspend(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityKill(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityView>;
  activityRequest(
    input: {
      activityId: string;
      payload: Payload;
      timeoutMilliseconds?: number;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Payload>;
  activityNotify(
    input: {
      activityId: string;
      payload: Payload;
      expectedSessionId?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<Record<string, never>>;
  activityLogs(
    input: { activityId: string; offset?: string | null; limit?: number },
    opts?: L1IpcCallOptions,
  ): Promise<LogWindow>;
  activityWait(
    input: ActivityWaitInput,
    opts?: L1IpcCallOptions,
  ): Promise<ActivityWaitResult>;

  // ── Handoff Notes ──
  noteGet(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteCurrent>;
  noteSet(
    input: {
      activityId: string;
      expectedVersion: number;
      text: string | null;
      operationId: string;
      author?: string;
    },
    opts?: L1IpcCallOptions,
  ): Promise<HandoffNoteSetResult>;
  noteHistory(
    activityId: string,
    opts?: L1IpcCallOptions,
  ): Promise<{ entries: HandoffNoteHistoryEntry[] }>;

  // ── Trust ──
  trustInspect(opts?: L1IpcCallOptions): Promise<Authority>;
  trustEvaluate(
    input: { appCid: string; deviceId?: string },
    opts?: L1IpcCallOptions,
  ): Promise<Verdict>;
  trustList(
    input: TrustListRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Evidence>;
  trustInstall(
    input: TrustInstallRequest,
    opts?: L1IpcCallOptions,
  ): Promise<Authority>;
  trustApply(
    input: TrustApplyRequest,
    opts?: L1IpcCallOptions,
  ): Promise<TrustApplyResponse>;

  // ── Content & Events ──
  readonly localContent?: L1IpcClient["localContent"];
  readonly content: {
    readonly snapshot: (opts?: L1IpcCallOptions) => Promise<Head>;
    readonly inspect: (
      req: ContentInspectRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Inspection>;
    readonly list: (
      req: ContentListRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Page>;
    readonly probe: (
      req: ContentProbeRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<Availability>;
    readonly commit: (
      req: ContentCommitRequest,
      opts?: L1IpcCallOptions,
    ) => Promise<ContentCommitResponse>;
  };
  uploadFile(
    source: Readable | Buffer | Uint8Array,
    opts?: L1IpcCallOptions,
  ): Promise<Receipt>;
  uploadCar(
    source: Readable | Buffer | Uint8Array,
    opts?: L1IpcCallOptions,
  ): Promise<Receipt>;
  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult>;
  downloadCar(options: DownloadCarOptions): Promise<DownloadCarResult>;
  openEvents(options: OpenEventsClientOptions): Promise<OpenBytes>;
}

export type RootClient = Pick<
  WorkbenchClient,
  "content" | "uploadFile" | "downloadFile" | "uploadCar" | "downloadCar"
>;

export interface TemporaryRootLease {
  readonly expiresAt: string;
  readonly protectedUntil: string;
}

export interface TemporaryRoot {
  readonly client: RootClient;
  readonly lease: TemporaryRootLease;
  renew(ttlMs?: number, opts?: L1IpcCallOptions): Promise<TemporaryRootLease>;
  release(opts?: L1IpcCallOptions): Promise<void>;
  derive(
    cid: string,
    ttlMs?: number,
    opts?: L1IpcCallOptions,
  ): Promise<TemporaryRoot>;
}

/**
 * Narrow an `L1IpcClient` to `WorkbenchClient` without exposing arbitrary `request()`.
 */
export function createL1WorkbenchClient(ipc: L1IpcClient): WorkbenchClient & {
  createTemporaryRoot: NonNullable<WorkbenchClient["createTemporaryRoot"]>;
} {
  return {
    localContent: ipc.localContent,
    createTemporaryRoot: (input, opts) => ipc.createTemporaryRoot(input, opts),
    hostStatus: (opts) => ipc.hostStatus(opts),
    hostShutdown: (opts) => ipc.hostShutdown(opts),
    serviceRegister: (input, opts) => ipc.serviceRegister(input, opts),
    serviceList: (opts) => ipc.serviceList(opts),
    serviceInspect: (id, opts) => ipc.serviceInspect(id, opts),
    serviceEnable: (id, opts) => ipc.serviceEnable(id, opts),
    serviceAuthorize: (id, opts) => ipc.serviceAuthorize(id, opts),
    serviceDisable: (id, opts) => ipc.serviceDisable(id, opts),
    serviceStart: (id, opts) => ipc.serviceStart(id, opts),
    serviceStop: (id, opts) => ipc.serviceStop(id, opts),
    serviceRestart: (id, opts) => ipc.serviceRestart(id, opts),
    serviceUpdate: (id, patch, opts) => ipc.serviceUpdate(id, patch, opts),
    serviceRemove: (id, opts) => ipc.serviceRemove(id, opts),
    serviceResetFailed: (id, opts) => ipc.serviceResetFailed(id, opts),
    activityOpen: (input, opts) => ipc.activityOpen(input, opts),
    activityList: (opts) => ipc.activityList(opts),
    activityInspect: (id, opts) => ipc.activityInspect(id, opts),
    activityAttach: (input, opts) => ipc.activityAttach(input, opts),
    activityHeartbeat: (input, opts) => ipc.activityHeartbeat(input, opts),
    activityDetach: (id, opts) => ipc.activityDetach(id, opts),
    activitySuspend: (id, opts) => ipc.activitySuspend(id, opts),
    activityKill: (id, opts) => ipc.activityKill(id, opts),
    activityRequest: (input, opts) => ipc.activityRequest(input, opts),
    activityNotify: (input, opts) => ipc.activityNotify(input, opts),
    activityLogs: (input, opts) => ipc.activityLogs(input, opts),
    activityWait: (input, opts) => ipc.activityWait(input, opts),
    noteGet: (id, opts) => ipc.noteGet(id, opts),
    noteSet: (input, opts) => ipc.noteSet(input, opts),
    noteHistory: (id, opts) => ipc.noteHistory(id, opts),
    trustInspect: (opts) => ipc.trustInspect(opts),
    trustEvaluate: (input, opts) => ipc.trustEvaluate(input, opts),
    trustList: (input, opts) => ipc.trustList(input, opts),
    trustInstall: (input, opts) => ipc.trustInstall(input, opts),
    trustApply: (input, opts) => ipc.trustApply(input, opts),
    content: {
      snapshot: (opts) => ipc.content.snapshot(opts),
      inspect: (req, opts) => ipc.content.inspect(req, opts),
      list: (req, opts) => ipc.content.list(req, opts),
      probe: (req, opts) => ipc.content.probe(req, opts),
      commit: (req, opts) => ipc.content.commit(req, opts),
    },
    uploadFile: (source, opts) => ipc.uploadFile(source, opts),
    uploadCar: (source, opts) => ipc.uploadCar(source, opts),
    downloadFile: (options) => ipc.downloadFile(options),
    downloadCar: (options) => ipc.downloadCar(options),
    openEvents: (options) => ipc.openEvents(options),
  };
}

export interface WorkbenchConnectionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly probeTimeoutMs?: number;
  readonly createLocalClient?: (target: {
    readonly stateDir: string;
  }) => WorkbenchClient;
}

/** Probe a running local Host without starting it or creating its state directory. */
export async function withWorkbench<T>(
  target: WorkbenchTarget,
  fn: (client: WorkbenchClient) => Promise<T>,
  options: WorkbenchConnectionOptions = {},
): Promise<T> {
  if (!isLocalWorkbenchTarget(target)) {
    syntax("Expected a local workbench target with a state directory.");
  }

  function isLocalWorkbenchTarget(value: unknown): value is WorkbenchTarget {
    return (
      typeof value === "object" &&
      value !== null &&
      "kind" in value &&
      value.kind === "local" &&
      "stateDir" in value &&
      typeof value.stateDir === "string" &&
      Boolean(value.stateDir.trim())
    );
  }

  const probeTimeoutMs = options.probeTimeoutMs ?? 1_500;
  const makeHostNotRunningError = () =>
    new HostError(
      `L1 host is not running for state directory "${target.stateDir}". Start it with "ipab host run".`,
      1,
      "HOST_NOT_RUNNING",
      "state",
      { targetKind: "local", stateDir: target.stateDir },
    );

  if (!options.createLocalClient) {
    try {
      const st = statSync(target.stateDir);
      if (!st.isDirectory()) {
        throw makeHostNotRunningError();
      }
    } catch (err) {
      if (err instanceof HostError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw makeHostNotRunningError();
      }
      throw err;
    }
  }

  let client: WorkbenchClient;
  try {
    client = options.createLocalClient
      ? options.createLocalClient({ stateDir: target.stateDir })
      : createL1WorkbenchClient(
          new L1IpcClient({
            stateDir: target.stateDir,
            ...(options.endpointDeps
              ? { endpointDeps: options.endpointDeps }
              : {}),
          }),
        );
    await client.hostStatus({
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
  } catch (err) {
    if (isL1TransportUnavailableError(err)) {
      throw makeHostNotRunningError();
    }
    throw err;
  }

  return await fn(client);
}
