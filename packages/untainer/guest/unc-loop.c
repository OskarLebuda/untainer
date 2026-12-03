// SPDX-License-Identifier: MIT
// unc-loop FILE MOUNTPOINT: mount an erofs image file read-only through a loop device with
// direct I/O (no second page cache for the backing file). The device is configured with
// LO_FLAGS_AUTOCLEAR and mounted while this process still holds it open, so it detaches by
// itself when the file system is unmounted, and right away if the mount fails.
// Replaces `losetup --direct-io=on` from util-linux (GPL) plus `mount` in the guest.
// Rebuild: zig cc -target aarch64-linux-musl -Os -s -static -o unc-loop.aarch64 unc-loop.c
#include <fcntl.h>
#include <linux/loop.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc != 3) {
    fprintf(stderr, "usage: unc-loop FILE MOUNTPOINT\n");
    return 2;
  }
  int file = open(argv[1], O_RDONLY | O_CLOEXEC);
  if (file < 0) {
    perror(argv[1]);
    return 1;
  }
  int ctl = open("/dev/loop-control", O_RDWR | O_CLOEXEC);
  if (ctl < 0) {
    perror("/dev/loop-control");
    return 1;
  }
  for (int attempt = 0; attempt < 8; attempt++) {
    int n = ioctl(ctl, LOOP_CTL_GET_FREE);
    if (n < 0) {
      perror("LOOP_CTL_GET_FREE");
      return 1;
    }
    char dev[32];
    snprintf(dev, sizeof dev, "/dev/loop%d", n);
    int loop = open(dev, O_RDONLY | O_CLOEXEC);
    if (loop < 0) {
      perror(dev);
      return 1;
    }
    struct loop_config cfg;
    memset(&cfg, 0, sizeof cfg);
    cfg.fd = file;
    cfg.block_size = 4096;
    cfg.info.lo_flags = LO_FLAGS_READ_ONLY | LO_FLAGS_DIRECT_IO | LO_FLAGS_AUTOCLEAR;
    strncpy((char *)cfg.info.lo_file_name, argv[1], LO_NAME_SIZE - 1);
    if (ioctl(loop, LOOP_CONFIGURE, &cfg) != 0) {
      close(loop); // EBUSY: another process took this device first, try the next free one
      continue;
    }
    if (mount(dev, argv[2], "erofs", MS_RDONLY, NULL) != 0) {
      perror("mount");
      return 1; // closing `loop` at exit clears the device (autoclear)
    }
    puts(dev);
    return 0;
  }
  fprintf(stderr, "unc-loop: no free loop device\n");
  return 1;
}
