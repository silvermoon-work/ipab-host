import { Readable } from "node:stream";
import {
  KernelApiError,
  KernelProtocolError,
  type KernelClient,
  type RootSnapshot,
  type Target as KernelTarget,
} from "@ipab/kernel-client";
import {
  assertAllowedContentFields,
  parseContentCommitBody,
  parseContentInspectBody,
  parseContentListBody,
  parseContentProbeBody,
  parseTargetField,
  parseTrustApplyBody,
  parseTrustInstallBody,
  rejectContentSelectors,
  HostApiError,
  HostFailureError,
  L1IpcError,
  isHostFailureError,
  type CarRead,
  type ContentApi,
  type EventFilter,
  type HostApi,
  type HostCallContext,
  type L1HostStatusResponse,
  type OpenBytes,
  type Target,
} from "@ipab/host-client";
import { CID } from "multiformats/cid";
import { inspectMainRoot, MAIN_ROOT_ID } from "./kernel-abi.js";
import {
  openKernelCarWithRange,
  openKernelEventStream,
} from "./kernel-event-source.js";
import {
  ActivityEventLogError,
  type L1ActivityEventLog,
} from "./l1-activity-event-log.js";
import {
  ActivityManagerError,
  type L1ActivityManager,
} from "./l1-activity-manager.js";
import {
  reconcileRawLeafBundleInspection,
  reconcileRawLeafBundleList,
} from "./l1-bundle-inspect.js";
import {
  HandoffNoteError,
  type L1HandoffNoteService,
} from "./l1-handoff-note.js";
import {
  ServiceManagerError,
  type L1ServiceManager,
} from "./l1-service-manager.js";
import { L1StoreError } from "./l1-store.js";
import { installVerifiedRoster } from "./l1-roster-install.js";
import type { VerifiedRoot } from "./trust-root.js";
import { fail, leaseTime } from "./temporary-root-errors.js";

