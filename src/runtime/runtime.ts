import { UntainerError } from '../core/errors.ts';
import { parseProbe } from '../core/probe.ts';
import { UNC_SCRIPT } from '../guest/unc.ts';
import type { Image } from '../types/image.ts';
import type { LoadImageOptions } from '../types/chunks.ts';
import { resolveReference } from './resolvers.ts';
import type { LayerSource } from '../types/layer.ts';
import type {
  MountedLayer,
  Platform,
  RunOptions,
  RuntimeCreateOptions,
  RuntimeOptions,
  ServiceOptions,
} from '../types/runtime.ts';
import type { SnapshotContainer, SnapshotInfo } from '../types/manifest.ts';
import type { Probe } from '../types/probe.ts';
import type { VmSnapshot } from '../types/vm.ts';
import type { ContainerHost } from '../types/container.ts';
import { Container } from './container.ts';
import { imageName } from './image.ts';
import { quote } from './shell.ts';
import { fileFs, Vm } from './vm.ts';
import { DISK_NAME, ownedFs } from './volumes.ts';
import type { KernelFs } from '../types/vm.ts';
import type { UntainerPlugin } from '../types/plugin.ts';
import type { Volume } from '../types/volume.ts';

const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

/**
 * The free memory the guest kernel keeps for itself (`vm.min_free_kbytes`), at least: its default
 * for a VM under 1 GiB is less (1981 kB at 256 MiB). In the out-of-memory scenario of
 * `untainer-spec/spikes/29-oom-hang/`, a guest at the default hung in 16 of 180 runs, at 4096 kB in 3 of 210,
 * none of them silent; 8192 kB was no better (1 of 90), 16384 kB worse (5 of 90). Later, with the
 * memory guard and kwtty at -1000, silent hangs came back on macOS (10 of 300) until the host
 * stopped sending commands while memory was out (untainer-spec/docs/findings.md).
 */
const MIN_FREE_KBYTES = 4096;
/** The memory guard's defaults (`RuntimeOptions.memoryGuard`), chosen in `untainer-spec/spikes/29-oom-hang/`. */
const GUARD = { belowKiB: 8192, forMs: 1000 };
/** The guest's copy of unc-helper, installed by `unc init`. */
const GUEST_HELPER = '/run/unc/unc-helper';
/** Bytes from the host's random source for the guest's generator at a resume (`unc-helper reseed`). */
const RESEED_BYTES = 64;

/**
 * Containers in one unkernel VM. Containers share the VM's network: each reaches the others by
 * name.
 *
 * @example
 * const rt = await createRuntime({ images: [loadImage('./images/hello')] });
 * const web = await rt.run('hello');
 * await web.ready();
 * await rt.shutdown();
 */
export class Runtime {
  readonly #vm: Vm;
  readonly #platform: Platform;
  readonly #load: LoadImageOptions;
  readonly #images = new Map<string, Image>();
  readonly #layers = new Map<string, Promise<MountedLayer>>();
  /** Releases of exited containers still under way, which `shutdown()` waits for. */
  readonly #releasing = new Set<Promise<void>>();
  /** Layers being unmounted: mounting one again waits for it. */
  readonly #unmounting = new Map<string, Promise<void>>();
  readonly #containers = new Map<string, Container>();
  /** Volumes served from the host (memory, host directories), by key, mounted once for all their containers. */
  readonly #volumes = new Map<
    string,
    { path: string; users: number; unmount: Promise<() => Promise<void>> }
  >();
  /** A key for each memory volume, by identity. */
  readonly #volumeKeys = new WeakMap<object, string>();
  /** The ports running containers listen on, by port: the container's name. */
  readonly #ports = new Map<number, string>();
  /** The volume keys each container holds. */
  readonly #heldVolumes = new Map<string, string[]>();
  #counter = 0;
  #closed = false;
  /** The `oom_score_adj` tag of each container not yet released, by name. */
  readonly #oomTags = new Map<string, number>();
  /** The plugins whose runtime hooks apply, in order. */
  readonly #plugins: readonly UntainerPlugin[];
  /** Every tag given so far: a kill that carries one was another container's. */
  readonly #oomTagsGiven = new Set<number>();
  /** The persistent disk, held until shutdown. */
  #disk: { release(): void } | undefined;
  /** Start every container with `unc startlog` (`RuntimeCreateOptions.logged`). */
  #logged = false;
  /** The guest's helper, for the hash of the guest's files a snapshot records. */
  #helper: Uint8Array = new Uint8Array();
  /** The container a warm start resumed, until `run()` hands it out. */
  #warm: Container | undefined;
  /** `warmStart: 'auto'` that booted: the image whose snapshot to fetch once its container is ready. */
  #snapshotLater: Image | undefined;
  /** Diagnostics (`RuntimeOptions.log`). */
  #log: ((message: string) => void) | undefined;
  /** Stops work in the background (the fetch of a snapshot) at shutdown. */
  readonly #background = new AbortController();

  /**
   * Wrap a booted VM. Use `createRuntime()`.
   *
   * @param vm - The VM, already prepared with `unc init`.
   * @param platform - How to load images by reference on this platform.
   * @param load - Resolvers, store and cache for images loaded by reference.
   * @param plugins - The plugins whose runtime hooks apply.
   * @returns The runtime, with no images and no containers.
   */
  private constructor(
    vm: Vm,
    platform: Platform,
    load: LoadImageOptions,
    plugins: readonly UntainerPlugin[],
  ) {
    this.#vm = vm;
    this.#platform = platform;
    this.#load = load;
    this.#plugins = plugins;
  }

