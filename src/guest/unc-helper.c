// SPDX-License-Identifier: MIT
// unc-helper: the one binary untainer puts in the guest, for what a shell script cannot do.
//
//   unc-helper loop FILE MOUNTPOINT
//     Mount an erofs image file read-only through a loop device with direct I/O (no second page
//     cache for the backing file). The device has LO_FLAGS_AUTOCLEAR and is mounted while this
//     process still holds it open, so it detaches by itself at umount, and right away if the mount
//     fails.
//
//   unc-helper run [--pivot] [--workdir DIR] [--init] [--oom-score-adj N] [--user SPEC] [--chown PATH]...
//                  -- COMMAND [ARG]...
//     Start a container's command.
//     --pivot      make the current directory the root: pivot_root(".", ".") and detach the old
//                  root, with system calls only, so no binary of the image is needed for it.
//     --workdir    change to DIR inside the new root.
//     --user SPEC  user, uid, user:group or uid:gid, names looked up in the container's
//                  /etc/passwd and /etc/group. Supplementary groups, then the gid, then the uid are
//                  set, and the result is checked. Any failure ends with exit code 125; the command
//                  never runs as root by mistake. HOME is set from passwd ("/" for an unknown uid)
//                  unless the environment already has it.
//     --chown PATH chown PATH to the user before privileges are dropped (repeatable).
//     --init       stay as PID 1: run the command as a child, forward signals to it, reap
//                  orphans, and exit with its exit code (128 + signal number if a signal killed it).
//     --oom-score-adj N
//                  the command's oom_score_adj, set before privileges are dropped; with --init the
//                  helper keeps its own.
//
// Exit codes of `run`: 125 the helper failed, 126 the command cannot be executed, 127 not found.
//
//   unc-helper guard --below KB --for MS [--interval MS] [--beat FILE]
//     Watch the guest's memory, from boot on, as earlyoom does on a Linux host: when MemAvailable
//     stays under KB for MS (and, where the kernel has /proc/pressure/memory, tasks stalled on
//     memory meanwhile), have the kernel kill the largest process now (sysrq "f"), rather than
//     wait for it to give up reclaiming, which it may not do for minutes. It holds back when the
//     kernel killed a process itself while it waited (oom_kill in /proc/vmstat, read when
//     MemAvailable goes under KB and at the decision, not in every round), and waits again from
//     then; right before the kill it reads MemAvailable once more and holds back when it is no
//     longer under KB. A kill then would take the next largest process, which nobody needed.
//     Everything it needs is opened, and its memory locked, before the loop: in the loop it
//     allocates nothing and starts no process, and it has oom_score_adj -1000, so the kernel never
//     picks it. Each kill it asks for, and each it holds back, is announced on the kernel log
//     ("unc-guard: ..."). A second thread writes a counter to
//     FILE once a second, so the host can tell the guest still runs; a write that waits on memory
//     holds up that thread only.
//
//   unc-helper reseed
//     Mix the bytes on stdin (at most 512, at least 32) into the kernel's entropy pool, credited
//     as entropy (RNDADDENTROPY), then have the kernel rekey its random number generator from the
//     pool right now (RNDRESEEDCRNG), not at its next timed reseed. For a VM resumed from a
//     snapshot: every resume starts with the generator's saved state, and the host's fresh bytes
//     make what it hands out from then on differ between resumes.
//
// Rebuild: zig cc -target aarch64-linux-musl -Os -s -static -o unc-helper.aarch64 unc-helper.c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <pthread.h>
#include <linux/loop.h>
#include <linux/random.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define FAIL 125
#define MAX_GROUPS 256
#define MAX_CHOWN 16

static int die(const char *what) {
  fprintf(stderr, "unc-helper: %s: %s\n", what, strerror(errno));
  return FAIL;
}

