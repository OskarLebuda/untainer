// Spike: can fanotify trace file opens on a whole mount (for --slim)?
import { createKernel, fetchDistro, directBackend, openDisk } from 'unkernel'
const out = (f) => new URL(`./out/${f}`, import.meta.url).pathname
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, net: directBackend(), disks: [await openDisk(out('rootfs-none.erofs'), { readOnly: true })], log: () => {} })
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 300000 }); console.log(`$ ${cmd.slice(0, 160)} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-2500)}`); return r }
await sh('sed -n "s/main$/community/p" /etc/apk/repositories | head -1 >> /etc/apk/repositories; apk update -q; apk add -q python3; apk add -q fatrace 2>&1 | tail -2; which fatrace python3')
await sh('mkdir -p /mnt/b && mount -t erofs -o ro /dev/wdb /mnt/b')
// 1) fatrace (fanotify FAN_MARK_FILESYSTEM / mount marks) while something reads files from the erofs mount
await sh('(fatrace -c -t -o /tmp/fa.log &) ; sleep 1; cd /mnt/b && ./bin/busybox ls /mnt/b/etc >/dev/null; cat /mnt/b/etc/untainer-test >/dev/null; sleep 1; pkill fatrace; sleep 0.3; grep -c . /tmp/fa.log; head -8 /tmp/fa.log')
// 2) raw fanotify via python ctypes with FAN_MARK_FILESYSTEM on the erofs mount and on an overlay
await sh(`cat > /tmp/fan.py <<'PY'
import ctypes, os, struct, sys, subprocess, select
libc = ctypes.CDLL(None, use_errno=True)
FAN_CLASS_NOTIF=0; FAN_REPORT_FID=0x200; FAN_REPORT_DIR_FID=0x400; FAN_REPORT_NAME=0x800
FAN_MARK_ADD=1; FAN_MARK_MOUNT=0x10; FAN_MARK_FILESYSTEM=0x100; FAN_OPEN=0x20; FAN_OPEN_EXEC=0x1000; FAN_ACCESS=0x1
path = sys.argv[1]; kind = sys.argv[2]
fd = libc.fanotify_init(FAN_CLASS_NOTIF, os.O_RDONLY)
if fd < 0: print('init errno', ctypes.get_errno()); sys.exit(1)
flag = FAN_MARK_FILESYSTEM if kind=='fs' else FAN_MARK_MOUNT
r = libc.fanotify_mark(fd, FAN_MARK_ADD|flag, ctypes.c_uint64(FAN_OPEN|FAN_OPEN_EXEC), -100, path.encode())
if r < 0: print('mark errno', ctypes.get_errno(), os.strerror(ctypes.get_errno())); sys.exit(1)
subprocess.run(['sh','-c', sys.argv[3]])
seen=set()
while select.select([fd],[],[],0.5)[0]:
    buf = os.read(fd, 65536); off=0
    while off < len(buf):
        ln, ver, _, mlen, mask, efd, pid = struct.unpack_from('IBBHQii', buf, off)
        if efd >= 0:
            seen.add(os.readlink('/proc/self/fd/%d' % efd)); os.close(efd)
        off += ln
print(kind, len(seen), sorted(seen)[:12])
PY
python3 /tmp/fan.py /mnt/b fs 'cat /mnt/b/etc/untainer-test /mnt/b/etc/os-release >/dev/null; /mnt/b/bin/busybox true'
python3 /tmp/fan.py /mnt/b mount 'cat /mnt/b/etc/untainer-test >/dev/null'`)
// overlay: does a FILESYSTEM mark on the lower erofs see opens made through an overlay above it?
await sh(`mkdir -p /tmp/o/u /tmp/o/w /tmp/o/m && mount -t overlay overlay -o lowerdir=/mnt/b,upperdir=/tmp/o/u,workdir=/tmp/o/w /tmp/o/m && python3 /tmp/fan.py /mnt/b fs 'cat /tmp/o/m/etc/untainer-test /tmp/o/m/etc/passwd >/dev/null; /tmp/o/m/bin/busybox true'; python3 /tmp/fan.py /tmp/o/m fs 'cat /tmp/o/m/etc/untainer-test >/dev/null'`)
await vm.stop()