  /**
   * Boot a VM and prepare it for containers. Internal: use `createRuntime()` from the package
   * entry, which supplies the platform.
   *
   * @param platform - How to load the guest helper on this platform.
   * @param options - Images to know up front, memory, network, logging.
   * @returns The runtime.
   * @throws {UntainerError} `ERR_VM` when the VM cannot boot or be prepared, `ERR_MANIFEST`
   *   when an image's layer sources do not match its manifest.
   */
  static async create(platform: Platform, options: RuntimeCreateOptions): Promise<Runtime> {
    const [helper, images] = await Promise.all([
      platform.helper(),
      Promise.all(
        (options.images ?? []).map((image) =>
          typeof image === 'string'
            ? platform.loadImage(image, loadOptions(options))
            : Promise.resolve(image),
        ),
      ),
    ]);
    // warmStart 'auto' without the snapshot at hand: boot, and fetch it for the next start
    let later: Image | undefined;
    if (options.warmStart) {
      const unfit = await warmUnfit(options, images, helper);
      const image = images[0]!;
      const auto = options.warmStart === 'auto';
      if (unfit) {
        options.log?.(`warm start: ${unfit}; booting instead`);
      } else if (auto && !(await image.snapshotStored?.().catch(() => false))) {
        options.log?.(
          'warm start: the snapshot is not stored; booting, and fetching it once the container is ready',
        );
        later = image;
      } else {
        const warm = await Runtime.#resume(platform, options, helper, image);
        if (warm) return warm;
        // a stored copy that did not resume (damaged) is fetched again for the next start
        if (auto) later = image;
      }
    }
    const disk = options.disk ? await openDisk(platform, options.disk.name) : undefined;
    let vm: Vm;
    try {
      vm = await Vm.boot({
        kernel: options.kernel,
        memoryMiB: options.memoryMiB ?? defaultMemory(images),
        worker: options.worker,
        net: options.net,
        log: options.log,
        bin: { unc: UNC_SCRIPT, 'unc-helper': helper },
        ...(disk ? { disks: [disk.spec] } : {}),
      });
    } catch (error) {
      disk?.release();
      throw error;
    }
    try {
      const guard =
        options.memoryGuard === false ? undefined : { ...GUARD, ...options.memoryGuard };
      await vm.sh(
        `/bin/sh /run/unc/bin/unc init ${MIN_FREE_KBYTES} ` +
          (guard ? `${Math.round(guard.belowKiB)} ${Math.round(guard.forMs)}` : '0 0'),
      );
      if (guard) vm.watchBeat();
    } catch (error) {
      await vm.shutdown();
      disk?.release();
      throw error;
    }
    const rt = new Runtime(vm, platform, loadOptions(options), options.plugins ?? []);
    rt.#log = options.log;
    rt.#disk = disk;
    rt.#logged = options.logged === true;
    rt.#helper = helper;
    rt.#snapshotLater = later?.fetchSnapshot ? later : undefined;
    for (const image of images) rt.#add(image);
    return rt;
  }