static int loop_mount(const char *file_path, const char *target) {
  int file = open(file_path, O_RDONLY | O_CLOEXEC);
  if (file < 0) return die(file_path);
  int ctl = open("/dev/loop-control", O_RDWR | O_CLOEXEC);
  if (ctl < 0) return die("/dev/loop-control");
  for (int attempt = 0; attempt < 8; attempt++) {
    int n = ioctl(ctl, LOOP_CTL_GET_FREE);
    if (n < 0) return die("LOOP_CTL_GET_FREE");
    char dev[32];
    snprintf(dev, sizeof dev, "/dev/loop%d", n);
    int loop = open(dev, O_RDONLY | O_CLOEXEC);
    if (loop < 0) return die(dev);
    struct loop_config cfg;
    memset(&cfg, 0, sizeof cfg);
    cfg.fd = file;
    cfg.block_size = 4096;
    cfg.info.lo_flags = LO_FLAGS_READ_ONLY | LO_FLAGS_DIRECT_IO | LO_FLAGS_AUTOCLEAR;
    strncpy((char *)cfg.info.lo_file_name, file_path, LO_NAME_SIZE - 1);
    if (ioctl(loop, LOOP_CONFIGURE, &cfg) != 0) {
      close(loop); // EBUSY: another process took this device first, try the next free one
      continue;
    }
    if (mount(dev, target, "erofs", MS_RDONLY, NULL) != 0) return die("mount"); // exit clears the device
    puts(dev);
    return 0;
  }
  fprintf(stderr, "unc-helper: no free loop device\n");
  return FAIL;
}

// --- users ---------------------------------------------------------------------------------

struct user {
  uid_t uid;
  gid_t gid;
  char name[256]; // empty when the uid has no passwd entry
  char home[1024];
  gid_t groups[MAX_GROUPS];
  int ngroups;
};

static int numeric(const char *s, unsigned long *out) {
  if (!*s) return 0;
  char *end;
  errno = 0;
  unsigned long v = strtoul(s, &end, 10);
  if (errno || *end || v > 0x7fffffffUL) return 0;
  *out = v;
  return 1;
}

// Split a colon-separated line in place: fields[i] points into line.
static int split(char *line, char **fields, int max) {
  int n = 0;
  line[strcspn(line, "\n")] = 0;
  for (char *p = line; n < max; n++) {
    fields[n] = p;
    char *colon = strchr(p, ':');
    if (!colon) return n + 1;
    *colon = 0;
    p = colon + 1;
  }
  return n;
}

// Find a passwd entry by name (byname) or by uid. Returns 1 if found.
static int find_passwd(const char *name, unsigned long uid, int byname, struct user *u) {
  FILE *f = fopen("/etc/passwd", "re");
  if (!f) return 0;
  char line[4096];
  char *fld[7];
  int found = 0;
  while (fgets(line, sizeof line, f)) {
    if (split(line, fld, 7) < 7) continue;
    unsigned long id, gid;
    if (!numeric(fld[2], &id) || !numeric(fld[3], &gid)) continue;
    if (byname ? strcmp(fld[0], name) != 0 : id != uid) continue;
    u->uid = (uid_t)id;
    u->gid = (gid_t)gid;
    snprintf(u->name, sizeof u->name, "%s", fld[0]);
    snprintf(u->home, sizeof u->home, "%s", *fld[5] ? fld[5] : "/");
    found = 1;
    break;
  }
  fclose(f);
  return found;
}

// Look a group up by name. Returns 1 and sets *gid if found.
static int find_group(const char *name, gid_t *gid) {
  FILE *f = fopen("/etc/group", "re");
  if (!f) return 0;
  char line[16384];
  char *fld[4];
  int found = 0;
  while (fgets(line, sizeof line, f)) {
    if (split(line, fld, 4) < 3 || strcmp(fld[0], name) != 0) continue;
    unsigned long id;
    if (!numeric(fld[2], &id)) continue;
    *gid = (gid_t)id;
    found = 1;
    break;
  }
  fclose(f);
  return found;
}

