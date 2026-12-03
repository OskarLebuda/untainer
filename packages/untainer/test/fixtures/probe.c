// SPDX-License-Identifier: MIT
// probe: a test program for what the kernel grants a process.
//   probe ids          print "uid=R euid=E gid=G egid=H"
//   probe bind PORT    bind 0.0.0.0:PORT over TCP; print "bound" (exit 0) or the error (exit 1)
// Rebuild: zig cc -target aarch64-linux-musl -Os -s -static -o probe.aarch64 probe.c
#include <errno.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "ids") == 0) {
    printf("uid=%d euid=%d gid=%d egid=%d\n", getuid(), geteuid(), getgid(), getegid());
    return 0;
  }
  if (argc == 3 && strcmp(argv[1], "bind") == 0) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_port = htons((unsigned short)atoi(argv[2]));
    if (fd < 0 || bind(fd, (struct sockaddr *)&addr, sizeof addr) != 0) {
      printf("bind: %s\n", strerror(errno));
      return 1;
    }
    puts("bound");
    return 0;
  }
  fprintf(stderr, "usage: probe ids | probe bind PORT\n");
  return 2;
}
