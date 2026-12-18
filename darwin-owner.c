// macOS only. Check just the authorized process and the connections it
// accepted. No privileges, process enumeration or application data.
#include <arpa/inet.h>
#include <errno.h>
#include <libproc.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define LIMIT 32
#define MAX_FILES 16384
static struct proc_fdinfo files[MAX_FILES];

static int number(const char *s, int limit) {
  char *end;
  errno = 0;
  long n = strtol(s, &end, 10);
  if (errno || *end || n < 1 || n > limit) exit(1);
  return (int)n;
}

static struct proc_bsdinfo observe(int pid, const char *root) {
  struct proc_bsdinfo info;
  struct proc_vnodepathinfo paths;
  struct stat st;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != sizeof info ||
      info.pbi_pid != (unsigned)pid || info.pbi_uid != getuid() ||
      info.pbi_ruid != getuid() || !info.pbi_start_tvsec ||
      proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &paths, sizeof paths) != sizeof paths ||
      strncmp(paths.pvi_cdir.vip_path, root, MAXPATHLEN) ||
      stat(root, &st) || !S_ISDIR(st.st_mode) ||
      (uint32_t)st.st_dev != paths.pvi_cdir.vip_vi.vi_stat.vst_dev ||
      st.st_ino != paths.pvi_cdir.vip_vi.vi_stat.vst_ino)
    exit(1);
  return info;
}

int main(int argc, char **argv) {
  // Only the installer calls this mode. It never emits a listener stamp.
  if (argc == 2 && !strcmp(argv[1], "--self-check")) {
    char root[MAXPATHLEN];
    if (!getcwd(root, sizeof root)) return 1;
    observe(getpid(), root);
    return 0;
  }

  if (argc < 4 || argc > 4 + LIMIT || argv[3][0] != '/' ||
      strlen(argv[3]) >= MAXPATHLEN)
    return 1;
  int pid = number(argv[1], INT_MAX);
  int port = number(argv[2], 65535);
  int peers[LIMIT] = {0};
  for (int i = 0; i < argc - 4; i++)
    peers[i] = number(argv[4 + i], 65535);

  struct proc_bsdinfo before = observe(pid, argv[3]);
  int size = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, files, sizeof files);
  if (size <= 0 || size >= (int)sizeof files || size % sizeof *files)
    return 1;
  int listeners = 0;
  for (size_t i = 0; i < (size_t)size / sizeof *files; i++) {
    if (files[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
    struct socket_fdinfo entry;
    // Other sockets can close during enumeration. Require positive proof
    // for the listener and every requested peer below.
    if (proc_pidfdinfo(pid, files[i].proc_fd, PROC_PIDFDSOCKETINFO,
                       &entry, sizeof entry) != sizeof entry)
      continue;
    const struct socket_info *s = &entry.psi;
    if (s->soi_kind != SOCKINFO_TCP || s->soi_protocol != IPPROTO_TCP)
      continue;
    const struct tcp_sockinfo *tcp = &s->soi_proto.pri_tcp;
    const struct in_sockinfo *ip = &tcp->tcpsi_ini;
    if (ntohs(ip->insi_lport) != port) continue;
    if (s->soi_family != AF_INET ||
        ntohl(ip->insi_laddr.ina_46.i46a_addr4.s_addr) != INADDR_LOOPBACK)
      return 1;
    if (tcp->tcpsi_state == TSI_S_LISTEN) listeners++;
    if (tcp->tcpsi_state != TSI_S_ESTABLISHED ||
        ntohl(ip->insi_faddr.ina_46.i46a_addr4.s_addr) != INADDR_LOOPBACK)
      continue;
    for (int j = 0; j < argc - 4; j++) {
      if (peers[j] && peers[j] == ntohs(ip->insi_fport)) {
        peers[j] = 0;
        break;
      }
    }
  }
  struct proc_bsdinfo after = observe(pid, argv[3]);
  if (listeners != 1 || before.pbi_start_tvsec != after.pbi_start_tvsec ||
      before.pbi_start_tvusec != after.pbi_start_tvusec)
    return 1;
  printf("%llu.%06llu:", (unsigned long long)after.pbi_start_tvsec,
         (unsigned long long)after.pbi_start_tvusec);
  for (int i = 0; i < argc - 4; i++) putchar(peers[i] ? '0' : '1');
  putchar('\n');
  return 0;
}