// Supplementary groups: every group that lists the user's name as a member, plus the primary gid.
static int add_member_groups(struct user *u) {
  u->groups[u->ngroups++] = u->gid;
  if (!u->name[0]) return 1;
  FILE *f = fopen("/etc/group", "re");
  if (!f) return 1; // no group file: only the primary group
  char line[16384];
  char *fld[4];
  while (fgets(line, sizeof line, f)) {
    if (split(line, fld, 4) < 4) continue;
    unsigned long id;
    if (!numeric(fld[2], &id)) continue;
    for (char *m = strtok(fld[3], ","); m; m = strtok(NULL, ",")) {
      if (strcmp(m, u->name) != 0) continue;
      int seen = 0;
      for (int i = 0; i < u->ngroups; i++) seen |= u->groups[i] == (gid_t)id;
      if (!seen) {
        if (u->ngroups == MAX_GROUPS) {
          fclose(f);
          fprintf(stderr, "unc-helper: user %s is in more than %d groups\n", u->name, MAX_GROUPS);
          return 0;
        }
        u->groups[u->ngroups++] = (gid_t)id;
      }
    }
  }
  fclose(f);
  return 1;
}

// Resolve SPEC (user, uid, user:group, uid:gid) against the container's files.
static int resolve_user(const char *spec, struct user *u) {
  memset(u, 0, sizeof *u);
  char buf[512];
  if (snprintf(buf, sizeof buf, "%s", spec) >= (int)sizeof buf || !*buf) {
    fprintf(stderr, "unc-helper: invalid user %s\n", spec);
    return 0;
  }
  char *group = strchr(buf, ':');
  if (group) *group++ = 0;
  unsigned long id;
  if (numeric(buf, &id)) {
    if (!find_passwd(NULL, id, 0, u)) {
      u->uid = (uid_t)id;
      u->gid = 0;
      snprintf(u->home, sizeof u->home, "/");
    }
  } else if (!find_passwd(buf, 0, 1, u)) {
    fprintf(stderr, "unc-helper: user %s not found in /etc/passwd\n", buf);
    return 0;
  }
  if (group) {
    gid_t gid;
    if (numeric(group, &id)) {
      u->gid = (gid_t)id;
    } else if (find_group(group, &gid)) {
      u->gid = gid;
    } else {
      fprintf(stderr, "unc-helper: group %s not found in /etc/group\n", group);
      return 0;
    }
  }
  return add_member_groups(u);
}

// Drop to the user: groups, then gid, then uid; then make sure there is no way back.
static int become(const struct user *u) {
  if (setgroups((size_t)u->ngroups, u->groups) != 0) return 0;
  if (setgid(u->gid) != 0 || setuid(u->uid) != 0) return 0;
  if (getuid() != u->uid || geteuid() != u->uid || getgid() != u->gid || getegid() != u->gid) {
    errno = EPERM;
    return 0;
  }
  if (u->uid != 0 && (setuid(0) == 0 || seteuid(0) == 0)) {
    errno = EPERM;
    return 0;
  }
  return 1;
}

// Set this process's oom_score_adj (it goes to the processes it starts). Returns 1 on success.
static int set_oom_score_adj(const char *value) {
  int fd = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  size_t n = strlen(value);
  int ok = write(fd, value, n) == (ssize_t)n;
  close(fd);
  return ok;
}

static void exec_command(char **argv) {
  execvp(argv[0], argv);
  int code = errno == ENOENT ? 127 : 126;
  fprintf(stderr, "unc-helper: %s: %s\n", argv[0], strerror(errno));
  _exit(code);
}

// --- init ----------------------------------------------------------------------------------

