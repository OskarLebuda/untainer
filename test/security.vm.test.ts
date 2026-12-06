// What a container can reach of its host (Node). docs/security.md says what these tests show.
import { createServer, Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { directBackend as unkernelDirect } from 'unkernel/node';
import { afterEach, expect, test } from 'vite-plus/test';
import {
  createRuntime,
  directBackend,
  policyBackend,
  publishPort,
  type BlockedConnection,
  type NetBackend,
  type Runtime,
} from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

/**
 * Record every TCP server this process starts to listen while `fn` runs.
 *
 * @param fn - What to watch.
 * @returns The addresses asked for, as `listen()` got them.
 */
async function listensDuring(fn: () => Promise<void>): Promise<string[]> {
  const asked: string[] = [];
  const proto = Server.prototype as unknown as Record<'listen', (...a: unknown[]) => Server>;
  const listen = Object.getOwnPropertyDescriptor(proto, 'listen')!;
  proto.listen = function (this: Server, ...args: unknown[]) {
    asked.push(JSON.stringify(args.filter((a) => typeof a !== 'function')));
    return (listen.value as (...a: unknown[]) => Server).apply(this, args);
  };
  try {
    await fn();
  } finally {
    Object.defineProperty(proto, 'listen', listen);
  }
  return asked;
}

/**
 * A host server that answers every connection with `token` and counts them.
 *
 * @param host - The address to listen on.
 * @param token - What it answers.
 * @returns Its port, its count, and a way to close it.
 */
async function server(
  host: string,
  token: string,
): Promise<{ port: number; hits: () => number; close: () => void }> {
  let hits = 0;
  const s = createServer((socket) => {
    hits++;
    socket.end(`HTTP/1.0 200 OK\r\n\r\n${token}\n`);
  });
  await new Promise<void>((resolve) => s.listen(0, host, resolve));
  return {
    port: (s.address() as { port: number }).port,
    hits: () => hits,
    close: () => void s.close(),
  };
}

/**
 * A non-internal IPv4 address of this host, if it has one.
 *
 * @returns The address, or undefined.
 */
function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
}

/**
 * Fetch a URL from inside a container with BusyBox wget.
 *
 * @param runtime - The runtime.
 * @param url - The URL.
 * @returns What wget printed (its output or its error) and its exit code.
 */
async function wget(
  runtime: Runtime,
  url: string,
): Promise<{ out: string; exitCode: number | null }> {
  const c = runtime.containers().find((x) => x.name === 'probe')!;
  const r = await c.exec('/bin/sh', ['-c', `wget -T 5 -qO- ${url} 2>&1`]);
  return { out: r.stdout.trim(), exitCode: r.exitCode };
}

test('a runtime listens on no host port unless a port is published', async () => {
  let web: Awaited<ReturnType<Runtime['run']>> | undefined;
  const image = await helloImage();
  expect(
    await listensDuring(async () => {
      rt = await createRuntime({ images: [image] });
      web = await rt.run('hello', { name: 'web' });
      await web.ready();
      await (await web.fetch('/')).text();
    }),
  ).toEqual([]);
  // publishPort() is the one way in, on 127.0.0.1 unless told otherwise
  const asked = await listensDuring(async () => {
    const published = await publishPort(web!, { hostPort: 0, containerPort: 8080 });
    await published.close();
  });
  expect(asked).toEqual(['[0,"127.0.0.1"]']);
});

test('without a network (the default), the guest reaches nothing of the host', async () => {
  const loopback = await server('127.0.0.1', 'host-loopback');
  const all = await server('0.0.0.0', 'host-all');
  try {
    rt = await createRuntime({ images: [await helloImage()] });
    await rt.run('hello', { name: 'probe', cmd: ['/bin/sleep', '1000'] });
    // 127.0.0.1 is the guest's own loopback; there is no other interface, so no route anywhere
    const lan = lanAddress();
    for (const url of [
      `http://127.0.0.1:${loopback.port}/`,
      `http://10.0.2.2:${loopback.port}/`,
      ...(lan ? [`http://${lan}:${loopback.port}/`, `http://${lan}:${all.port}/`] : []),
    ]) {
      expect((await wget(rt, url)).exitCode).not.toBe(0);
    }
    const probe = rt.containers()[0]!;
    expect((await probe.exec('/bin/ls', ['/sys/class/net'])).stdout.trim()).toBe('lo');
    expect(loopback.hits() + all.hits()).toBe(0);
  } finally {
    loopback.close();
    all.close();
  }
});

test('with directBackend(), the guest reaches what the host serves on its addresses, not its loopback', async () => {
  const lan = lanAddress();
  const loopback = await server('127.0.0.1', 'host-loopback');
  const all = await server('0.0.0.0', 'host-all');
  try {
    rt = await createRuntime({ images: [await helloImage()], net: directBackend() });
    await rt.run('hello', { name: 'probe', cmd: ['/bin/sleep', '1000'] });
    // the guest's 127.0.0.1 is its own; the gateway is not the host's loopback (no hostLoopback)
    expect((await wget(rt, `http://127.0.0.1:${loopback.port}/`)).exitCode).not.toBe(0);
    expect((await wget(rt, `http://10.0.2.2:${loopback.port}/`)).exitCode).not.toBe(0);
    expect(loopback.hits()).toBe(0);
    if (lan) {
      // the host process makes the guest's connections: what it can reach, the guest can
      expect((await wget(rt, `http://${lan}:${loopback.port}/`)).exitCode).not.toBe(0);
      expect(await wget(rt, `http://${lan}:${all.port}/`)).toEqual({
        out: 'host-all',
        exitCode: 0,
      });
      expect(all.hits()).toBe(1);
    }
  } finally {
    loopback.close();
    all.close();
  }
});