const DOMAIN_ERROR_STATUS: Readonly<Record<string, number>> = {
  note_conflict: 409,
  idempotency_conflict: 409,
  activity_not_found: 404,
  invalid_input: 400,
  SERVICE_NOT_FOUND: 404,
  SERVICE_EXISTS: 409,
  CIRCUIT_OPEN: 409,
  TRUST_DENIED: 403,
  TRUST_UNAVAILABLE: 503,
  RECONCILING: 503,
  INVALID_INPUT: 400,
  INVALID_CURSOR: 400,
  PAYLOAD_TOO_LARGE: 413,
  ACTIVITY_NOT_FOUND: 404,
  ATTACHMENT_NOT_FOUND: 404,
  SINGLETON_FORCE_NEW_REJECTED: 409,
  ACTIVITY_NOT_RUNNING: 409,
  SESSION_NOT_RUNNING: 409,
  BROWSER_ONLY_ATTACH: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VERSION_CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

function toKernelTarget({ root, path }: Target, rootId: string): KernelTarget {
  return root === null ? { rootId, path } : { cid: root, path };
}

function validateHistoricalTarget(target: Target): void {
  if (target.root !== null) assertContentCid(target.root);
}

export function assertContentCid(value: unknown): void {
  if (typeof value === "string") {
    try {
      CID.parse(value);
      return;
    } catch {
      // The public error deliberately omits the supplied selector.
    }
  }
  throw new HostFailureError({
    code: "protocol.invalidRequest",
    message: "Expected a CID.",
    httpStatus: 400,
    detail: null,
  });
}

/**
 * Translate L1 domain errors into `HostApiError` while preserving L0 `KernelApiError` verbatim.
 */
export function mapDomainError(err: unknown): never {
  if (isHostFailureError(err)) {
    throw err;
  }
  if (err instanceof HostApiError) {
    throw err;
  }
  if (err instanceof L1IpcError) {
    throw new HostApiError(err.code, err.message, err.statusCode);
  }
  if (err instanceof KernelProtocolError) {
    // The pinned client validates outgoing requests before opening the IPC connection.
    if (
      err.httpStatus === undefined &&
      (/^Invalid (?:encoded )?[a-z]+\.[a-zA-Z]+ request$/.test(err.message) ||
        err.message === "Invalid ABI v2 target" ||
        err.message === "Invalid byte range")
    ) {
      throw new HostFailureError({
        code:
          err.message === "Invalid byte range"
            ? "protocol.invalidRange"
            : "protocol.invalidRequest",
        message: err.message,
        httpStatus: 400,
        detail: null,
      });
    }
    throw new HostApiError("UPSTREAM_PROTOCOL_ERROR", err.message, 502);
  }
  if (
    err instanceof HandoffNoteError ||
    err instanceof ServiceManagerError ||
    err instanceof ActivityManagerError ||
    err instanceof ActivityEventLogError
  ) {
    const status = DOMAIN_ERROR_STATUS[err.code] ?? 400;
    throw new HostApiError(
      err.code,
      err.message,
      status,
      err.details ? { ...err.details } : undefined,
    );
  }
  if (err instanceof L1StoreError) {
    throw new HostApiError(
      err.code,
      err.message,
      DOMAIN_ERROR_STATUS[err.code] ?? 400,
    );
  }
  throw new HostApiError(
    "INTERNAL_ERROR",
    err instanceof Error ? err.message : String(err),
    500,
  );
}

export interface L1HostApiDeps {
  readonly getStatus: () => L1HostStatusResponse;
  readonly requestShutdown: (
    expectedWorkbenchRunId?: string,
  ) => void | Promise<void>;
  readonly isStopping: () => boolean;
  readonly getKernelClient: () => KernelClient;
  readonly getKernelSignal?: () => AbortSignal;
  readonly getTrustRoot?: () => Promise<VerifiedRoot | null>;
  readonly getDeviceId: () => string;
  readonly serviceManager: L1ServiceManager;
  readonly activityManager: L1ActivityManager;
  readonly eventLog?: L1ActivityEventLog;
  readonly handoffNote: L1HandoffNoteService;
  readonly openEventStream?: (
    endpoint: string,
    filter: EventFilter,
    signal: AbortSignal,
  ) => Promise<OpenBytes>;
  readonly openCarWithRange?: (
    endpoint: string,
    target: KernelTarget,
    range: string,
    signal: AbortSignal,
  ) => Promise<CarRead>;
}

function toReadable(source: AsyncIterable<Uint8Array>): Readable {
  if (source instanceof Readable) {
    return source;
  }
  return Readable.from(source, { objectMode: false });
}

/**
 * Pure semantic implementation of `HostApi` with explicit constructor dependencies.
 * Zero Node HTTP objects, zero path routing, zero CLI formatting, zero disk target paths.
 */
export function createL1HostApi(deps: L1HostApiDeps): HostApi {
  const openEventsFn = deps.openEventStream ?? openKernelEventStream;

  let trustMutationTail: Promise<void> = Promise.resolve();
  const enqueueTrustMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = trustMutationTail.then(fn, fn);
    trustMutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const assertNotStopping = (): void => {
    if (deps.isStopping()) {
      throw new HostApiError(
        "HOST_STOPPING",
        "L1 host is shutting down and cannot accept new work.",
        503,
      );
    }
  };

  const guard = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      mapDomainError(err);
    }
  };

  const guardWork = <T>(fn: () => Promise<T> | T): Promise<T> =>
    guard(() => {
      assertNotStopping();
      return fn();
    });

  const guardKernelWork = <T>(
    ctx: HostCallContext,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> =>
    guardWork(async () => {
      const epoch = deps.getKernelSignal?.();
      const signal = epoch ? AbortSignal.any([ctx.signal, epoch]) : ctx.signal;
      try {
        signal.throwIfAborted();
        return await fn(signal);
      } finally {
        assertKernelEpoch(epoch);
      }
    });

  const assertLocalOnly = (
    ctx: { readonly source: unknown },
    operation: string,
  ): void => {
    if (ctx.source !== "local") {
      throw new HostApiError(
        "LOCAL_ONLY_OPERATION",
        `Operation "${operation}" is restricted to local IPC callers.`,
        403,
      );
    }
  };

  return {
    host: {
      status: () => guard(() => deps.getStatus()),
      shutdown: (ctx, expectedWorkbenchRunId) =>
        guard(async () => {
          assertLocalOnly(ctx, "host.shutdown");
          await deps.requestShutdown(expectedWorkbenchRunId);
          return { stopping: true as const };
        }),
    },

    services: {
      register: (input) => guardWork(() => deps.serviceManager.register(input)),
      list: () => guardWork(() => ({ services: deps.serviceManager.list() })),
      inspect: (serviceId) =>
        guardWork(() => deps.serviceManager.inspect(serviceId)),
      enable: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.enable(serviceId, { signal }),
        ),
      authorize: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.authorize(serviceId, { signal }),
        ),
      disable: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.disable(serviceId, { signal }),
        ),
      start: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.start(serviceId, { signal }),
        ),
      stop: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.stop(serviceId, { signal }),
        ),
      restart: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.restart(serviceId, { signal }),
        ),
      update: (serviceId, patch) =>
        guardWork(() => deps.serviceManager.update(serviceId, patch)),
      remove: (serviceId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.serviceManager.remove(serviceId, { signal }),
        ),
      resetFailed: (serviceId) =>
        guardWork(() => deps.serviceManager.resetFailed(serviceId)),
    },

    activities: {
      open: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.activityManager.open({ ...input, signal }),
        ),
      list: () =>
        guardWork(() => ({ activities: deps.activityManager.list() })),
      inspect: (activityId) =>
        guardWork(() => deps.activityManager.inspect(activityId)),
      attach: () =>
        guardWork(() => {
          throw new HostApiError(
            "BROWSER_ONLY_ATTACH",
            "Activity attach is not available through local IPC.",
            400,
          );
        }),
      heartbeat: () =>
        guardWork(() => {
          throw new HostApiError(
            "BROWSER_ONLY_ATTACH",
            "Activity heartbeat is not available through local IPC.",
            400,
          );
        }),
      detach: () =>
        guardWork(() => {
          throw new HostApiError(
            "BROWSER_ONLY_ATTACH",
            "Activity detach is not available through local IPC.",
            400,
          );
        }),
      suspend: (activityId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.activityManager.suspend(activityId, { signal }),
        ),
      kill: (activityId, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.activityManager.kill(activityId, { signal }),
        ),
      request: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.activityManager.request(
            input.activityId,
            input.payload,
            input.timeoutMilliseconds,
            {
              signal,
              ...(input.expectedSessionId !== undefined
                ? { expectedSessionId: input.expectedSessionId }
                : {}),
            },
          ),
        ),
      notify: (input, ctx) =>
        guardKernelWork(ctx, async (signal) => {
          await deps.activityManager.notify(input.activityId, input.payload, {
            signal,
            ...(input.expectedSessionId !== undefined
              ? { expectedSessionId: input.expectedSessionId }
              : {}),
          });
          return {};
        }),
      logs: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.activityManager.readLogs(input.activityId, {
            signal,
            ...(input.offset !== undefined ? { offset: input.offset } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          }),
        ),
      wait: (input, ctx) =>
        guardWork(() => {
          if (!deps.eventLog) {
            throw new HostApiError(
              "INTERNAL_ERROR",
              "Activity event log is not configured on this host.",
              500,
            );
          }
          return deps.eventLog.wait(input, ctx.signal);
        }),
    },

    notes: {
      // Notes remain locally readable offline without requiring L0.
      get: (activityId) => guard(() => deps.handoffNote.get(activityId)),
      set: (input) =>
        guardWork(() =>
          deps.handoffNote.set(
            input.activityId,
            input.expectedVersion,
            input.text,
            input.operationId,
            input.author,
          ),
        ),
      history: (activityId) =>
        guard(() => ({ entries: deps.handoffNote.history(activityId) })),
    },

    trust: {
      inspect: (ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.getKernelClient().trust.inspect({ signal }),
        ),
      evaluate: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.getKernelClient().trust.evaluate(
            {
              appCid: input.appCid,
              deviceId: input.deviceId ?? deps.getDeviceId(),
            },
            { signal },
          ),
        ),
      list: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          deps.getKernelClient().trust.list(input, { signal }),
        ),
      install: (input, ctx) =>
        guardKernelWork(ctx, (signal) =>
          enqueueTrustMutation(() => {
            assertLocalOnly(ctx, "trust.install");
            const { roster } = parseTrustInstallBody(input);
            return installVerifiedRoster(
              roster,
              deps.getTrustRoot ?? (() => Promise.resolve(null)),
              deps.getKernelClient,
              signal,
            );
          }),
        ),
      apply: (input, ctx) =>
        guardKernelWork(ctx, (signal) => {
          const decision = parseTrustApplyBody(input);
          return deps.getKernelClient().trust.apply(decision, { signal });
        }),
    },

    content: createL1ContentApi(
      deps.getKernelClient,
      deps.isStopping,
      deps.openCarWithRange,
      deps.getKernelSignal,
    ),

    openEvents: (filter: EventFilter, ctx: HostCallContext) =>
      guardWork(() => {
        assertAllowedContentFields(filter, [
          "topics",
          "sessions",
          "lastEventId",
        ]);
        const client = deps.getKernelClient();
        const kernelSignal = deps.getKernelSignal?.();
        return openEventsFn(
          client.endpoint,
          filter,
          kernelSignal
            ? AbortSignal.any([ctx.signal, kernelSignal])
            : ctx.signal,
        );
      }),
  };
}