  /**
   * A warm start: resume the image's snapshot, with its container running (`warmUnfit()` found
   * nothing against it). A failure is logged and gives undefined: the caller boots as usual.
   *
   * @param platform - The platform.
   * @param options - The runtime's options.
   * @param helper - The guest's helper.
   * @param image - The image, with a snapshot.
   * @returns The runtime, or undefined for a cold start.
   */
  static async #resume(
    platform: Platform,
    options: RuntimeCreateOptions,
    helper: Uint8Array,
    image: Image,
  ): Promise<Runtime | undefined> {
    /**
     * Say why there is no warm start.
     *
     * @param why - The reason.
     * @returns Undefined, for the caller to return.
     */
    const cold = (why: string): undefined => {
      options.log?.(`warm start: ${why}; booting instead`);
      return undefined;
    };
    const info = image.manifest.snapshot!;
    let vm: Vm;
    try {
      // 'auto' fetches nothing on the way to ready: only a stored copy, which must be intact
      const bytes = await image.snapshot!({ fetch: options.warmStart !== 'auto' });
      vm = await Vm.boot({
        memoryMiB: info.memoryMiB,
        worker: options.worker,
        log: options.log,
        bin: { unc: UNC_SCRIPT, 'unc-helper': helper },
        restore: {
          snapshot: bytes,
          mounts: Object.fromEntries(
            info.mounts.map((path, i) => [path, fileFs('layer.erofs', image.layers[i]!)]),
          ),
        },
      });
    } catch (error) {
      return cold((error as Error).message);
    }
    const rt = new Runtime(vm, platform, loadOptions(options), options.plugins ?? []);
    rt.#helper = helper;
    rt.#log = options.log;
    rt.#add(image);
    try {
      // every resume starts with the random generator the snapshot saved: rekey it from the
      // host's bytes before anything is handed out (unkernel reseeds at a resume too; this does
      // not depend on it)
      await vm.sh(`${GUEST_HELPER} reseed`, {
        input: crypto.getRandomValues(new Uint8Array(RESEED_BYTES)),
      });
      await rt.#adopt(image, info);
      vm.watchBeat();
    } catch (error) {
      await vm.shutdown().catch(() => {});
      return cold((error as Error).message);
    }
    return rt;
  }

  /**
   * Take over the container a resumed snapshot holds: its layers (mounted at the restore), its
   * name, ports and tag, and its environment, output and end from the guest's files.
   *
   * @param image - The image.
   * @param info - The snapshot's description.
   * @returns A promise that settles once the container is followed.
   * @throws {UntainerError} `ERR_VM` when the guest has no environment saved for it, and what
   *   `Container.adopt()` throws.
   */
  async #adopt(image: Image, info: SnapshotInfo): Promise<void> {
    const c = info.container;
    for (const layer of image.manifest.layers) {
      const hex = layer.digest.slice('sha256:'.length);
      // mounted with the VM: unmounting it leaves the host's mount, which ends with the VM
      this.#layers.set(hex, Promise.resolve({ users: 1, unmount: async () => {} }));
    }
    this.#counter = Math.max(this.#counter, Number(c.id.replace(/^c/, '')) || 0);
    const env = savedEnv(await this.#vm.sh(`/bin/cat /run/unc/c/${quote(c.id)}/env.json`));
    const container = new Container(
      {
        id: c.id,
        name: c.name,
        manifest: image.manifest,
        source: image,
        env,
        argv: c.argv,
        workdir: c.workdir,
        user: c.user,
        init: c.init,
        probe: c.probe ? parseProbe(c.probe) : c.port ? { type: 'tcp', port: c.port } : undefined,
        port: c.port,
        oomTag: c.oomTag,
        logged: true,
      },
      this.#hostFor(image),
    );
    this.#containers.set(c.name, container);
    this.#oomTags.set(c.name, c.oomTag);
    this.#oomTagsGiven.add(c.oomTag);
    for (const port of c.ports) this.#ports.set(port, c.name);
    await container.adopt();
    this.#warm = container;
  }

  /**
   * Internal: save the VM with its one container running, for `untainer build --snapshot`. The
   * runtime must have been created with `logged`. The VM stops; the runtime is done.
   *
   * @returns The encoded snapshot, and what the manifest records of it.
   * @throws {UntainerError} `ERR_UNSUPPORTED` without exactly one container started `logged`,
   *   `ERR_VM` when the kernel cannot save itself.
   */
  async snapshot(): Promise<{
    vm: VmSnapshot;
    info: Omit<SnapshotInfo, 'file' | 'bytes' | 'size' | 'sha256'>;
  }> {
    const running = [...this.#containers.values()];
    if (!this.#logged || running.length !== 1) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        'a snapshot needs a runtime created with logged and exactly one container',
      );
    }
    const container = running[0]!;
    const spec = container.spec;
    const ports = [...this.#ports].filter(([, name]) => name === spec.name).map(([port]) => port);
    const saved: SnapshotContainer = {
      id: spec.id,
      name: spec.name,
      argv: spec.argv,
      workdir: spec.workdir,
      user: spec.user,
      init: spec.init,
      ...(spec.probe ? { probe: probeText(spec.probe) } : {}),
      ...(spec.port ? { port: spec.port } : {}),
      ports,
      oomTag: spec.oomTag,
    };
    const mounts = spec.manifest.layers.map(
      (layer) => `/run/unc/img/${layer.digest.slice('sha256:'.length)}`,
    );
    const guest = await guestHash(this.#helper);
    const memoryMiB = this.#vm.kernel.memoryMiB;
    this.#closed = true;
    const vm = await this.#vm.snapshot();
    return {
      vm,
      info: {
        fingerprint: vm.fingerprint,
        memory64: vm.memory64,
        memoryMiB,
        guest,
        mounts,
        container: saved,
      },
    };
  }

  /**
   * Whether the VM runs in a worker, as `createRuntime()` chose it (`RuntimeOptions.worker`).
   *
   * @returns True in a worker, false on the thread that created the runtime.
   */
  get worker(): boolean {
    return this.#vm.worker;
  }

  /**
   * The unkernel instance, for what untainer does not cover. Not covered by semver: it changes
   * with unkernel.
   *
   * @returns The kernel handle from unkernel's `createKernel()`.
   */
  get vm(): Vm['kernel'] {
    return this.#vm.kernel;
  }

  /**
   * The containers that have not exited yet.
   *
   * @returns A new array, in start order.
   */
  containers(): Container[] {
    return [...this.#containers.values()];
  }

  /**
   * Start a container from an image: a name or `name:tag` known to the runtime, or an `Image`
   * (which the runtime then knows too). Resolves once the container's first process runs; call
   * `ready()` to wait for its probe.
   *
   * @param image - The image, or its name.
   * @param options - Name, command, environment, user, init, probe; the plugins' `run` hooks may
   *   change them.
   * @returns The running container.
   * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` for an unknown name, `ERR_NAME_IN_USE` when a
   *   container of that name exists, `ERR_UNSUPPORTED` when the image has no command or the name
   *   is invalid or the runtime is shut down, `ERR_PROBE` for an invalid probe, `ERR_PORT_IN_USE`
   *   when another container listens on one of its ports, `ERR_VM` when the guest cannot set the
   *   container up.
   */
  async run(image: string | Image, options: RunOptions = {}): Promise<Container> {
    if (this.#closed) throw new UntainerError('ERR_UNSUPPORTED', 'the runtime is shut down');
    if (this.#vm.dead) throw this.#vm.dead;
    const img = typeof image === 'string' ? await this.#lookup(image) : this.#add(image);
    let opts = options;
    for (const plugin of this.#plugins) opts = plugin.runtime?.run?.(img.manifest, opts) ?? opts;
    const warm = this.#warm;
    if (!warm || warm.image !== img.manifest) return this.#start(img, opts);
    // the first run of the image gets the container a warm start resumed, when it asks for that
    // one; otherwise what a cold runtime would give: the resumed one goes, and the run starts
    this.#warm = undefined;
    // what the run asks for once the plugins had their say, as a cold start would start it
    const differs = warmDiffers(opts, warm);
    if (!differs) return warm;
    this.#log?.(
      `warm start: run() gives ${differs} other than the snapshot's container; stopping it and ` +
        'starting the run cold',
    );
    // the layers stay mounted (as the restore mounted them) while one container follows the other
    const held = await Promise.all(
      img.manifest.layers.map((layer, i) => this.#acquireLayer(layer.digest, img.layers[i]!)),
    );
    try {
      await warm.stop();
      return await this.#start(img, opts);
    } finally {
      await Promise.all(held.map((hex) => this.#releaseLayer(hex)));
    }
  }

  /**
   * Start a new container of an image: what `run()` does without a warm start.
   *
   * @param img - The image, known to the runtime.
   * @param opts - The run's options, after the plugins' `run` hooks.
   * @returns The running container.
   * @throws {UntainerError} What `run()` throws.
   */
  async #start(img: Image, opts: RunOptions): Promise<Container> {
    const { manifest } = img;
    const config = manifest.config;
    const argv = [
      ...(opts.entrypoint ?? config.entrypoint),
      ...(opts.cmd ?? (opts.entrypoint ? [] : config.cmd)),
    ];
    if (argv.length === 0) {
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `image ${imageName(manifest)} has no command; pass cmd`,
      );
    }
    const name = opts.name ?? this.#freeName(manifest.name);
    if (!NAME.test(name)) {
      throw new UntainerError('ERR_UNSUPPORTED', `invalid container name ${JSON.stringify(name)}`);
    }
    if (this.#containers.has(name)) {
      throw new UntainerError('ERR_NAME_IN_USE', `a container named ${name} already exists`);
    }
    // the network is the VM's, one for all containers: a port can be held by one of them only
    // the image's ports and probe are its command's: another command has neither
    const own = !opts.cmd && !opts.entrypoint;
    const ports = opts.ports ?? (own ? config.ports : []);
    for (const port of ports) {
      const holder = this.#ports.get(port);
      if (holder) {
        throw new UntainerError(
          'ERR_PORT_IN_USE',
          `port ${port} is taken by container ${holder}: containers share the VM's network, so ` +
            `${name} cannot listen on it too; stop ${holder}, or run ${name} with other ports`,
        );
      }
    }
    const id = `c${++this.#counter}`;
    // the smallest free tag: it adds tag / 1000 of the VM's memory to the process's score when
    // the kernel picks what to kill, so small ones barely change its choice
    const tags = new Set(this.#oomTags.values());
    let oomTag = 1;
    while (tags.has(oomTag)) oomTag++;
    const probeText = opts.probe ?? (own ? manifest.profile?.probe : undefined);
    const port = config.ports[0];
    const container = new Container(
      {
        id,
        name,
        manifest,
        source: img,
        env: { ...config.env, ...opts.env },
        argv,
        workdir: opts.workdir ?? config.workdir,
        user: opts.user ?? config.user,
        init: opts.init ?? true,
        probe:
          typeof probeText === 'string'
            ? parseProbe(probeText)
            : (probeText ?? (own && port ? { type: 'tcp', port } : undefined)),
        port,
        oomTag,
        logged: this.#logged,
      },
      this.#hostFor(img),
    );
    this.#containers.set(name, container);
    this.#oomTags.set(name, oomTag);
    this.#oomTagsGiven.add(oomTag);
    for (const port of ports) this.#ports.set(port, name);
    const acquired: string[] = [];
    try {
      for (const [i, layer] of manifest.layers.entries()) {
        acquired.push(await this.#acquireLayer(layer.digest, img.layers[i]!));
      }
      const lower = acquired.toReversed().join(':');
      await this.#vm.sh(`/bin/sh /run/unc/bin/unc create ${quote(id)} ${quote(lower)}`);
      // what the guest binds into the container's root before it starts: one line per volume
      const lines = await this.#acquireVolumes(id, opts.volumes ?? {});
      if (lines.length) {
        await this.#vm.sh(`/bin/cat > /run/unc/c/${quote(id)}/volumes`, {
          input: `${lines.join('\n')}\n`,
        });
      }
      await this.#writeHosts();
      await container.start();
    } catch (error) {
      this.#containers.delete(name);
      this.#oomTags.delete(name);
      await this.#vm.run(`/bin/sh /run/unc/bin/unc rm ${quote(id)}`);
      await Promise.all(acquired.map((hex) => this.#releaseLayer(hex)));
      await this.#releaseVolumes(id);
      this.#releasePorts(name);
      throw error;
    }
    return container;
  }

  /**
   * Start a set of services, as `compose up` does: each container named after its service (the
   * others reach it under that host name), started once every service it depends on is ready
   * (its probe passed), the independent ones at once. When one fails to start or to get ready, the
   * ones already started are stopped again.
   *
   * @param services - Services by name.
   * @param opts - `timeout`: how long each service may take to get ready, in ms (default 60 s);
   *   `onStart`: called with each container as soon as it runs, before it is ready (to follow its
   *   logs while the others start).
   * @returns The containers, by service name, all ready.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for a dependency on an unknown service or a cycle,
   *   and what `run()` and `ready()` throw for the service that failed.
   * @example
   * const { db, api } = await rt.up({
   *   db: { image: 'postgres', env: { POSTGRES_PASSWORD: 'dev' } },
   *   api: { image: 'api', dependsOn: ['db'] },
   * });
   */
  async up(
    services: Record<string, ServiceOptions>,
    opts: { timeout?: number; onStart?: (name: string, container: Container) => void } = {},
  ): Promise<Record<string, Container>> {
    for (const [name, service] of Object.entries(services)) {
      for (const dep of service.dependsOn ?? []) {
        if (!services[dep]) {
          throw new UntainerError(
            'ERR_UNSUPPORTED',
            `service ${name} depends on ${dep}, which is not a service`,
          );
        }
      }
    }
    // a cycle would wait forever: refuse it up front
    const state = new Map<string, 'visiting' | 'done'>();
    /**
     * Walk a service's dependencies, depth first.
     *
     * @param name - The service.
     * @param path - The services on the way to it.
     * @returns Nothing.
     */
    const visit = (name: string, path: string[]): void => {
      if (state.get(name) === 'done') return;
      if (state.get(name) === 'visiting') {
        throw new UntainerError(
          'ERR_UNSUPPORTED',
          `services depend on each other in a cycle: ${[...path, name].join(' -> ')}`,
        );
      }
      state.set(name, 'visiting');
      for (const dep of services[name]!.dependsOn ?? []) visit(dep, [...path, name]);
      state.set(name, 'done');
    };
    for (const name of Object.keys(services)) visit(name, []);
    const started: Container[] = [];
    const ready = new Map<string, Promise<Container>>();
    /**
     * Start a service once its dependencies are ready, and wait for it to be ready too.
     *
     * @param name - The service.
     * @returns Its container, ready.
     */
    const start = (name: string): Promise<Container> => {
      let pending = ready.get(name);
      if (!pending) {
        pending = (async () => {
          const { image, dependsOn, ...run } = services[name]!;
          await Promise.all((dependsOn ?? []).map(start));
          const container = await this.run(image, { ...run, name });
          started.push(container);
          opts.onStart?.(name, container);
          await container.ready({ timeout: opts.timeout });
          return container;
        })();
        ready.set(name, pending);
      }
      return pending;
    };
    const names = Object.keys(services);
    const results = await Promise.allSettled(names.map(start));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) {
      await Promise.all(started.map((c) => c.stop({ timeout: 2000 }).catch(() => {})));
      throw failed.reason;
    }
    return Object.fromEntries(
      names.map((n, i) => [n, (results[i] as PromiseFulfilledResult<Container>).value]),
    );
  }

  /**
   * Stop every container, then flush the guest and power the VM off. Calling it again does
   * nothing.
   *
   * @param opts - `timeout`: milliseconds each container gets between SIGTERM and SIGKILL.
   * @returns A promise that settles once the VM is gone.
   */
  async shutdown(opts: { timeout?: number } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#background.abort();
    if (!this.#vm.dead) {
      await Promise.all(
        this.containers().map((c) => c.stop({ timeout: opts.timeout }).catch(() => {})),
      );
    }
    // containers that exited a moment ago may still be cleaning up in the VM: let them finish
    await Promise.allSettled(this.#releasing);
    // the VM syncs its file systems before it powers off: the disk has every write after this
    await this.#vm.shutdown();
    this.#disk?.release();
  }

  /**
   * The runtime's side of a container of an image: its VM, its release and the plugins' exit hooks.
   *
   * @param img - The image.
   * @returns The host object.
   */
  #hostFor(img: Image): ContainerHost {
    return {
      vm: this.#vm,
      released: (c) => this.#release(c, img),
      exited: (c, status) => {
        for (const plugin of this.#plugins) plugin.runtime?.exit?.(c, status);
      },
      oomTags: () => this.#oomTagsGiven,
      ready: () => this.#fetchSnapshotLater(img),
    };
  }

  /**
   * With `warmStart: 'auto'` that booted for want of the snapshot: fetch it into the store, in
   * the background, once a container of its image is first ready, so that the next start resumes
   * it. Only once; shutdown stops it, and a failure is only logged.
   *
   * @param img - The image of the container that got ready.
   * @returns Nothing; the fetch goes on in the background.
   */
  #fetchSnapshotLater(img: Image): void {
    const image = this.#snapshotLater;
    if (!image || image.manifest !== img.manifest || this.#closed) return;
    this.#snapshotLater = undefined;
    const { signal } = this.#background;
    void image.fetchSnapshot!(signal).then(
      (stored) => {
        if (stored) this.#log?.('warm start: the snapshot is stored for the next start');
      },
      (error: unknown) => {
        if (!signal.aborted) {
          this.#log?.(`warm start: the snapshot could not be stored: ${(error as Error).message}`);
        }
      },
    );
  }

  /**
   * An image by name, or by reference when no image has that name: a reference that resolves
   * (`gh:...`, a URL) or a path is loaded once and kept under the reference.
   *
   * @param ref - A name, `name:tag`, a reference or a path.
   * @returns The image.
   * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND` for an unknown name, and whatever loading the
   *   reference throws.
   */
  async #lookup(ref: string): Promise<Image> {
    const known = this.#images.get(ref) ?? this.#images.get(`${ref}:latest`);
    if (known) return known;
    const path = /^(\.{1,2}\/|\/|file:)/.test(ref);
    if (!path && !(await resolveReference(ref, this.#load.resolvers))) return this.#find(ref);
    const image = this.#add(await this.#platform.loadImage(ref, this.#load));
    this.#images.set(ref, image);
    return image;
  }

  /**
   * Look an image up by name; `name` alone also finds `name:latest`.
   *
   * @param name - `name` or `name:tag`.
   * @returns The image.
   * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND`, listing the names the runtime knows.
   */
  #find(name: string): Image {
    const image = this.#images.get(name) ?? this.#images.get(`${name}:latest`);
    if (image) return image;
    const known = [...this.#images.keys()].join(', ') || 'none';
    throw new UntainerError('ERR_IMAGE_NOT_FOUND', `no image named ${name} (known: ${known})`);
  }

  /**
   * Register an image under `name:tag`, and under `name` unless another image already has it.
   *
   * @param image - The image.
   * @returns The same image.
   * @throws {UntainerError} `ERR_MANIFEST` when the number of layer sources differs from the
   *   number of layers in the manifest.
   */
  #add(image: Image): Image {
    if (image.layers.length !== image.manifest.layers.length) {
      throw new UntainerError(
        'ERR_MANIFEST',
        `image ${imageName(image.manifest)} has ${image.layers.length} layer sources for ${image.manifest.layers.length} layers`,
      );
    }
    this.#images.set(imageName(image.manifest), image);
    if (!this.#images.has(image.manifest.name)) this.#images.set(image.manifest.name, image);
    return image;
  }

  /**
   * Pick a container name from an image name that no running container uses: the image name
   * made safe for a host name, then `-2`, `-3` and so on.
   *
   * @param base - The image name.
   * @returns A free name.
   */
  #freeName(base: string): string {
    const stem =
      base
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, '-')
        .replace(/^[^a-z0-9]+/, '') || 'c';
    if (!this.#containers.has(stem)) return stem;
    for (let i = 2; ; i++) if (!this.#containers.has(`${stem}-${i}`)) return `${stem}-${i}`;
  }

  /**
   * Make a layer available in the guest at /run/unc/layers/HEX, or count one more user of it
   * if it already is. Concurrent calls for the same layer share one mount.
   *
   * @param digest - The layer's `sha256:` digest.
   * @param source - Where its bytes come from.
   * @returns The digest's hex part, which names the layer in the guest.
   * @throws {UntainerError} `ERR_VM` when the guest cannot mount it.
   */
  async #acquireLayer(digest: string, source: LayerSource): Promise<string> {
    const hex = digest.slice('sha256:'.length);
    let entry = this.#layers.get(hex);
    if (!entry) {
      const unmounting = this.#unmounting.get(hex);
      entry = unmounting
        ? unmounting.catch(() => {}).then(() => this.#mountLayer(hex, source))
        : this.#mountLayer(hex, source);
      this.#layers.set(hex, entry);
      entry.catch(() => this.#layers.delete(hex));
    }
    (await entry).users++;
    return hex;
  }

  /**
   * Serve a layer file over 9p and mount it through a direct-I/O loop device.
   *
   * @param hex - The layer's digest, hex part.
   * @param source - Where its bytes come from.
   * @returns The mounted layer, with no users yet.
   * @throws {UntainerError} `ERR_VM` when the guest cannot mount it; the 9p mount is removed.
   */
  async #mountLayer(hex: string, source: LayerSource): Promise<MountedLayer> {
    const unmount = await this.#vm.mountFile(`/run/unc/img/${hex}`, 'layer.erofs', source);
    try {
      await this.#vm.sh(`/bin/sh /run/unc/bin/unc layer ${hex}`);
    } catch (error) {
      await unmount();
      throw error;
    }
    return { users: 0, unmount };
  }

  /**
   * Count one user less of a layer, and unmount it when none is left. The loop device detaches
   * by itself at umount.
   *
   * @param hex - The layer's digest, hex part.
   * @returns A promise that settles once the layer is released or still in use.
   */
  async #releaseLayer(hex: string): Promise<void> {
    const entry = this.#layers.get(hex);
    if (!entry) return;
    const layer = await entry.catch(() => undefined);
    if (!layer || --layer.users > 0) return;
    this.#layers.delete(hex);
    const done = (async () => {
      await this.#vm.run(`/bin/sh /run/unc/bin/unc unlayer ${hex}`);
      await layer.unmount();
    })();
    this.#unmounting.set(hex, done);
    try {
      await done;
    } finally {
      if (this.#unmounting.get(hex) === done) this.#unmounting.delete(hex);
    }
  }

  /**
   * Forget a container that has exited: drop its name from the hosts file and release its
   * layers. Called by the container itself.
   *
   * @param container - The container.
   * @param image - The image it ran.
   * @returns A promise that settles once everything is released.
   */
  async #release(container: Container, image: Image): Promise<void> {
    if (this.#containers.get(container.name) === container) {
      this.#containers.delete(container.name);
      this.#oomTags.delete(container.name);
    }
    this.#releasePorts(container.name);
    // a VM that no longer answers has nothing to clean up that anyone could reach
    if (this.#vm.dead) return;
    const releasing = (async () => {
      await this.#releaseVolumes(container.id);
      await this.#writeHosts();
      await Promise.all(
        image.manifest.layers.map((layer) =>
          this.#releaseLayer(layer.digest.slice('sha256:'.length)),
        ),
      );
    })();
    this.#releasing.add(releasing);
    try {
      await releasing;
    } finally {
      this.#releasing.delete(releasing);
    }
  }

  /**
   * Make a container's volumes available in the guest, and say how the guest binds them: a tmpfs
   * of its own, or a bind of a file system the host serves (a memory volume, a host directory),
   * mounted once for all the containers given the same volume.
   *
   * @param id - The container.
   * @param volumes - Container paths to volumes.
   * @returns For the guest, one line per volume: `tmpfs OPTIONS PATH`, `bind SOURCE PATH` or `robind SOURCE PATH`.
   * @throws {UntainerError} `ERR_UNSUPPORTED` for a path that is not absolute, or a host directory outside Node.
   */
  async #acquireVolumes(id: string, volumes: Record<string, Volume>): Promise<string[]> {
    const lines: string[] = [];
    const held: string[] = [];
    this.#heldVolumes.set(id, held);
    for (const [target, volume] of Object.entries(volumes)) {
      if (!target.startsWith('/') || /[\n\t]/.test(target) || target.split('/').includes('..')) {
        throw new UntainerError(
          'ERR_UNSUPPORTED',
          `volume path ${JSON.stringify(target)} must be absolute`,
        );
      }
      if (volume.kind === 'tmpfs') {
        lines.push(`tmpfs mode=755${volume.sizeMiB ? `,size=${volume.sizeMiB}m` : ''} ${target}`);
        continue;
      }
      if (volume.kind === 'disk') {
        if (!this.#disk) {
          throw new UntainerError(
            'ERR_UNSUPPORTED',
            `disk volume ${volume.name} needs a runtime with a disk: createRuntime({ disk: { name } })`,
          );
        }
        // the guest mounted the disk at /data at its boot; the volume is a directory there
        const dir = `/data/untainer/volumes/${volume.name}`;
        const r = await this.#vm.run(
          `/bin/grep -q ' /data ext4 ' /proc/mounts && /bin/mkdir -p ${quote(dir)}`,
        );
        if (r.exitCode !== 0) {
          throw new UntainerError(
            'ERR_VM',
            `the disk is not mounted at /data in the guest: ${r.stderr.trim() || 'no ext4 there'}`,
          );
        }
        lines.push(`${volume.readOnly ? 'robind' : 'bind'} ${dir} ${target}`);
        continue;
      }
      let key: string;
      let make: () => Promise<KernelFs>;
      if (volume.kind === 'host') {
        const platform = this.#platform;
        if (!platform.hostDirFs || !volume.path) {
          throw new UntainerError('ERR_UNSUPPORTED', 'a host directory volume needs Node');
        }
        key = `host:${volume.readOnly ? 'ro' : 'rw'}:${volume.path}`;
        const path = volume.path;
        make = async () => ownedFs(await platform.hostDirFs!(path));
      } else {
        let k = this.#volumeKeys.get(volume);
        if (!k) {
          k = `memory:${++this.#counter}`;
          this.#volumeKeys.set(volume, k);
        }
        key = k;
        make = async () => volume.fs as KernelFs;
      }
      let entry = this.#volumes.get(key);
      if (!entry) {
        const path = `/run/unc/v/${this.#volumes.size}-${++this.#counter}`;
        entry = {
          path,
          users: 0,
          unmount: make().then((fs) => this.#vm.mountFs(path, fs, Boolean(volume.readOnly))),
        };
        this.#volumes.set(key, entry);
        entry.unmount.catch(() => this.#volumes.delete(key));
      }
      await entry.unmount;
      entry.users++;
      held.push(key);
      lines.push(`${volume.readOnly ? 'robind' : 'bind'} ${entry.path} ${target}`);
    }
    return lines;
  }

  /**
   * Let go of the ports a container held.
   *
   * @param name - The container's name.
   * @returns Nothing.
   */
  #releasePorts(name: string): void {
    for (const [port, holder] of this.#ports) if (holder === name) this.#ports.delete(port);
  }

  /**
   * Let go of a container's volumes: a volume the host serves is unmounted once no container
   * holds it.
   *
   * @param id - The container.
   * @returns A promise that settles once released.
   */
  async #releaseVolumes(id: string): Promise<void> {
    for (const key of this.#heldVolumes.get(id) ?? []) {
      const entry = this.#volumes.get(key);
      if (!entry || --entry.users > 0) continue;
      this.#volumes.delete(key);
      await (await entry.unmount)().catch(() => {});
    }
    this.#heldVolumes.delete(id);
  }

  /**
   * Rewrite the hosts file every container sees, mapping each container name to 127.0.0.1 (the
   * containers share the VM's network).
   *
   * @returns A promise that settles once the guest has the new file.
   * @throws {UntainerError} `ERR_VM` when the guest cannot write it.
   */
  async #writeHosts(): Promise<void> {
    const names = [...this.#containers.keys()].join(' ');
    await this.#vm.sh('/bin/sh /run/unc/bin/unc hosts', {
      input: `127.0.0.1\tlocalhost ${names}\n::1\tlocalhost\n`,
    });
  }
}

/**
 * The platform-independent part of `createRuntime()`. Internal: the package entries call it
 * with their platform.
 *
 * @param platform - How to load the guest helper.
 * @param options - Runtime options.
 * @returns The runtime.
 * @throws {UntainerError} As `Runtime.create()`.
 */
export function createRuntimeWith(
  platform: Platform,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  return Runtime.create(platform, options);
}

/**
 * Open the persistent disk of a runtime through its platform.
 *
 * @param platform - The platform.
 * @param name - The disk's name.
 * @returns The disk, held until `release()`.
 * @throws {UntainerError} `ERR_UNSUPPORTED` for a bad name or a platform without disks, and what
 *   the platform throws for a disk another runtime has.
 */
async function openDisk(
  platform: Platform,
  name: string,
): Promise<{ spec: unknown; release(): void }> {
  if (!DISK_NAME.test(name)) {
    throw new UntainerError(
      'ERR_UNSUPPORTED',
      `a disk's name is letters, digits, ., _ and -, not ${JSON.stringify(name)}`,
    );
  }
  if (!platform.disk) throw new UntainerError('ERR_UNSUPPORTED', 'this platform has no disks');
  return platform.disk(name);
}

/**
 * The guest memory for a runtime that was given no `memoryMiB`: the sum of what its images say
 * they need, when every one of them says it.
 *
 * @param images - The images given to `createRuntime()`.
 * @returns The sum of their `profile.memoryMiB`, or 1024.
 */
function defaultMemory(images: readonly Image[]): number {
  const needs = images.map((image) => image.manifest.profile?.memoryMiB);
  if (needs.length === 0 || needs.some((n) => n === undefined)) return 1024;
  return needs.reduce((sum, n) => sum! + n!, 0)!;
}

/**
 * The options for loading images by reference, from the runtime's options.
 *
 * @param options - The runtime's options.
 * @returns Resolvers, store and cache, as far as given.
 */
function loadOptions(options: RuntimeOptions): LoadImageOptions {
  const plugins = options.plugins ?? [];
  const resolvers = [...(options.resolvers ?? []), ...plugins.flatMap((p) => p.resolvers ?? [])];
  return {
    resolvers: resolvers.length ? resolvers : undefined,
    store: options.store ?? plugins.findLast((p) => p.store)?.store,
    cache: options.cache,
    auth: options.auth,
    onWarning: options.onWarning,
  };
}

/**
 * The SHA-256 of the guest's files (`unc` and `unc-helper`), which a snapshot records: a restore
 * needs the guest it was made with.
 *
 * @param helper - The helper's bytes.
 * @returns The hash, in hex.
 */
export async function guestHash(helper: Uint8Array): Promise<string> {
  const script = new TextEncoder().encode(UNC_SCRIPT);
  const both = new Uint8Array(script.length + helper.length);
  both.set(script);
  both.set(helper, script.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', both));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A probe as `parseProbe()` reads it.
 *
 * @param probe - The probe.
 * @returns `tcp:<port>`, `http:<port><path>` or `exec:<command>`.
 */
function probeText(probe: Probe): string {
  if (probe.type === 'tcp') return `tcp:${probe.port}`;
  if (probe.type === 'http') return `http:${probe.port}${probe.path}`;
  return `exec:${probe.command.join(' ')}`;
}

/**
 * The environment a container started with, as `Container.start()` saved it in the guest for a
 * snapshot (`env.json`).
 *
 * @param text - The file's content.
 * @returns The environment.
 * @throws {UntainerError} `ERR_VM` when it is not an object of strings.
 */
function savedEnv(text: string): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((v) => typeof v !== 'string')
  ) {
    throw new UntainerError('ERR_VM', "the snapshot's container has no saved environment");
  }
  return value as Record<string, string>;
}

/**
 * What keeps a warm start from applying, if anything: not one image with a snapshot, an option
 * the snapshot does not have, or guest files other than the snapshot's.
 *
 * @param options - The runtime's options.
 * @param images - The loaded images.
 * @param helper - The guest's helper, whose hash the snapshot must have recorded.
 * @returns The reason, or undefined when the snapshot fits.
 */
async function warmUnfit(
  options: RuntimeCreateOptions,
  images: readonly Image[],
  helper: Uint8Array,
): Promise<string | undefined> {
  const image = images[0];
  const info = image?.manifest.snapshot;
  if (images.length !== 1 || !image || !info || !image.snapshot) {
    return 'not one image with a snapshot';
  }
  if (options.net || options.disk || options.memoryGuard !== undefined || options.logged) {
    return 'net, disk or memoryGuard given, which the snapshot does not have';
  }
  // it could be the same build, but only booting it would tell, after fetching the snapshot
  if (options.kernel !== undefined) return 'a kernel given, and the snapshot has its own';
  if (options.memoryMiB !== undefined && options.memoryMiB !== info.memoryMiB) {
    return `memoryMiB ${options.memoryMiB}, the snapshot's is ${info.memoryMiB}`;
  }
  if ((await guestHash(helper)) !== info.guest) {
    return 'the snapshot was made with other guest files';
  }
  return undefined;
}

/**
 * What a `run()` asks for that the container a warm start resumed does not have, if anything.
 * `name`, `init`, `env`, `user` and `workdir` may be given as the snapshot started it (`env`
 * added to the image's), so that one `run()` serves a warm and a cold start; any other option
 * given differs. `cmd` and `entrypoint` fit only a snapshot started with a command of its own
 * that they make again: a run given a command has neither the image's ports nor its probe,
 * which a snapshot of the image's own command has.
 *
 * @param options - The run's options.
 * @param warm - The resumed container.
 * @returns The options that differ, as `env, cmd`, or undefined when the run may have it.
 */
function warmDiffers(options: RunOptions, warm: Container): string | undefined {
  const { config } = warm.image;
  const ownCommand = sameArgv(warm.spec.argv, [...config.entrypoint, ...config.cmd]);
  const argv = [
    ...(options.entrypoint ?? config.entrypoint),
    ...(options.cmd ?? (options.entrypoint ? [] : config.cmd)),
  ];
  const differs = Object.entries(options).filter(([key, value]) => {
    if (value === undefined) return false;
    if (key === 'name') return value !== warm.name;
    if (key === 'init') return value !== warm.spec.init;
    if (key === 'env') return !sameEnv({ ...config.env, ...value }, warm.spec.env);
    if (key === 'cmd' || key === 'entrypoint') return ownCommand || !sameArgv(argv, warm.spec.argv);
    if (key === 'user') return value !== warm.spec.user;
    if (key === 'workdir') return value !== warm.spec.workdir;
    return true;
  });
  return differs.length ? differs.map(([key]) => key).join(', ') : undefined;
}

/**
 * Whether two commands are the same.
 *
 * @param a - One.
 * @param b - The other.
 * @returns True when they have the same words in the same order.
 */
function sameArgv(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((word, i) => word === b[i]);
}

/**
 * Whether two environments have the same variables with the same values.
 *
 * @param a - One.
 * @param b - The other.
 * @returns True when they are equal.
 */
function sameEnv(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => b[k] === a[k]);
}
