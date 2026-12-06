/*
 * Zig 0.17 removed @cImport, and std has no portable volume-stats API. Calling
 * libc `statvfs` from Zig would require hand-maintaining `struct statvfs`
 * layouts that differ across Darwin and musl/glibc. Keep the syscall here and
 * return plain byte counts Zig can consume via `@extern`.
 */
#include <stdint.h>
#include <sys/statvfs.h>

/* Report free and total bytes for the filesystem that holds `path`. */
int maiden_volume_stats(const char *path, uint64_t *bytes_available, uint64_t *bytes_total) {
    struct statvfs st;
    if (statvfs(path, &st) != 0) {
        return -1;
    }
    const uint64_t frsize = (uint64_t)st.f_frsize;
    *bytes_available = (uint64_t)st.f_bavail * frsize;
    *bytes_total = (uint64_t)st.f_blocks * frsize;
    return 0;
}
