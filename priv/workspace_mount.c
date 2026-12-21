#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int fail(const char *what) { perror(what); return 1; }

int main(int argc, char **argv) {
    if (argc == 3 && !strcmp(argv[1], "release")) {
        if (umount2(argv[2], MNT_DETACH | UMOUNT_NOFOLLOW) && errno != EINVAL && errno != ENOENT)
            return fail("unmount");
        if (rmdir(argv[2]) && errno != ENOENT) return fail("rmdir");
        return 0;
    }
    if (argc != 5 || strcmp(argv[1], "stage")) return 2;
    int root = open(argv[2], O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (root < 0) return fail("open data root");
    struct open_how how = {.flags = O_PATH | O_DIRECTORY | O_CLOEXEC,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS};
    int fd = syscall(SYS_openat2, root, argv[3], &how, sizeof how);
    if (fd < 0) return fail("open workspace source without symlinks");
    char source[64];
    snprintf(source, sizeof source, "/proc/self/fd/%d", fd);
    if (mkdir(argv[4], 0700)) return fail("create staging mount point");
    if (mount(source, argv[4], NULL, MS_BIND, NULL)) {
        int saved = errno; rmdir(argv[4]); errno = saved;
        return fail("bind verified workspace directory");
    }
    close(fd); close(root);
    return 0;
}