static int init_loop(pid_t child, const sigset_t *all) {
  for (;;) {
    siginfo_t info;
    int sig = sigwaitinfo(all, &info);
    if (sig < 0) {
      if (errno == EINTR) continue;
      return die("sigwaitinfo");
    }
    if (sig != SIGCHLD) {
      kill(child, sig);
      continue;
    }
    int status;
    pid_t pid;
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
      if (pid != child) continue; // an orphan: reaped, nothing else to do
      return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
  }
}

static int run(int argc, char **argv) {
  int init = 0;
  int pivot = 0;
  const char *workdir = NULL;
  const char *spec = NULL;
  const char *adj = NULL;
  const char *chowns[MAX_CHOWN];
  int nchown = 0;
  int i = 0;
  for (; i < argc && strcmp(argv[i], "--") != 0; i++) {
    if (strcmp(argv[i], "--init") == 0) {
      init = 1;
    } else if (strcmp(argv[i], "--pivot") == 0) {
      pivot = 1;
    } else if (strcmp(argv[i], "--workdir") == 0 && i + 1 < argc) {
      workdir = argv[++i];
    } else if (strcmp(argv[i], "--user") == 0 && i + 1 < argc) {
      spec = argv[++i];
    } else if (strcmp(argv[i], "--oom-score-adj") == 0 && i + 1 < argc) {
      adj = argv[++i];
    } else if (strcmp(argv[i], "--chown") == 0 && i + 1 < argc && nchown < MAX_CHOWN) {
      chowns[nchown++] = argv[++i];
    } else {
      fprintf(stderr, "unc-helper: unknown option %s\n", argv[i]);
      return FAIL;
    }
  }
  if (i + 1 >= argc) {
    fprintf(stderr, "unc-helper: run needs -- COMMAND\n");
    return FAIL;
  }
  char **command = argv + i + 1;

  // pivot_root with the new and the old root in one place: the old root ends up on top, and
  // detaching it leaves the new root alone, with no directory to clean up
  if (pivot) {
    if (syscall(SYS_pivot_root, ".", ".") != 0) return die("pivot_root");
    if (umount2(".", MNT_DETACH) != 0) return die("umount old root");
    if (chdir("/") != 0) return die("chdir /");
  }
  if (workdir && chdir(workdir) != 0) return die(workdir);

  struct user u;
  if (spec) {
    if (!resolve_user(spec, &u)) return FAIL;
    for (int c = 0; c < nchown; c++)
      if (chown(chowns[c], u.uid, u.gid) != 0) return die(chowns[c]);
    if (!getenv("HOME") && setenv("HOME", u.home, 1) != 0) return die("setenv HOME");
  }

  if (!init) {
    if (adj && !set_oom_score_adj(adj)) return die("oom_score_adj");
    if (spec && !become(&u)) return die("cannot switch user");
    exec_command(command);
  }

  sigset_t all, old;
  sigfillset(&all);
  sigprocmask(SIG_BLOCK, &all, &old);
  pid_t child = fork();
  if (child < 0) return die("fork");
  if (child == 0) {
    sigprocmask(SIG_SETMASK, &old, NULL);
    if (adj && !set_oom_score_adj(adj)) _exit(die("oom_score_adj"));
    if (spec && !become(&u)) _exit(die("cannot switch user"));
    exec_command(command);
  }
  return init_loop(child, &all);
}

// --- guard ---------------------------------------------------------------------------------

// Read a small /proc file from its start into buf, NUL-terminated. Returns the length, or -1.
static ssize_t read_start(int fd, char *buf, size_t size) {
  ssize_t n = pread(fd, buf, size - 1, 0);
  if (n < 0) return -1;
  buf[n] = 0;
  return n;
}

// MemAvailable from /proc/meminfo (kept open), in kB, or -1.
static long mem_available(int meminfo, char *text, size_t size) {
  if (read_start(meminfo, text, size) <= 0) return -1;
  const char *p = strstr(text, "MemAvailable:");
  return p ? strtol(p + 13, NULL, 10) : -1;
}