/**
 * Wait until the guest has its network: a default route, which it gets by DHCP after boot.
 *
 * @param runtime - The runtime.
 * @returns A promise that settles once it has.
 */
async function networkUp(runtime: Runtime): Promise<void> {
  await expect
    .poll(
      async () => (await runtime.vm.exec('/bin/cat', ['/proc/net/route'], { user: 'root' })).stdout,
      { timeout: 20_000, interval: 200 },
    )
    .toMatch(/^\S+\t00000000\t/m);
}

/**
 * directBackend(), counting the connections it makes, with names of our own for the guest's
 * lookups.
 *
 * @param names - What each name resolves to, before the host's resolver.
 * @returns The backend, and the addresses it connected to.
 */
function countingBackend(names: Record<string, string>): {
  backend: NetBackend;
  dialled: string[];
} {
  const inner = unkernelDirect();
  const dialled: string[] = [];
  return {
    dialled,
    backend: {
      ...inner,
      connect: (addr, ev) => {
        dialled.push(`${addr.host}:${addr.port}`);
        return inner.connect(addr, ev);
      },
      lookup: (name) => (names[name] ? Promise.resolve([names[name]]) : inner.lookup(name)),
    },
  };
}

test("with policyBackend(), the guest reaches neither this host's addresses, nor link-local, nor a name that resolves to them", async () => {
  const lan = lanAddress();
  const all = await server('0.0.0.0', 'host-all');
  const blocked: BlockedConnection[] = [];
  const { backend, dialled } = countingBackend({ 'host.test': lan ?? '192.168.1.1' });
  try {
    rt = await createRuntime({
      images: [await helloImage()],
      net: policyBackend(backend, { onBlocked: (b) => blocked.push(b) }),
    });
    // the policy lives on this thread: without `worker`, so does the VM
    expect(rt.worker).toBe(false);
    await rt.run('hello', { name: 'probe', cmd: ['/bin/sleep', '1000'] });
    await networkUp(rt);
    const urls = [
      `http://169.254.169.254:${all.port}/`,
      `http://192.168.0.1:${all.port}/`,
      `http://10.0.2.2:${all.port}/`,
      `http://host.test:${all.port}/`,
      ...(lan ? [`http://${lan}:${all.port}/`] : []),
    ];
    for (const url of urls) {
      const r = await wget(rt, url);
      expect([url, r.exitCode]).not.toEqual([url, 0]);
    }
    // refused before anything was dialled, and reported (10.0.2.2, the gateway, is unkernel's
    // own, and without hostLoopback it answers nothing)
    expect(dialled).toEqual([]);
    expect(all.hits()).toBe(0);
    const reasons = blocked.map((b) => `${b.address} ${b.reason}`);
    expect(reasons).toContain(`169.254.169.254 link-local`);
    expect(reasons).toContain(`192.168.0.1 private`);
    if (lan) expect(reasons).toContain(`${lan} host`);
  } finally {
    all.close();
  }
});

test('with policyBackend(…, { private: false }), the guest reaches what directBackend() reaches', async () => {
  const lan = lanAddress();
  const all = await server('0.0.0.0', 'host-all');
  try {
    rt = await createRuntime({
      images: [await helloImage()],
      net: policyBackend(directBackend(), { private: false }),
    });
    await rt.run('hello', { name: 'probe', cmd: ['/bin/sleep', '1000'] });
    await networkUp(rt);
    if (lan) {
      expect(await wget(rt, `http://${lan}:${all.port}/`)).toEqual({
        out: 'host-all',
        exitCode: 0,
      });
    }
  } finally {
    all.close();
  }
});

test('directBackend() is a spec: it reaches a VM in a worker too', async () => {
  const lan = lanAddress();
  const all = await server('0.0.0.0', 'host-all');
  try {
    rt = await createRuntime({ images: [await helloImage()], worker: true, net: directBackend() });
    await rt.run('hello', { name: 'probe', cmd: ['/bin/sleep', '1000'] });
    await networkUp(rt);
    if (lan) {
      expect(await wget(rt, `http://${lan}:${all.port}/`)).toEqual({
        out: 'host-all',
        exitCode: 0,
      });
    }
  } finally {
    all.close();
  }
});

test('a policy cannot reach a VM in a worker: createRuntime() refuses rather than boots without it', async () => {
  await expect(
    createRuntime({
      images: [await helloImage()],
      worker: true,
      net: policyBackend(directBackend()),
    }),
  ).rejects.toMatchObject({
    code: 'ERR_UNSUPPORTED',
    message: expect.stringContaining('worker: true was asked for'),
  });
});
