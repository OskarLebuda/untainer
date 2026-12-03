import { UntainerError } from '../core/errors.ts';
import { parseProbe, type Probe } from '../core/probe.ts';
import { UNC_SCRIPT } from '../guest/unc.ts';
import { Container } from './container.ts';
import { imageName, type Image } from './image.ts';
import { quote } from './shell.ts';
import { Vm, type VmNet } from './vm.ts';

/** What differs between Node and the browser. */
export interface Platform {
  /** The bytes of `guest/unc-helper.aarch64`. */
  helper(): Promise<Uint8Array>;
}

/** Options for `createRuntime()`. */
export interface RuntimeOptions {
  /** Images to load before the first `run()`. `run()` also takes images that are not listed here. */
  images?: Array<Image | Promise<Image>>;
  /** Guest memory in MiB. Default 1024. */
  memoryMiB?: number;
  /** Outbound network for the guest, an unkernel network backend such as `directBackend()`. Default: none. */
  net?: VmNet;
  /** Diagnostics from the VM. Default: ignored. */
  log?: (message: string) => void;
}

/** Options for `rt.run()`. */
export interface RunOptions {
  /** Container name, unique in the runtime; other containers reach it under this host name. Default: from the image. */
  name?: string;
  /** Added to the image's environment. */
  env?: Record<string, string>;
  /** Replaces the image's entrypoint. */
  entrypoint?: string[];
  /** Replaces the image's command. */
  cmd?: string[];
  /** Working directory. Default: the image's. Created for the container's user if the image lacks it. */
  workdir?: string;
  /** user, uid, user:group or uid:gid, looked up in the container's /etc/passwd and /etc/group. Default: the image's. */
  user?: string;
  /**
   * Run a small init as PID 1 that forwards signals to the command and reaps orphaned processes.
   * Default true, unlike Docker: without it, a command that installs no SIGTERM handler ignores
   * `stop()` until the timeout. Pass false for images that bring their own init.
   */
  init?: boolean;
  /** Readiness probe for `ready()`. Default: the image's, else TCP on its first port. */
  probe?: Probe | string;
}

interface MountedLayer {
  users: number;
  unmount: () => Promise<void>;
}

const NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

/**
 * Containers in one unkernel VM. Containers share the VM's network: each reaches the others by name.
 *
 * @example
 * const rt = await createRuntime({ images: [await loadImageDir("./dist/hello")] });
 * const web = await rt.run("hello");
 * await web.ready();
 * await rt.shutdown();
 */
export class Runtime {
  readonly #vm: Vm;
  readonly #images = new Map<string, Image>();
  readonly #layers = new Map<string, Promise<MountedLayer>>();
  readonly #containers = new Map<string, Container>();
  #counter = 0;
  #closed = false;

  private constructor(vm: Vm) {
    this.#vm = vm;
  }

  /** @internal Use `createRuntime()`. */
  static async create(platform: Platform, options: RuntimeOptions): Promise<Runtime> {
    const [helper, images] = await Promise.all([
      platform.helper(),
      Promise.all((options.images ?? []).map((image) => Promise.resolve(image))),
    ]);
    const vm = await Vm.boot({
      memoryMiB: options.memoryMiB ?? 1024,
      net: options.net,
      log: options.log,
      bin: { unc: UNC_SCRIPT, 'unc-helper': helper },
    });
    await vm.sh('/bin/sh /run/unc/bin/unc init');
    const rt = new Runtime(vm);
    for (const image of images) rt.#add(image);
    return rt;
  }

  /** The unkernel instance. Unstable: not covered by semver. */
  get vm(): Vm['kernel'] {
    return this.#vm.kernel;
  }