// The kernel's count of processes it killed for memory (oom_kill in /proc/vmstat, kept open), or
// -1.
static long long oom_kills(int vmstat, char *text, size_t size) {
  if (vmstat < 0 || read_start(vmstat, text, size) <= 0) return -1;
  const char *p = strstr(text, "\noom_kill ");
  return p ? strtoll(p + 10, NULL, 10) : -1;
}

static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int beat_fd = -1;

// The heartbeat: a counter written to the beat file once a second, on its own thread.
static void *beat_loop(void *unused) {
  (void)unused;
  char line[32];
  struct timespec second = {1, 0};
  for (unsigned long long beats = 1;; beats++) {
    int n = snprintf(line, sizeof line, "%llu\n", beats);
    if (n > 0) (void)!pwrite(beat_fd, line, (size_t)n, 0);
    nanosleep(&second, NULL);
  }
  return NULL;
}

static int guard(int argc, char **argv) {
  unsigned long below = 0, for_ms = 0, interval = 100;
  const char *beat_path = NULL;
  for (int i = 0; i < argc; i++) {
    const char *value = i + 1 < argc ? argv[i + 1] : "";
    if (strcmp(argv[i], "--below") == 0 && numeric(value, &below)) i++;
    else if (strcmp(argv[i], "--for") == 0 && numeric(value, &for_ms)) i++;
    else if (strcmp(argv[i], "--interval") == 0 && numeric(value, &interval) && interval > 0) i++;
    else if (strcmp(argv[i], "--beat") == 0 && *value) beat_path = argv[++i];
    else {
      fprintf(stderr, "unc-helper: guard: bad argument %s\n", argv[i]);
      return FAIL;
    }
  }
  if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) return die("mlockall");
  int adj = open("/proc/self/oom_score_adj", O_WRONLY | O_CLOEXEC);
  if (adj < 0 || write(adj, "-1000", 5) != 5) return die("oom_score_adj");
  close(adj);
  int meminfo = open("/proc/meminfo", O_RDONLY | O_CLOEXEC);
  if (meminfo < 0) return die("/proc/meminfo");
  int sysrq = open("/proc/sysrq-trigger", O_WRONLY | O_CLOEXEC);
  if (sysrq < 0) return die("/proc/sysrq-trigger");
  int psi = open("/proc/pressure/memory", O_RDONLY | O_CLOEXEC); // -1: a kernel without PSI
  int vmstat = open("/proc/vmstat", O_RDONLY | O_CLOEXEC);        // -1: no count of kills
  int kmsg = open("/dev/kmsg", O_WRONLY | O_CLOEXEC);
  signal(SIGHUP, SIG_IGN);
  signal(SIGPIPE, SIG_IGN);
  if (beat_path) {
    beat_fd = open(beat_path, O_WRONLY | O_CLOEXEC);
    if (beat_fd < 0) return die(beat_path);
    // a small stack: with mlockall, the default (8 MiB here) would all be locked in memory
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 64 * 1024);
    pthread_t thread;
    if (pthread_create(&thread, &attr, beat_loop, NULL) != 0) return die("pthread_create");
  }
  static char text[4096];
  char line[192];
  struct timespec pause = {(time_t)(interval / 1000), (long)(interval % 1000) * 1000000L};
  long long low_since = -1, kills_then = -1;
  unsigned long long stall_then = 0;
  for (;;) {
    long avail = mem_available(meminfo, text, sizeof text);
    unsigned long long stall = 0; // microseconds some task stalled on memory, since boot
    if (psi >= 0 && read_start(psi, text, sizeof text) > 0) {
      const char *p = strstr(text, "total=");
      if (p) stall = strtoull(p + 6, NULL, 10);
    }
    long long now = now_ms();
    if (avail >= 0 && (unsigned long)avail < below) {
      if (low_since < 0) {
        low_since = now;
        stall_then = stall;
        kills_then = oom_kills(vmstat, text, sizeof text);
      } else if (now - low_since >= (long long)for_ms && (psi < 0 || stall > stall_then)) {
        // the kernel may have killed a process itself while the guard waited: that ended this
        // shortage, and a kill now would take the next largest process. Then wait from now.
        long long kills = oom_kills(vmstat, text, sizeof text);
        if (kills_then >= 0 && kills > kills_then) {
          int n = snprintf(line, sizeof line,
                           "unc-guard: the kernel killed %lld meanwhile: no kill, waiting again\n",
                           kills - kills_then);
          if (kmsg >= 0 && n > 0) (void)!write(kmsg, line, (size_t)n);
          low_since = now;
          stall_then = stall;
          kills_then = kills;
          nanosleep(&pause, NULL);
          continue;
        }
        // read once more right before the kill: the kernel may have killed a process itself since
        // the read above, and a kill asked for after that would take the next largest process
        long again = mem_available(meminfo, text, sizeof text);
        int n;
        if (again >= 0 && (unsigned long)again >= below) {
          n = snprintf(line, sizeof line,
                       "unc-guard: MemAvailable back to %ld kB, over %lu kB: no kill\n", again,
                       below);
        } else {
          n = snprintf(line, sizeof line,
                       "unc-guard: MemAvailable %ld kB under %lu kB for %lld ms, asking the "
                       "kernel to kill\n",
                       again >= 0 ? again : avail, below, now - low_since);
        }
        if (kmsg >= 0 && n > 0) (void)!write(kmsg, line, (size_t)n);
        if (again < 0 || (unsigned long)again < below) (void)!write(sysrq, "f", 1);
        low_since = -1;
      }
    } else {
      low_since = -1;
    }
    nanosleep(&pause, NULL);
  }
}

