/**
 * The guest side of untainer: one POSIX sh script, run with BusyBox from unkernel's base shell.
 * It only does what the host asks; ordering, names, ports and errors are decided on the host.
 * Every command uses absolute paths, because containers start with an empty environment.
 *
 * Layout in the guest:
 *   /run/unc/bin/       this script and unc-helper (an SDK mount, read-only, mode 0644)
 *   /run/unc/img/HEX/   a 9p mount serving one layer file, layer.erofs
 *   /run/unc/layers/HEX the layer, mounted read-only through a direct-I/O loop device
 *   /run/unc/c/ID/      a container: rw (tmpfs with upper and work), root (the overlay), start.sh
 *   /run/unc/hosts      the hosts file every container sees as /etc/hosts
 */
export const UNC_SCRIPT = `#!/bin/sh
set -eu
U=/run/unc
CG=/sys/fs/cgroup/unc
cmd=$1
shift
case $cmd in
init)
  # once per VM
  /bin/mkdir -p $U/layers $U/c
  /bin/install -m 755 $U/bin/unc-helper $U/unc-helper
  : > $U/hosts
  /bin/mkdir -p $CG
  echo +pids > /sys/fs/cgroup/cgroup.subtree_control
  echo +pids > $CG/cgroup.subtree_control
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
  # start ID: join the container's cgroup, then run start.sh (written by the host) in new namespaces
  echo $$ > $CG/$1/cgroup.procs
  exec /bin/unshare -m -p -u -i -f /bin/sh $U/c/$1/start.sh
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
  # pid ID: the global pid of the container's PID 1
  for p in $(/bin/cat $CG/$1/cgroup.procs); do
    /bin/awk -v p=$p '/^NSpid:/ && NF == 3 && $3 == 1 { print p }' /proc/$p/status 2> /dev/null || true
  done
  ;;
cmdpid)
  # cmdpid ID INIT: the global pid of the container's command, once it runs: PID 1 itself, or with
  # init (INIT=1) the child of PID 1. Prints nothing until then.
  p=$(/bin/sh $U/bin/unc pid $1)
  [ -n "$p" ] || exit 0
  if [ "$2" = 1 ]; then
    # PID 1 is the helper once it runs init; before that its children are setup commands
    [ "$(/bin/cat /proc/$p/comm 2> /dev/null)" = .unc-helper ] || exit 0
    for c in $(/bin/cat $CG/$1/cgroup.procs); do
      /bin/awk -v p=$p '/^PPid:/ { exit !($2 == p) }' /proc/$c/status 2> /dev/null && echo $c
    done
  else
    echo $p
  fi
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
