// SPDX-License-Identifier: MIT
// unc-helper: the one binary untainer puts in the guest, for what a shell script cannot do.
//
//   unc-helper loop FILE MOUNTPOINT
//     Mount an erofs image file read-only through a loop device with direct I/O (no second page
//     cache for the backing file). The device has LO_FLAGS_AUTOCLEAR and is mounted while this
//     process still holds it open, so it detaches by itself at umount, and right away if the mount
//     fails.
//
//   unc-helper run [--pivot] [--workdir DIR] [--init] [--user SPEC] [--chown PATH]... -- COMMAND [ARG]...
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
//
// Exit codes of `run`: 125 the helper failed, 126 the command cannot be executed, 127 not found.
//
// Rebuild: zig cc -target aarch64-linux-musl -Os -s -static -o unc-helper.aarch64 unc-helper.c
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/loop.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/syscall.h>
#include <sys/wait.h>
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
    if (spec && !become(&u)) _exit(die("cannot switch user"));
    exec_command(command);
  }
  return init_loop(child, &all);
}

int main(int argc, char **argv) {
  if (argc >= 4 && strcmp(argv[1], "loop") == 0 && argc == 4) return loop_mount(argv[2], argv[3]);
  if (argc >= 2 && strcmp(argv[1], "run") == 0) return run(argc - 2, argv + 2);
  fprintf(stderr, "usage: unc-helper loop FILE MOUNTPOINT\n"
                  "       unc-helper run [--init] [--user SPEC] [--chown PATH]... -- COMMAND [ARG]...\n");
  return 2;
}