  /** Containers that have not exited yet. */
  containers(): Container[] {
    return [...this.#containers.values()];
  }

  /**
   * Start a container from an image: a name or `name:tag` from `images`, or an `Image`.
   * Resolves once its first process runs; call `ready()` to wait for its probe.
   *
   * @throws {UntainerError} `ERR_IMAGE_NOT_FOUND`, `ERR_NAME_IN_USE`, `ERR_UNSUPPORTED`.
   */
  async run(image: string | Image, opts: RunOptions = {}): Promise<Container> {
    if (this.#closed) throw new UntainerError('ERR_UNSUPPORTED', 'the runtime is shut down');
    const img = typeof image === 'string' ? this.#find(image) : this.#add(image);
    const { manifest } = img;
    const config = manifest.config;
    const argv = [
      ...(opts.entrypoint ?? config.entrypoint),
      ...(opts.cmd ?? (opts.entrypoint ? [] : config.cmd)),
    ];
    if (argv.length === 0)
      throw new UntainerError(
        'ERR_UNSUPPORTED',
        `image ${imageName(manifest)} has no command; pass cmd`,
      );
    const name = opts.name ?? this.#freeName(manifest.name);
    if (!NAME.test(name))
      throw new UntainerError('ERR_UNSUPPORTED', `invalid container name ${JSON.stringify(name)}`);
    if (this.#containers.has(name))
      throw new UntainerError('ERR_NAME_IN_USE', `a container named ${name} already exists`);
    const id = `c${++this.#counter}`;
    const probeText = opts.probe ?? manifest.profile?.probe;
    const port = config.ports[0];
    const container = new Container(
      {
        id,
        name,
        manifest,
        env: { ...config.env, ...opts.env },
        argv,
        workdir: opts.workdir ?? config.workdir,
        user: opts.user ?? config.user,
        init: opts.init ?? true,
        probe:
          typeof probeText === 'string'
            ? parseProbe(probeText)
            : (probeText ?? (port ? { type: 'tcp', port } : undefined)),
        port,
      },
      { vm: this.#vm, released: (c) => this.#release(c, img) },
    );
    this.#containers.set(name, container);
    try {
      const hashes = await Promise.all(
        manifest.layers.map((layer, i) => this.#acquireLayer(layer.digest, img.layers[i]!)),
      );
      await this.#vm.sh(
        `/bin/sh /run/unc/bin/unc create ${quote(id)} ${quote(hashes.toReversed().join(':'))}`,
      );
      await this.#writeHosts();
      await container.start();
    } catch (error) {
      this.#containers.delete(name);
      await this.#vm.run(`/bin/sh /run/unc/bin/unc rm ${quote(id)}`);
      await Promise.all(manifest.layers.map((layer) => this.#releaseLayer(layer.digest)));
      throw error;
    }
    return container;
  }

  /** Stop every container, then power the VM off. */
  async shutdown(opts: { timeout?: number } = {}): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.all(
      this.containers().map((c) => c.stop({ timeout: opts.timeout }).catch(() => {})),
    );
    await this.#vm.shutdown();
  }

  #find(name: string): Image {
    const image = this.#images.get(name) ?? this.#images.get(`${name}:latest`);
    if (image) return image;
    const known = [...this.#images.keys()].join(', ') || 'none';
    throw new UntainerError('ERR_IMAGE_NOT_FOUND', `no image named ${name} (known: ${known})`);
  }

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

  #freeName(base: string): string {
    const stem =
      base
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, '-')
        .replace(/^[^a-z0-9]+/, '') || 'c';
    if (!this.#containers.has(stem)) return stem;
    for (let i = 2; ; i++) if (!this.#containers.has(`${stem}-${i}`)) return `${stem}-${i}`;
  }

  async #acquireLayer(digest: string, source: Image['layers'][number]): Promise<string> {
    const hex = digest.slice('sha256:'.length);
    let entry = this.#layers.get(hex);
    if (!entry) {
      entry = (async () => {
        const unmount = await this.#vm.mountFile(`/run/unc/img/${hex}`, 'layer.erofs', source);
        try {
          await this.#vm.sh(`/bin/sh /run/unc/bin/unc layer ${hex}`);
        } catch (error) {
          await unmount();
          throw error;
        }
        return { users: 0, unmount };
      })();
      this.#layers.set(hex, entry);
      entry.catch(() => this.#layers.delete(hex));
    }
    (await entry).users++;
    return hex;
  }

  async #releaseLayer(digest: string): Promise<void> {
    const hex = digest.slice('sha256:'.length);
    const entry = this.#layers.get(hex);
    if (!entry) return;
    const layer = await entry.catch(() => undefined);
    if (!layer || --layer.users > 0) return;
    this.#layers.delete(hex);
    await this.#vm.run(`/bin/sh /run/unc/bin/unc unlayer ${hex}`);
    await layer.unmount();
  }

  async #release(container: Container, image: Image): Promise<void> {
    if (this.#containers.get(container.name) === container) this.#containers.delete(container.name);
    await this.#writeHosts();
    await Promise.all(image.manifest.layers.map((layer) => this.#releaseLayer(layer.digest)));
  }

  async #writeHosts(): Promise<void> {
    const names = [...this.#containers.keys()].join(' ');
    await this.#vm.sh('/bin/sh /run/unc/bin/unc hosts', {
      input: `127.0.0.1\tlocalhost ${names}\n::1\tlocalhost\n`,
    });
  }
}

/** @internal The platform-independent part of `createRuntime()`. */
export function createRuntimeWith(
  platform: Platform,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  return Runtime.create(platform, options);
}
