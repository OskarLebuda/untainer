/**
 * The guest side of untainer: one POSIX sh script, run with BusyBox from unkernel's base shell.
 * It only does what the host asks; ordering, names, ports and errors are decided on the host.
 * Every command uses absolute paths, because containers start with an empty environment.
 *
 * Layout in the guest:
 *   /run/unc/bin/       this script and unc-helper (an SDK mount, read-only, mode 0644)
 *   /run/unc/img/HEX/   a 9p mount serving one layer file, layer.erofs
 *   /run/unc/layers/HEX the layer, mounted read-only through a direct-I/O loop device
 *   /run/unc/c/ID/      a container: rw (tmpfs with upper and work), root (the overlay), start.sh;
 *                       started with startlog also out, err, exit and env.json (its environment)
 *   /run/unc/hosts      the hosts file every container sees as /etc/hosts
 *   /run/unc/beat/beat  a host file: unc-helper guard writes its heartbeat there once a second
 */
export const UNC_SCRIPT = `#!/bin/sh
set -eu
U=/run/unc
CG=/sys/fs/cgroup/unc
INFRA_ADJ=-900
cmd=$1
shift
case $cmd in
init)
  # init MIN_FREE_KBYTES GUARD_BELOW_KB GUARD_FOR_MS: once per VM. The kernel keeps at least
  # MIN_FREE_KBYTES free for itself, unless its own default is higher; the guest's terminal server
  # is never what the kernel kills when memory runs out (without it no command reaches the guest);
  # with GUARD_BELOW_KB other than 0, unc-helper guard watches memory from now on
  # (BusyBox read fails on this file, so cat)
  m=$(/bin/cat /proc/sys/vm/min_free_kbytes)
  [ "$m" -ge "$1" ] || echo "$1" > /proc/sys/vm/min_free_kbytes
  for p in $(/bin/pidof kwtty); do echo -1000 > /proc/$p/oom_score_adj; done
  # the rest of unkernel's guest (kwhotplug, the console's shell, which init starts again when it
  # ends) is what the kernel kills last, as a container's unshare and init are
  for p in $(/bin/pidof kwhotplug sh); do
    [ "$(/bin/cat /proc/$p/comm)" = kwhotplug ] || [ "$(/bin/head -c 1 /proc/$p/cmdline)" = - ] &&
      echo $INFRA_ADJ > /proc/$p/oom_score_adj || true
  done
  /bin/mkdir -p $U/layers $U/c
  /bin/install -m 755 $U/bin/unc-helper $U/unc-helper
  : > $U/hosts
  /bin/mkdir -p $CG
  echo +pids > /sys/fs/cgroup/cgroup.subtree_control
  echo +pids > $CG/cgroup.subtree_control
  if [ "$2" != 0 ]; then
    /bin/setsid $U/unc-helper guard --below "$2" --for "$3" --beat $U/beat/beat \
      < /dev/null > /dev/null 2>&1 &
  fi
  ;;
layer)
  # layer HEX: mount the layer file served at $U/img/HEX
  /bin/mkdir -p $U/layers/$1
  $U/unc-helper loop $U/img/$1/layer.erofs $U/layers/$1 > /dev/null
  ;;
unlayer)
  # unlayer HEX: the loop device detaches by itself (autoclear)
  /bin/umount $U/layers/$1
  /bin/rmdir $U/layers/$1
  ;;
create)
  # create ID LOWER: LOWER is a colon-separated list of layer hashes, top first
  d=$U/c/$1
  lower=$(echo "$2" | /bin/sed "s#[^:][^:]*#$U/layers/&#g")
  /bin/mkdir -p $d/rw $d/root /sys/fs/cgroup/unc/$1
  /bin/mount -t tmpfs -o mode=755 tmpfs $d/rw
  /bin/mkdir -p $d/rw/upper $d/rw/work
  /bin/mount -t overlay overlay -o lowerdir=$lower,upperdir=$d/rw/upper,workdir=$d/rw/work $d/root
  for p in proc sys dev etc; do /bin/mkdir -p $d/root/$p; done
  for f in hosts resolv.conf; do [ -e $d/root/etc/$f ] || : > $d/root/etc/$f; done
  ;;
start)
  # start ID: join the container's cgroup, then run start.sh (written by the host) in new
  # namespaces. What holds the container together (unshare, the container's init) runs at
  # oom_score_adj $INFRA_ADJ: the kernel kills it only when no other process is left to kill (not
  # -1000, which would leave it nothing and end in a panic). The command gets the container's tag
  # from unc-helper run (--oom-score-adj in start.sh)
  echo $$ > $CG/$1/cgroup.procs
  echo $INFRA_ADJ > /proc/self/oom_score_adj
  exec /bin/unshare -m -p -u -i -f /bin/sh $U/c/$1/start.sh
  ;;
startlog)
  # startlog ID: as start, but in a session of its own, not the host's: its output goes to
  # out and err, its exit status to exit (all in the container's directory), so that it lives on
  # a VM snapshot and a restore, which reset the host's sessions; follow and waitexit read them.
  # The shell that writes the exit status is infrastructure too
  d=$U/c/$1
  : > $d/out
  : > $d/err
  echo $INFRA_ADJ > /proc/self/oom_score_adj
  /bin/setsid /bin/sh -c "/bin/sh $U/bin/unc start $1 > $d/out 2> $d/err < /dev/null; echo \\$? > $d/exit.tmp; /bin/mv $d/exit.tmp $d/exit" < /dev/null > /dev/null 2>&1 &
  ;;
follow)
  # follow ID out|err: a container started with startlog: its output from the start, as it comes
  exec /bin/tail -c +1 -f $U/c/$1/$2
  ;;
waitexit)
  # waitexit ID: a container started with startlog: wait until it ended, then print its exit status
  while [ ! -e $U/c/$1/exit ]; do /bin/sleep 0.2; done
  /bin/cat $U/c/$1/exit
  ;;
enter)
  # enter ID HOSTNAME WORKDIR -- RUN-ARGS...: runs as PID 1 of the container, environment already set.
  # RUN-ARGS go to unc-helper run (user, init, -- command), which ends up as PID 1 or the command itself.
  R=$U/c/$1/root
  h=$2
  w=$3
  shift 4
  /bin/mount --make-rprivate /
  /bin/mount -t proc -o nosuid,nodev,noexec proc $R/proc
  /bin/mount -t sysfs -o ro,nosuid,nodev,noexec sysfs $R/sys
  /bin/mount -t tmpfs -o mode=755,nosuid tmpfs $R/dev
  # the helper lives on the container's /dev tmpfs, so the image stays untouched
  /bin/cp $U/unc-helper $R/dev/.unc-helper
  for n in null zero full random urandom tty; do
    : > $R/dev/$n
    /bin/mount --bind /dev/$n $R/dev/$n
  done
  /bin/mkdir -p $R/dev/pts $R/dev/shm
  /bin/mount -t devpts -o newinstance,ptmxmode=0666,mode=0620 devpts $R/dev/pts
  /bin/ln -s pts/ptmx $R/dev/ptmx
  /bin/mount -t tmpfs -o nosuid,nodev tmpfs $R/dev/shm
  /bin/ln -s /proc/self/fd $R/dev/fd
  /bin/ln -s /proc/self/fd/0 $R/dev/stdin
  /bin/ln -s /proc/self/fd/1 $R/dev/stdout
  /bin/ln -s /proc/self/fd/2 $R/dev/stderr
  /bin/mount --bind $U/hosts $R/etc/hosts
  if [ -s /etc/resolv.conf ]; then /bin/mount --bind /etc/resolv.conf $R/etc/resolv.conf; fi
  /bin/hostname "$h"
  # volumes (written by the host): KIND SOURCE PATH per line, bound into the root; the writable
  # ones are given to the container's user
  v=\${R%/root}/volumes
  if [ -s "$v" ]; then
    while read -r kind src target; do
      /bin/mkdir -p "$R$target"
      case $kind in
        tmpfs) /bin/mount -t tmpfs -o "nosuid,nodev,$src" tmpfs "$R$target" ;;
        bind) /bin/mount --bind "$src" "$R$target" ;;
        robind) /bin/mount --bind "$src" "$R$target" && /bin/mount -o remount,bind,ro "$R$target" ;;
      esac
      [ "$kind" = robind ] || set -- --chown "$target" "$@"
    done < "$v"
  fi
  # a working directory the image does not have is created here and given to the container's user
  if [ ! -d "$R$w" ]; then
    /bin/mkdir -p "$R$w"
    set -- --chown "$w" "$@"
  fi
  # the helper pivots into the container's root and changes to its working directory itself, so
  # nothing after this line needs a binary from the image
  cd $R
  exec $R/dev/.unc-helper run --pivot --workdir "$w" "$@"
  ;;
pid)
  # pid ID: the global pid of the container's PID 1, once it runs in the container's root (the
  # helper is in the container's /dev, not in the VM's): before its pivot, nothing
  for p in $(/bin/cat $CG/$1/cgroup.procs); do
    [ -e /proc/$p/root/dev/.unc-helper ] || continue
    /bin/awk -v p=$p '/^NSpid:/ && NF == 3 && $3 == 1 { print p }' /proc/$p/status 2> /dev/null || true
  done
  ;;
waitpid)
  # waitpid ID: as pid, waiting up to 10 s for the container's PID 1 to get there
  i=0
  while [ $i -lt 100 ]; do
    p=$(/bin/sh $U/bin/unc pid $1)
    [ -z "$p" ] || { echo $p; exit 0; }
    /bin/sleep 0.1
    i=$((i + 1))
  done
  ;;
kill)
  # kill ID SIGNAL
  p=$(/bin/sh $U/bin/unc pid $1)
  [ -z "$p" ] || /bin/kill -$2 $p
  ;;
killall)
  [ ! -e $CG/$1/cgroup.kill ] || echo 1 > $CG/$1/cgroup.kill
  ;;
rm)
  # rm ID: after the container exited
  d=$U/c/$1
  /bin/umount -l $d/root 2> /dev/null || true
  /bin/umount -l $d/rw 2> /dev/null || true
  /bin/rmdir $CG/$1 2> /dev/null || true
  /bin/rm -rf $d
  ;;
hosts)
  # hosts: replace the hosts file in place (bind mounts keep seeing it) with stdin
  /bin/cat > $U/hosts
  ;;
*)
  echo "unc: unknown command $cmd" >&2
  exit 2
  ;;
esac
`;