static int reseed(void) {
  static union {
    struct rand_pool_info info;
    unsigned char raw[sizeof(struct rand_pool_info) + 512];
  } pool;
  unsigned char *bytes = (unsigned char *)pool.info.buf;
  size_t room = sizeof pool.raw - sizeof pool.info, got = 0;
  while (got < room) {
    ssize_t n = read(0, bytes + got, room - got);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) return die("stdin");
    if (n == 0) break;
    got += (size_t)n;
  }
  if (got < 32) {
    fprintf(stderr, "unc-helper: reseed: %zu bytes on stdin, at least 32 needed\n", got);
    return FAIL;
  }
  pool.info.entropy_count = (int)(got * 8);
  pool.info.buf_size = (int)got;
  int fd = open("/dev/urandom", O_WRONLY | O_CLOEXEC);
  if (fd < 0) return die("/dev/urandom");
  if (ioctl(fd, RNDADDENTROPY, &pool.info) != 0) return die("RNDADDENTROPY");
  if (ioctl(fd, RNDRESEEDCRNG) != 0) return die("RNDRESEEDCRNG");
  close(fd);
  return 0;
}

int main(int argc, char **argv) {
  if (argc >= 4 && strcmp(argv[1], "loop") == 0 && argc == 4) return loop_mount(argv[2], argv[3]);
  if (argc >= 2 && strcmp(argv[1], "run") == 0) return run(argc - 2, argv + 2);
  if (argc >= 2 && strcmp(argv[1], "guard") == 0) return guard(argc - 2, argv + 2);
  if (argc == 2 && strcmp(argv[1], "reseed") == 0) return reseed();
  fprintf(stderr, "usage: unc-helper loop FILE MOUNTPOINT\n"
                  "       unc-helper run [--init] [--oom-score-adj N] [--user SPEC] [--chown PATH]... -- "
                  "COMMAND [ARG]...\n"
                  "       unc-helper guard --below KB --for MS [--interval MS] [--beat FILE]\n"
                  "       unc-helper reseed < BYTES\n");
  return 2;
}
