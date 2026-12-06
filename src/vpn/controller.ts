// allow: SIZE_OK - one serialized state machine owns VPN cancellation and cleanup.
import { hostname } from "node:os";
import { ApiError, NotFoundError } from "../client/errors";
import type { HelperStatus } from "../hostsd/main";
import { MeshUpSchema, type MeshSink } from "../hostsd/mesh-protocol";
import { HostsError } from "../tunnels/hosts-client";
import type { Timers } from "../tunnels/pool";
import { vpnApi, type DeviceConfig, type VpnApi } from "./api";
import { MeshRelay } from "./relay";
import { MeshSession, vpnTimers, type MeshSessionOptions, type RelaySession } from "./session";
import { serverStatus, VpnError, type VpnStatus } from "./status";
import { VpnStore, VpnTargetSchema, type VpnTarget } from "./store";

export interface VpnOptions {
  stateDir: string;
  helper: MeshSink & { status(): Promise<HelperStatus> };
  api?: (target: VpnTarget) => Promise<VpnApi>;
  session?: (options: MeshSessionOptions) => RelaySession;
  timers?: Timers;
  now?: () => number;
  platform?: NodeJS.Platform;
}

/** Serializes helper writes with enrolment and timers; down invalidates work already awaiting the API. */
export class VpnController {
  private view: VpnStatus = {
    state: "off",
    error: null,
    org: null,
    device: null,
    helper: { installed: false, mesh: false },
    servers: [],
  };
  private readonly store: VpnStore;
  private readonly timers: Timers;
  private readonly listeners = new Set<(state: VpnStatus) => void>();
  private readonly relay: MeshRelay;
  private queue: Promise<unknown> = Promise.resolve();
  private target?: VpnTarget;
  private api?: VpnApi;
  private session?: RelaySession;
  private sessionDevice?: string;
  private relayConnected = false;
  private generation = 0;
  private wanted = false;
  private refreshTimer?: unknown;
  private applied?: string;
  private managing = false;
  private config?: DeviceConfig;
  constructor(private readonly opts: VpnOptions) {
    this.store = new VpnStore(opts.stateDir);
    this.target = this.store.target();
    this.timers = opts.timers ?? vpnTimers;
    this.relay = new MeshRelay({
      send: (message) => this.session?.send(message),
      onError: (err) => this.publish({ state: "error", error: err.message }),
    });
  }
  private supported(): void {
    const platform = this.opts.platform ?? process.platform;
    if (platform !== "linux" && platform !== "darwin")
      throw new VpnError("unsupported_platform", "VPN is supported on macOS and Linux only");
  }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
  private publish(patch: Partial<VpnStatus>): void {
    const next = { ...this.view, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.view)) return;
    this.view = next;
    for (const fn of this.listeners) fn(this.snapshot());
  }
  private snapshot(): VpnStatus {
    return structuredClone(this.view);
  }
  onChange(fn: (status: VpnStatus) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private async probe(): Promise<void> {
    try {
      const status = await this.opts.helper.status();
      this.publish({ helper: { installed: true, mesh: status.mesh === true } });
    } catch (err) {
      this.publish({ helper: { installed: false, mesh: false } });
      if (!(err instanceof HostsError)) throw err;
    }
  }
  async status(): Promise<VpnStatus> {
    this.supported();
    return this.exclusive(async () => {
      await this.probe();
      if (this.managing && this.config) {
        try {
          const observed = await this.opts.helper.meshStatus();
          this.publish({
            servers: serverStatus(this.config, observed, (this.opts.now ?? Date.now)()),
            ...(!observed.running
              ? ({ state: "error", error: "the WireGuard interface stopped" } as const)
              : {}),
          });
        } catch (err) {
          this.publish({
            state: "error",
            error: err instanceof Error ? err.message : "could not read VPN status",
          });
        }
      }
      return this.snapshot();
    });
  }
  up(raw: VpnTarget): Promise<VpnStatus> {
    this.supported();
    const target = VpnTargetSchema.parse(raw);
    const generation = ++this.generation;
    this.wanted = true;
    return this.exclusive(async () => {
      await this.teardown();
      this.api = undefined;
      this.target = target;
      this.publish({
        state: "connecting",
        error: null,
        org: target.org,
        device: null,
        servers: [],
      });
      try {
        await this.probe();
        if (!this.view.helper.installed)
          throw new VpnError(
            "helper_missing",
            "VPN needs the hosts helper; run reoclo hosts setup",
          );
        if (!this.view.helper.mesh)
          throw new VpnError(
            "helper_without_mesh",
            "VPN needs the updated helper; rerun reoclo hosts setup",
          );
        this.api = await (this.opts.api ?? vpnApi)(target);
        if (!this.wanted || generation !== this.generation) return this.snapshot();
        this.store.remember({ ...target, profile: this.api.profile });
        await this.apply(generation, false);
        return this.snapshot();
      } catch (err) {
        throw await this.failed(err);
      } finally {
        this.schedule();
      }
    });
  }
  refresh(enrol = false): Promise<VpnStatus> {
    return this.exclusive(async () => {
      if (!this.wanted || !this.api || !this.target) return this.snapshot();
      try {
        await this.apply(this.generation, enrol);
      } catch (err) {
        await this.failed(err);
      } finally {
        this.schedule();
      }
      return this.snapshot();
    });
  }
  private async apply(generation: number, enrol: boolean): Promise<void> {
    const api = this.api;
    const target = this.target;
    if (!api || !target || !this.wanted || generation !== this.generation) return;
    const keys = this.store.keys(target.org);
    let device = this.store.device(target.org);
    if (device && (device.profile !== api.profile || device.api !== api.origin))
      throw new VpnError(
        "api_error",
        "this VPN enrolment belongs to a different profile or API; use that profile to forget it first",
      );
    let config: DeviceConfig | undefined;
    if (device && !enrol) {
      try {
        config = await api.config(device.device_id);
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
    if (!config) {
      const created = await api.create(
        target.name ?? device?.name ?? hostname().slice(0, 60),
        keys.publicKey,
      );
      config = created.config;
      device = {
        device_id: created.device.id,
        name: created.device.name,
        profile: api.profile,
        api: api.origin,
      };
      this.store.save(target.org, device);
    }
    if (!this.wanted || generation !== this.generation || !device) return;
    if (config.device_id !== device.device_id)
      throw new VpnError("api_error", "the API returned a different VPN device");
    const endpoints = await this.relay.sync(config.peers, 51821);
    const body = MeshUpSchema.parse({
      op: "mesh_up",
      address: config.address,
      private_key: keys.privateKey,
      listen_port: 51821,
      peers: config.peers.map((p) => ({
        public_key: p.public_key,
        endpoint: p.needs_relay ? endpoints.get(p.public_key) : p.endpoint,
        allowed_ips: p.allowed_ips,
        persistent_keepalive: p.persistent_keepalive,
      })),
    });
    if (!this.wanted || generation !== this.generation) return;
    const signature = JSON.stringify(body);
    let observed = this.applied === signature ? await this.opts.helper.meshStatus() : undefined;
    if (!observed?.running) {
      observed = await this.opts.helper.meshUp(body);
      this.managing = true;
      this.applied = signature;
    }
    if (!this.wanted || generation !== this.generation) return;
    this.config = config;
    if (config.peers.some((p) => p.needs_relay) && this.sessionDevice !== device.device_id) {
      this.session?.stop();
      this.relayConnected = false;
      this.sessionDevice = device.device_id;
      this.session = (this.opts.session ?? ((o) => new MeshSession(o)))({
        deviceId: device.device_id,
        publicKey: keys.publicKey,
        credentials: (force) => api.credentials(force),
        timers: this.timers,
        onOpen: () => {
          if (generation === this.generation && this.wanted) {
            this.relayConnected = true;
            void this.refresh();
          }
        },
        onMessage: (raw) => this.relay.fromGateway(raw),
        onMissing: () => {
          if (generation === this.generation && this.wanted) {
            this.sessionDevice = undefined;
            void this.refresh(true);
          }
        },
        onDisconnect: () => {
          if (generation === this.generation && this.wanted) {
            this.relayConnected = false;
            this.publish({ state: "connecting", error: null });
          }
        },
        onError: (error, terminal) => {
          if (generation !== this.generation || !this.wanted) return;
          if (terminal) {
            this.wanted = false;
            void this.exclusive(async () => {
              await this.failed(new VpnError("not_signed_in", error));
            });
          } else this.publish({ state: "error", error });
        },
      });
      this.session.start();
    } else if (!config.peers.some((p) => p.needs_relay)) {
      this.session?.stop();
      this.session = undefined;
      this.sessionDevice = undefined;
    }
    this.publish({
      state: config.peers.some((p) => p.needs_relay) && !this.relayConnected ? "connecting" : "on",
      error: null,
      org: target.org,
      device: {
        id: device.device_id,
        name: device.name ?? target.name ?? hostname(),
        address: config.address,
      },
      servers: serverStatus(config, observed, (this.opts.now ?? Date.now)()),
    });
  }
  private schedule(): void {
    this.timers.clear(this.refreshTimer);
    this.refreshTimer =
      this.wanted && this.api
        ? this.timers.set(() => {
            this.refreshTimer = undefined;
            void this.refresh();
          }, 30_000)
        : undefined;
  }
  private async failed(err: unknown): Promise<VpnError> {
    const failure =
      err instanceof VpnError
        ? err
        : new VpnError(
            (err instanceof ApiError && err.status === 401) ||
              (err instanceof Error && "exitCode" in err && err.exitCode === 3)
              ? "not_signed_in"
              : "api_error",
            err instanceof Error ? err.message : "VPN operation failed",
          );
    try {
      await this.teardown();
    } catch (cleanup) {
      const message = `${failure.message}; VPN cleanup failed: ${cleanup instanceof Error ? cleanup.message : "unknown helper error"}`;
      this.publish({ state: "error", error: message });
      return new VpnError(failure.code, message);
    }
    this.publish({ state: "error", error: failure.message });
    return failure;
  }
  private async teardown(): Promise<void> {
    this.timers.clear(this.refreshTimer);
    this.refreshTimer = undefined;
    this.session?.stop();
    this.session = undefined;
    this.sessionDevice = undefined;
    this.relayConnected = false;
    try {
      if (this.managing) {
        await this.opts.helper.meshDown();
        this.managing = false;
      }
    } finally {
      this.relay.close();
      this.applied = undefined;
      this.config = undefined;
    }
  }
  down(forget = false): Promise<VpnStatus> {
    this.supported();
    this.wanted = false;
    this.generation++;
    this.session?.stop();
    return this.exclusive(async () => {
      try {
        await this.teardown();
        if (forget && this.target) {
          const api = this.api ?? (await (this.opts.api ?? vpnApi)(this.target));
          const device = this.store.device(this.target.org);
          if (device) {
            if (device.profile !== api.profile || device.api !== api.origin)
              throw new VpnError("api_error", "use the enrolment's original profile to forget it");
            try {
              await api.remove(device.device_id);
            } catch (err) {
              if (!(err instanceof NotFoundError)) throw err;
            }
          }
          this.store.forget(this.target.org);
          this.store.clearTarget();
          this.target = undefined;
        }
        this.publish({ state: "off", error: null, org: null, device: null, servers: [] });
        return this.snapshot();
      } catch (err) {
        throw await this.failed(err);
      }
    });
  }
  async stop(): Promise<void> {
    this.wanted = false;
    this.generation++;
    this.session?.stop();
    await this.exclusive(() => this.teardown());
  }
}