function assertKernelEpoch(epoch: AbortSignal | undefined): void {
  if (!epoch?.aborted) return;
  if (epoch.reason instanceof HostApiError) throw epoch.reason;
  throw new HostApiError(
    "KERNEL_UNAVAILABLE",
    "Kernel recovery has not completed.",
    503,
  );
}

export interface LeasePort {
  create(
    cid: string | null,
    ttlMs: number,
    ctx: HostCallContext,
  ): Promise<RootSnapshot>;
  inspect(rootId: string, ctx: HostCallContext): Promise<RootSnapshot>;
  renew(
    rootId: string,
    ttlMs: number,
    ctx: HostCallContext,
  ): Promise<RootSnapshot>;
  delete(rootId: string, ctx: HostCallContext): Promise<void>;
  bind(rootId: string): ContentApi;
}

const leasePorts = new WeakMap<ContentApi, LeasePort>();

export function getLeasePort(
  content: ContentApi | undefined,
): LeasePort | undefined {
  return content && leasePorts.get(content);
}

function mapLeaseError(error: unknown, deleting: boolean): void {
  if (!(error instanceof KernelApiError)) return;
  switch (error.code) {
    case "root.notFound":
      if (!deleting)
        fail("temporaryRoot.gone", "Temporary root is no longer live.", 410);
      break;
    case "root.limit":
    case "root.busy":
      fail("temporaryRoot.limit", "Kernel lease capacity reached.", 429);
  }
}

