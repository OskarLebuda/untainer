import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vite-plus/test';
import {
  createRuntime,
  diskVolume,
  hostVolume,
  memoryVolume,
  tmpfsVolume,
  type Runtime,
} from '../src/node.ts';
import { helloImage } from './fixtures.ts';

let rt: Runtime | undefined;

afterEach(async () => {
  await rt?.shutdown({ timeout: 1000 });
  rt = undefined;
});

/**
 * Run a shell script in a new container of the hello image and wait for it to end.
 *
 * @param runtime - The runtime.
 * @param script - The script.
 * @param options - User and volumes.
 * @returns Its output and exit code.
 */
async function sh(
  runtime: Runtime,
  script: string,
  options: Parameters<Runtime['run']>[1] = {},
): Promise<{ out: string; code: number | null }> {
  const c = await runtime.run('hello', { ...options, cmd: ['/bin/sh', '-c', script] });
  const status = await c.wait();
  let out = '';
  for await (const line of c.logs()) out += `${line}\n`;
  return { out: out.trim(), code: status.exitCode };
}

test('a tmpfs volume is the container user own, and empty in each container', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const data = tmpfsVolume({ sizeMiB: 8 });
  const first = await sh(rt, 'echo hi > /data/x && stat -c %u:%g /data && cat /data/x', {
    user: 'app',
    volumes: { '/data': data },
  });
  expect(first).toEqual({ out: '1000:1000\nhi', code: 0 });
  const second = await sh(rt, 'ls -A /data | wc -l', { user: 'app', volumes: { '/data': data } });
  expect(second).toEqual({ out: '0', code: 0 });
});

test('a memory volume is shared by the containers it is given to', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const shared = memoryVolume();
  expect(
    await sh(rt, 'echo kept > /shared/note', { user: 'app', volumes: { '/shared': shared } }),
  ).toEqual({
    out: '',
    code: 0,
  });
  expect(
    await sh(rt, 'cat /shared/note && stat -c %u /shared/note', {
      user: 'app',
      volumes: { '/shared': shared },
    }),
  ).toEqual({ out: 'kept\n1000', code: 0 });
});

test("a host directory volume writes the host's files, owned in the container by its user", async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const dir = mkdtempSync(join(tmpdir(), 'untainer-volume-'));
  writeFileSync(join(dir, 'from-host.txt'), 'host\n');
  // a user the host and unkernel's default (1000) know nothing of
  const r = await sh(
    rt,
    'cat /h/from-host.txt && echo guest > /h/from-guest.txt && mkdir /h/sub && stat -c %u:%g /h /h/sub /h/from-guest.txt',
    { user: '2000:2000', volumes: { '/h': hostVolume(dir) } },
  );
  expect(r).toEqual({ out: 'host\n2000:2000\n2000:2000\n2000:2000', code: 0 });
  expect(readFileSync(join(dir, 'from-guest.txt'), 'utf8')).toBe('guest\n');
});

test('a host directory volume given as a symlink to a directory mounts that directory', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const dir = mkdtempSync(join(tmpdir(), 'untainer-volume-'));
  mkdirSync(join(dir, 'real'));
  writeFileSync(join(dir, 'real', 'file.txt'), 'through the link\n');
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const r = await sh(rt, 'cat /h/file.txt', { volumes: { '/h': hostVolume(join(dir, 'link')) } });
  expect(r).toEqual({ out: 'through the link', code: 0 });
});

test('a read-only volume can be read and not written', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  const dir = mkdtempSync(join(tmpdir(), 'untainer-volume-ro-'));
  writeFileSync(join(dir, 'a'), 'a\n');
  const r = await sh(rt, 'cat /ro/a; echo x > /ro/b; echo $?', {
    volumes: { '/ro': hostVolume(dir, { readOnly: true }) },
  });
  expect(r.out.split('\n')[0]).toBe('a');
  expect(r.out.split('\n').at(-1)).not.toBe('0');
});

test('a volume path must be absolute', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  await expect(
    rt.run('hello', { cmd: ['/bin/true'], volumes: { data: tmpfsVolume() } }),
  ).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED' });
});

