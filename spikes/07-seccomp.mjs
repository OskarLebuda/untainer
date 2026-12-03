// Spike: are seccomp and ptrace available?
import { createKernel, fetchDistro, directBackend } from 'unkernel'
const vm = await createKernel({ distro: await fetchDistro('alpine'), memoryMiB: 1024, net: directBackend(), log: () => {} })
const sh = async (cmd) => { const r = await vm.exec('sh', ['-c', cmd], { user: 'root', timeout: 300000 }); console.log(`$ ${cmd} [exit ${r.exitCode}]\n${(r.stdout + r.stderr).trim().slice(-1500)}`) }
await sh('grep -i seccomp /proc/self/status; ls /proc/sys/kernel/seccomp/ && cat /proc/sys/kernel/seccomp/actions_avail')
await sh('apk add -q strace 2>&1 | tail -1; strace -f -e trace=openat -o /tmp/st cat /etc/alpine-release; head -3 /tmp/st')
await sh('ls /proc/sys/fs/fanotify 2>&1; cat /proc/sys/user/max_user_namespaces 2>&1; ls /proc/sys/net/netfilter 2>&1 | head -2; ip link add br0 type bridge 2>&1; ip link add v0 type veth peer name v1 2>&1 && echo veth-ok')
await vm.stop()