async function inspectLease(
  client: KernelClient,
  signal: AbortSignal,
  rootId: string,
): Promise<RootSnapshot> {
  const snapshot = await client.root.inspect({ rootId }, { signal });
  if (snapshot.rootId !== rootId)
    throw new KernelProtocolError("Kernel returned an unexpected lease root.");
  if (leaseTime(snapshot.expiresAt) <= Date.now())
    fail("temporaryRoot.gone", "Temporary root is no longer live.", 410);
  return snapshot;
}

export function createL1ContentApi(
  getClient: (ctx: HostCallContext) => KernelClient | Promise<KernelClient>,
  isStopping: () => boolean,
  openCarRangeFn = openKernelCarWithRange,
  getKernelSignal?: () => AbortSignal,
): ContentApi {
  const main = createBoundContentApi(
    async (ctx) => {
      const client = await getClient(ctx);
      return {
        client,
        rootId: MAIN_ROOT_ID,
        readSnapshot: (signal) => inspectMainRoot(client, { signal }),
      };
    },
    isStopping,
    openCarRangeFn,
    getKernelSignal,
  );
  const withKernel = kernelContentRunner(isStopping, getKernelSignal);
  const withLease = <T>(
    ctx: HostCallContext,
    operation: (client: KernelClient, signal: AbortSignal) => Promise<T>,
    mode: "lease" | "delete" = "lease",
  ) =>
    withKernel(
      ctx,
      async (signal) => {
        const client = await getClient({ ...ctx, signal });
        signal.throwIfAborted();
        return operation(client, signal);
      },
      mode,
    );
  leasePorts.set(main, {
    create: (initialCid, ttlMs, ctx) =>
      withLease(ctx, (client, signal) =>
        client.root.create({ initialCid, ttlMs }, { signal }),
      ),
    inspect: (rootId, ctx) =>
      withLease(ctx, (client, signal) => inspectLease(client, signal, rootId)),
    renew: (rootId, ttlMs, ctx) =>
      withLease(ctx, (client, signal) =>
        client.root.renew({ rootId, ttlMs }, { signal }),
      ),
    delete: (rootId, ctx) =>
      withLease(
        ctx,
        async (client, signal) => {
          try {
            await client.root.delete({ rootId }, { signal });
          } catch (error) {
            if (!(
              error instanceof KernelApiError && error.code === "root.notFound"
            ))
              throw error;
          }
        },
        "delete",
      ),
    bind: (rootId) =>
      createBoundContentApi(
        async (ctx) => {
          const client = await getClient(ctx);
          const readSnapshot = (signal: AbortSignal) =>
            inspectLease(client, signal, rootId);
          return { client, rootId, readSnapshot };
        },
        isStopping,
        openCarRangeFn,
        getKernelSignal,
        undefined,
        "lease",
      ),
  });
  return main;
}