test('a disk volume keeps its files and owners for the next runtime with the disk', async () => {
  const name = `test-${process.pid}-${Date.now()}`;
  const file = join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'untainer',
    'disks',
    `${name}.ext4`,
  );
  try {
    rt = await createRuntime({ images: [await helloImage()], disk: { name } });
    // one runtime at a time has the disk
    await expect(
      createRuntime({ images: [await helloImage()], disk: { name } }),
    ).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED', message: expect.stringMatching(/in use/) });
    const data = diskVolume('data');
    expect(
      await sh(rt, 'echo kept > /d/note && mkdir /d/sub && stat -c %u:%g /d /d/note /d/sub', {
        user: '2000:2000',
        volumes: { '/d': data },
      }),
    ).toEqual({ out: '2000:2000\n2000:2000\n2000:2000', code: 0 });
    await rt.shutdown({ timeout: 1000 });
    expect(existsSync(file)).toBe(true);
    // a new VM: what the disk holds is what the last one wrote, owners included
    rt = await createRuntime({ images: [await helloImage()], disk: { name } });
    expect(
      await sh(rt, 'cat /d/note && stat -c %u:%g /d/note /d/sub', {
        volumes: { '/d': diskVolume('data', { readOnly: true }) },
      }),
    ).toEqual({ out: 'kept\n2000:2000\n2000:2000', code: 0 });
    // another volume of the disk is another directory
    expect(await sh(rt, 'ls -A /o | wc -l', { volumes: { '/o': diskVolume('other') } })).toEqual({
      out: '0',
      code: 0,
    });
  } finally {
    await rt?.shutdown({ timeout: 1000 });
    rt = undefined;
    rmSync(file, { force: true });
  }
});

test('a disk whose process was killed opens again: a lock of a dead process does not hold it', async () => {
  const name = `test-${process.pid}-${Date.now()}-killed`;
  const file = join(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'untainer',
    'disks',
    `${name}.ext4`,
  );
  const holder = spawn(
    process.execPath,
    [join(import.meta.dirname, 'support/disk-holder.ts'), name],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  try {
    let out = '';
    for await (const chunk of holder.stdout) {
      out += String(chunk);
      if (out.includes('ready')) break;
    }
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(String(holder.pid));
    holder.kill('SIGKILL');
    await once(holder, 'exit');
    // the lock stays behind, naming a process that is gone
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(String(holder.pid));
    rt = await createRuntime({ images: [await helloImage()], disk: { name } });
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(String(process.pid));
    expect(
      await sh(rt, 'cat /d/note', { volumes: { '/d': diskVolume('data', { readOnly: true }) } }),
    ).toEqual({ out: 'before-the-kill', code: 0 });
  } finally {
    holder.kill('SIGKILL');
    await rt?.shutdown({ timeout: 1000 });
    rt = undefined;
    rmSync(file, { force: true });
    rmSync(`${file}.lock`, { force: true });
  }
});

test('a disk volume needs a runtime with a disk', async () => {
  rt = await createRuntime({ images: [await helloImage()] });
  await expect(
    rt.run('hello', { cmd: ['/bin/true'], volumes: { '/d': diskVolume('data') } }),
  ).rejects.toMatchObject({ code: 'ERR_UNSUPPORTED', message: expect.stringMatching(/disk/) });
  expect(() => diskVolume('../x')).toThrow(expect.objectContaining({ code: 'ERR_UNSUPPORTED' }));
});

test('a host directory volume cannot be left through symlinks or ..', async () => {
  const base = mkdtempSync(join(tmpdir(), 'untainer-escape-'));
  const shared = join(base, 'shared');
  const outside = join(base, 'outside');
  mkdirSync(shared);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'TOKEN-OUTSIDE\n');
  writeFileSync(join(shared, 'inside.txt'), 'inside\n');
  // symlinks the host put in the shared directory, pointing out of it
  symlinkSync(outside, join(shared, 'abs'));
  symlinkSync('../outside', join(shared, 'rel'));
  symlinkSync(join(outside, 'secret.txt'), join(shared, 'file'));
  try {
    rt = await createRuntime({ images: [await helloImage()] });
    const { out } = await sh(
      rt,
      [
        // the shell's own errors (a redirection that fails) would interleave with the output
        'exec 2>/dev/null',
        'cat /h/inside.txt',
        'cat /h/abs/secret.txt /h/rel/secret.txt /h/file /h/../outside/secret.txt',
        'ls /h/.. /h/abs/ /h/rel/',
        // writes through them, and through a symlink the guest makes
        'echo x > /h/rel/new.txt',
        'echo x > /h/abs/new.txt',
        'ln -s ../outside /h/made && echo x > /h/made/new.txt',
        'echo done',
      ].join('; '),
      { volumes: { '/h': hostVolume(shared) } },
    );
    expect(out).toMatch(/^inside\n/);
    expect(out).toMatch(/done$/);
    expect(out).not.toContain('TOKEN-OUTSIDE');
    expect(out).not.toContain('secret.txt');
    // nothing was written next to the secret
    expect(readdirSync(outside)).toEqual(['secret.txt']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