interface ContentBinding {
  readonly client: KernelClient;
  readonly rootId: string;
  readonly readSnapshot: (
    signal: AbortSignal,
  ) => ReturnType<ContentApi["snapshot"]>;
  readonly verify?: () => void;
}

function kernelContentRunner(
  isStopping: () => boolean,
  getKernelSignal?: () => AbortSignal,
) {
  return async <T>(
    ctx: HostCallContext,
    operation: (signal: AbortSignal) => Promise<T>,
    mode?: "lease" | "delete",
    validate?: () => void,
    authorize?: (ctx: HostCallContext) => void,
  ): Promise<T> => {
    let kernelSignal: AbortSignal | undefined;
    try {
      authorize?.(ctx);
      ctx.signal.throwIfAborted();
      if (mode !== "delete" && isStopping()) {
        throw new HostApiError(
          "HOST_STOPPING",
          "L1 host is shutting down.",
          503,
        );
      }
      validate?.();
      kernelSignal = getKernelSignal?.();
      const signal = kernelSignal
        ? AbortSignal.any([ctx.signal, kernelSignal])
        : ctx.signal;
      signal.throwIfAborted();
      return await operation(signal);
    } catch (error) {
      assertKernelEpoch(kernelSignal);
      if (mode !== undefined) mapLeaseError(error, mode === "delete");
      mapDomainError(error);
    }
  };
}

export function createBoundContentApi(
  bind: (ctx: HostCallContext) => Promise<ContentBinding>,
  isStopping: () => boolean,
  openCarRangeFn = openKernelCarWithRange,
  getKernelSignal?: () => AbortSignal,
  authorize?: (ctx: HostCallContext) => void,
  mode?: "lease",
): ContentApi {
  const withKernel = kernelContentRunner(isStopping, getKernelSignal);
  const withClient = <T>(
    ctx: HostCallContext,
    operation: (binding: ContentBinding, signal: AbortSignal) => Promise<T>,
    validate?: () => void,
    needsLiveLease?: () => boolean,
  ): Promise<T> =>
    withKernel(
      ctx,
      async (signal) => {
        const binding = await bind({ ...ctx, signal });
        signal.throwIfAborted();
        binding.verify?.();
        if (mode === "lease" && needsLiveLease?.()) {
          await binding.readSnapshot(signal);
          signal.throwIfAborted();
        }
        return operation(binding, signal);
      },
      mode,
      validate,
      authorize,
    );
  return {
    snapshot: (ctx) =>
      withClient(ctx, async ({ readSnapshot }, signal) => {
        const info = await readSnapshot(signal);
        return { headCid: info.headCid, cursor: info.cursor };
      }),
    inspect: (req, ctx) =>
      withClient(
        ctx,
        async ({ client, rootId }, signal) => {
          const inspection = await client.content.inspect(
            { target: toKernelTarget(req.target, rootId) },
            { signal },
          );
          return reconcileRawLeafBundleInspection(client, inspection, signal);
        },
        () => {
          validateHistoricalTarget(parseContentInspectBody(req).target);
        },
        () => req.target.root !== null,
      ),
    list: (req, ctx) =>
      withClient(
        ctx,
        async ({ client, rootId }, signal) => {
          const { target, after, limit } = req;
          const page = await client.content.list(
            { target: toKernelTarget(target, rootId), after, limit },
            { signal },
          );
          return reconcileRawLeafBundleList(client, page, signal);
        },
        () => {
          validateHistoricalTarget(parseContentListBody(req).target);
        },
        () => req.target.root !== null,
      ),
    probe: (req, ctx) =>
      withClient(
        ctx,
        ({ client }, signal) =>
          client.content.probe({ cids: req.cids }, { signal }),
        () => {
          parseContentProbeBody(req);
        },
        () => true,
      ),
    commit: (req, ctx) =>
      withClient(
        ctx,
        async ({ client, rootId }, signal) => {
          const {
            rootId: committedRoot,
            previousHead,
            headCid,
            cursor,
          } = await client.content.commit(
            {
              rootId,
              expectedHead: req.expectedHead,
              changes: req.changes,
            },
            { signal },
          );
          if (committedRoot !== rootId) {
            throw new KernelProtocolError(
              "Kernel returned a commit for an unexpected root.",
            );
          }
          return { previousHead, headCid, cursor };
        },
        () => {
          parseContentCommitBody(req);
          rejectContentSelectors(req.changes);
        },
      ),
    putFile: (source, ctx) =>
      withClient(
        ctx,
        ({ client }, signal) =>
          client.uploadFile(toReadable(source), { signal }),
        undefined,
        () => true,
      ),
    putCar: (source, ctx) =>
      withClient(
        ctx,
        ({ client }, signal) =>
          client.uploadCar(toReadable(source), { signal }),
        undefined,
        () => true,
      ),
    getFile: (target, range, ctx) =>
      withClient(
        ctx,
        async ({ client, rootId }, signal) => {
          const download = await client.downloadFile({
            target: toKernelTarget(target, rootId),
            ...(range !== undefined ? { range } : {}),
            signal,
          });
          let cancelled = false;
          return {
            status: download.status,
            rootCid: download.rootCid,
            nodeCid: download.nodeCid,
            etag: download.etag,
            acceptRanges: download.acceptRanges,
            contentLength: download.contentLength,
            contentRange: download.contentRange,
            bytes: download.stream,
            cancel: () => {
              if (cancelled) return;
              cancelled = true;
              download.stream.destroy();
            },
          };
        },
        () => {
          validateHistoricalTarget(parseTargetField(target));
        },
        () => target.root !== null,
      ),
    getCar: (target, ctx, range) =>
      withClient(
        ctx,
        async ({ client, rootId }, signal) => {
          const kernelTarget = toKernelTarget(target, rootId);
          if (range !== undefined) {
            return await openCarRangeFn(
              client.endpoint,
              kernelTarget,
              range,
              signal,
            );
          }
          const download = await client.downloadCar({
            target: kernelTarget,
            signal,
          });
          let cancelled = false;
          return {
            rootCid: download.rootCid,
            nodeCid: download.nodeCid,
            bytes: download.stream,
            cancel: () => {
              if (cancelled) return;
              cancelled = true;
              download.stream.destroy();
            },
          };
        },
        () => {
          validateHistoricalTarget(parseTargetField(target));
        },
        () => target.root !== null,
      ),
  };
}
