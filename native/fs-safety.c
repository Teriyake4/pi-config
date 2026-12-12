#define _GNU_SOURCE
#include <node_api.h>
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <fcntl.h>
#include <unistd.h>
#include <dirent.h>
#include <errno.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#if defined(__linux__)
#include <sys/syscall.h>
#elif defined(__APPLE__)
#include <sys/attr.h>
#include <sys/mount.h>
#else
#error "Only macOS and Linux have a supported atomic rename backend"
#endif

static napi_value error_object(napi_env env, const char *what, int error) {
  char message[512];
  snprintf(message, sizeof(message), "%s: %s", what, strerror(error));
  napi_value text, object, code;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text);
  napi_create_error(env, NULL, text, &object);
  napi_create_int32(env, error, &code);
  napi_set_named_property(env, object, "errno", code);
  const char *name = error == ENOENT ? "ENOENT" : error == EEXIST ? "EEXIST" : error == ELOOP ? "ELOOP" :
    error == EILSEQ ? "EALIAS" : error == ESTALE ? "ESTALE" : error == EXDEV ? "EXDEV" : error == ENOSYS ? "ENOSYS" : error == ENOTSUP ? "ENOTSUP" :
    error == EINVAL ? "EINVAL" : error == E2BIG ? "E2BIG" : error == EFBIG ? "EFBIG" : error == EPERM ? "EPERM" : "ENATIVE";
  napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &code);
  napi_set_named_property(env, object, "code", code);
  return object;
}
static napi_value fail(napi_env env, const char *what) {
  napi_throw(env, error_object(env, what, errno));
  return NULL;
}
static int integer(napi_env env, napi_value value) { int32_t out = -1; napi_get_value_int32(env, value, &out); return out; }
static char *string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) { errno = EINVAL; return NULL; }
  char *out = malloc(length + 1);
  if (!out) { errno = ENOMEM; return NULL; }
  napi_get_value_string_utf8(env, value, out, length + 1, &length);
  napi_value roundtrip; bool equal = false;
  if (strlen(out) != length || napi_create_string_utf8(env, out, length, &roundtrip) != napi_ok ||
      napi_strict_equals(env, value, roundtrip, &equal) != napi_ok || !equal) { free(out); errno = EINVAL; return NULL; }
  return out;
}
static int leaf(const char *name) { return name && *name && !strchr(name, '/') && strcmp(name, ".") && strcmp(name, ".."); }
static void prop_string(napi_env env, napi_value object, const char *key, const char *value) {
  napi_value result; napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result); napi_set_named_property(env, object, key, result);
}
static void prop_number(napi_env env, napi_value object, const char *key, double value) {
  napi_value result; napi_create_double(env, value, &result); napi_set_named_property(env, object, key, result);
}
static napi_value info(napi_env env, const struct stat *stat) {
  napi_value result; napi_create_object(env, &result);
  char value[64];
  snprintf(value, sizeof(value), "%llu", (unsigned long long)stat->st_dev); prop_string(env, result, "dev", value);
  snprintf(value, sizeof(value), "%llu", (unsigned long long)stat->st_ino); prop_string(env, result, "ino", value);
  prop_number(env, result, "mode", stat->st_mode & (S_ISREG(stat->st_mode) ? 07777 : 0777));
  prop_number(env, result, "uid", stat->st_uid);
  prop_number(env, result, "gid", stat->st_gid);
  prop_number(env, result, "nlink", stat->st_nlink);
  prop_number(env, result, "size", stat->st_size);
#if defined(__APPLE__)
  snprintf(value, sizeof(value), "%lld:%ld", (long long)stat->st_mtimespec.tv_sec, stat->st_mtimespec.tv_nsec); prop_string(env, result, "mtime", value);
  snprintf(value, sizeof(value), "%lld:%ld", (long long)stat->st_ctimespec.tv_sec, stat->st_ctimespec.tv_nsec); prop_string(env, result, "ctime", value);
#else
  snprintf(value, sizeof(value), "%lld:%ld", (long long)stat->st_mtim.tv_sec, stat->st_mtim.tv_nsec); prop_string(env, result, "mtime", value);
  snprintf(value, sizeof(value), "%lld:%ld", (long long)stat->st_ctim.tv_sec, stat->st_ctim.tv_nsec); prop_string(env, result, "ctime", value);
#endif
  const char *kind = S_ISREG(stat->st_mode) ? (stat->st_nlink == 1 ? "file" : "hardlink") : S_ISDIR(stat->st_mode) ? "directory" : S_ISLNK(stat->st_mode) ? "symlink" : "special";
  prop_string(env, result, "kind", kind);
  return result;
}
#if defined(__APPLE__)
struct entry_name {
  uint32_t length;
  attrreference_t name;
  dev_t dev;
  uint64_t ino;
  char storage[NAME_MAX * 3 + 4];
} __attribute__((packed));

// Ask the filesystem for the stored entry name, not the spelling in the lookup request.
// getattrlistat does not follow the leaf or enumerate the parent.
static const char *lookup_name(int parent, const char *leaf_name, struct entry_name *entry) {
  struct attrlist attrs = { .bitmapcount = ATTR_BIT_MAP_COUNT, .commonattr = ATTR_CMN_NAME | ATTR_CMN_DEVID | ATTR_CMN_FILEID };
  if (getattrlistat(parent, leaf_name, &attrs, entry, sizeof(*entry), FSOPT_NOFOLLOW | FSOPT_REPORT_FULLSIZE) != 0) return NULL;
  if (entry->length < offsetof(struct entry_name, storage) || entry->length > sizeof(*entry)) { errno = ENOTSUP; return NULL; }
  int64_t offset = offsetof(struct entry_name, name) + (int64_t)entry->name.attr_dataoffset;
  size_t length = entry->name.attr_length;
  if (offset < (int64_t)offsetof(struct entry_name, storage) || !length || (uint64_t)offset + length > entry->length) { errno = ENOTSUP; return NULL; }
  const char *name = (const char *)entry + offset;
  if (name[length - 1] || strlen(name) != length - 1 || !leaf(name)) { errno = ENOTSUP; return NULL; }
  return name;
}
#endif

static int check_name(int parent, const char *name, const struct stat *expected) {
#if defined(__APPLE__)
  struct entry_name entry;
  const char *actual = lookup_name(parent, name, &entry);
  if (!actual) return -1;
  if (strcmp(name, actual)) { errno = EILSEQ; return -1; }
  if (entry.dev != expected->st_dev || entry.ino != expected->st_ino) { errno = ESTALE; return -1; }
#else
  (void)parent; (void)name; (void)expected;
#endif
  return 0;
}

static int stat_exact(int parent, const char *name, struct stat *info) {
  if (fstatat(parent, name, info, AT_SYMLINK_NOFOLLOW) != 0) return -1;
  if (check_name(parent, name, info) != 0) { if (errno == ENOENT) errno = ESTALE; return -1; }
  return 0;
}

#if defined(__APPLE__)
static int portable_name(const char *name) {
  for (const unsigned char *p = (const unsigned char *)name; *p; p++) {
    unsigned char c = *p;
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')) return 0;
  }
  return 1;
}

static int name_caps(int fd, uint32_t *caps) {
  struct attrlist attrs = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES };
  struct { uint32_t length; vol_capabilities_attr_t volume; } buf;
  if (fgetattrlist(fd, &attrs, &buf, sizeof(buf), 0) != 0) return -1;
  const uint32_t required = VOL_CAP_FMT_CASE_SENSITIVE | VOL_CAP_FMT_CASE_PRESERVING;
  if (buf.length != sizeof(buf) || (buf.volume.valid[VOL_CAPABILITIES_FORMAT] & required) != required) { errno = ENOTSUP; return -1; }
  *caps = buf.volume.capabilities[VOL_CAPABILITIES_FORMAT];
  return 0;
}
#endif

static int check_new_name(int parent, const char *name) {
#if defined(__APPLE__)
  struct statfs fs;
  uint32_t caps;
  if (fstatfs(parent, &fs) != 0 || name_caps(parent, &caps) != 0) return -1;
  // APFS preserves Unicode spelling. HFS+ may decompose it on creation. Other
  // filesystems have no name-preservation contract here.
  if (!(caps & VOL_CAP_FMT_CASE_PRESERVING) ||
      (strcmp(fs.f_fstypename, "apfs") && (strcmp(fs.f_fstypename, "hfs") || !portable_name(name)))) {
    errno = ENOTSUP; return -1;
  }
#else
  (void)parent; (void)name;
#endif
  return 0;
}

static int open_exact_directory(int parent, const char *name) {
  int fd = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
#if defined(__APPLE__)
  if (fd >= 0) {
    struct stat opened;
    if (fstat(fd, &opened) != 0 || check_name(parent, name, &opened) != 0) {
      int saved = errno == ENOENT ? ESTALE : errno; close(fd); errno = saved; return -1;
    }
  }
#endif
  return fd;
}

static int open_chain(int base, const char *path, int create) {
  if (!path) { errno = EINVAL; return -1; }
  int fd = fcntl(base, F_DUPFD_CLOEXEC, 0);
  if (fd < 0) return -1;
  char *copy = strdup(path), *cursor = NULL;
  if (!copy) { close(fd); errno = ENOMEM; return -1; }
  for (char *part = strtok_r(copy, "/", &cursor); part; part = strtok_r(NULL, "/", &cursor)) {
    if (!leaf(part)) { free(copy); close(fd); errno = EINVAL; return -1; }
    int next = open_exact_directory(fd, part);
    if (next < 0 && errno == ENOENT && create) {
      if (check_new_name(fd, part) != 0 || (mkdirat(fd, part, 0700) != 0 && errno != EEXIST) || fsync(fd) != 0) {
        int saved = errno; free(copy); close(fd); errno = saved; return -1;
      }
      next = open_exact_directory(fd, part);
    }
    if (next < 0) { int saved = errno; free(copy); close(fd); errno = saved; return -1; }
    close(fd); fd = next;
  }
  free(copy);
  return fd;
}
static napi_value pin(napi_env env, napi_callback_info call) {
  size_t count = 1; napi_value args[1]; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *path = count == 1 ? string(env, args[0]) : NULL;
  if (!path || path[0] != '/') { free(path); errno = EINVAL; return fail(env, "Absolute directory required"); }
  int slash = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  int fd = slash < 0 ? -1 : open_chain(slash, path, 0);
  int saved = errno; if (slash >= 0) close(slash); free(path); errno = saved;
  if (fd < 0) return fail(env, "Pin directory (no symlinks)");
  struct stat stat;
  if (fstat(fd, &stat) != 0) { saved = errno; close(fd); errno = saved; return fail(env, "Directory identity"); }
  napi_value result = info(env, &stat); prop_number(env, result, "fd", fd); return result;
}
static napi_value pin_at(napi_env env, napi_callback_info call) {
  size_t count = 3; napi_value args[3]; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *path = count == 3 ? string(env, args[1]) : NULL; bool create = false;
  if (count == 3) napi_get_value_bool(env, args[2], &create);
  if (!path || path[0] == '/') { free(path); errno = EINVAL; return fail(env, "Relative directory required"); }
  int fd = open_chain(integer(env, args[0]), path, create); int saved = errno; free(path); errno = saved;
  if (fd < 0) return fail(env, "Pin relative directory (no symlinks)");
  struct stat stat;
  if (fstat(fd, &stat) != 0) { saved = errno; close(fd); errno = saved; return fail(env, "Directory identity"); }
  napi_value result = info(env, &stat); prop_number(env, result, "fd", fd); return result;
}
#if defined(__APPLE__)
static unsigned char ascii_fold(unsigned char c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; }

// Compare two absent names conservatively. Only the portable ASCII subset of a
// known filesystem has a comparison we can use without creating a probe entry.
static bool absent_may_alias(int parent, const char *name, const char *rule) {
  struct statfs fs;
  uint32_t caps;
  if (!portable_name(name) || !portable_name(rule) || fstatfs(parent, &fs) != 0 ||
      (strcmp(fs.f_fstypename, "apfs") && strcmp(fs.f_fstypename, "hfs")) || name_caps(parent, &caps) != 0) return true;
  if (caps & VOL_CAP_FMT_CASE_SENSITIVE) return !strcmp(name, rule);
  while (*name && ascii_fold(*name) == ascii_fold(*rule)) { name++; rule++; }
  return !*name && !*rule;
}

static int aliases_prefix(int base, char *path, char *prefix) {
  int fd = fcntl(base, F_DUPFD_CLOEXEC, 0);
  if (fd < 0) return -1;
  int result = 0;
  bool absent = false;
  char *path_cursor = NULL, *rule_cursor = NULL;
  char *name = strtok_r(path, "/", &path_cursor), *rule = strtok_r(prefix, "/", &rule_cursor);
  while (rule) {
    if (!name) goto done;
    if (!leaf(name) || !leaf(rule)) { errno = EINVAL; result = -1; goto done; }
    if (strcmp(name, rule)) {
      struct entry_name target, restriction;
      const char *actual = NULL, *restricted = NULL;
      if (!absent) {
        struct stat before, after;
        if (fstat(fd, &before) != 0) { result = -1; goto done; }
        actual = lookup_name(fd, name, &target);
        if (!actual && errno != ENOENT) { result = -1; goto done; }
        restricted = lookup_name(fd, rule, &restriction);
        if (!restricted && errno != ENOENT) { result = -1; goto done; }
        if (fstat(fd, &after) != 0) { result = -1; goto done; }
        if (before.st_ctimespec.tv_sec != after.st_ctimespec.tv_sec || before.st_ctimespec.tv_nsec != after.st_ctimespec.tv_nsec ||
            before.st_mtimespec.tv_sec != after.st_mtimespec.tv_sec || before.st_mtimespec.tv_nsec != after.st_mtimespec.tv_nsec) {
          errno = ESTALE; result = -1; goto done;
        }
      }
      if (actual && strcmp(name, actual)) { errno = EILSEQ; result = -1; goto done; }
      if (actual || restricted) {
        if (!actual || !restricted || strcmp(actual, restricted) || target.dev != restriction.dev || target.ino != restriction.ino) goto done;
      } else if (!absent_may_alias(fd, name, rule)) goto done;
    }
    const char *component = name;
    rule = strtok_r(NULL, "/", &rule_cursor);
    name = strtok_r(NULL, "/", &path_cursor);
    if (rule && name && !absent) {
      int next = open_exact_directory(fd, component);
      if (next < 0) {
        if (errno != ENOENT) { result = -1; goto done; }
        absent = true;
      } else { close(fd); fd = next; }
    }
  }
  result = 1;
done:;
  int saved = errno; close(fd); errno = saved; return result;
}
#endif

static napi_value path_aliases_prefix(napi_env env, napi_callback_info call) {
  size_t count = 3; napi_value args[3], value; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *path = count == 3 ? string(env, args[1]) : NULL, *prefix = count == 3 ? string(env, args[2]) : NULL;
  int result = -1;
  if (!path || !prefix || path[0] == '/' || prefix[0] == '/') errno = EINVAL;
  else {
#if defined(__APPLE__)
    result = aliases_prefix(integer(env, args[0]), path, prefix);
#else
    size_t length = strlen(prefix);
    result = !length || (!strncmp(path, prefix, length) && (!path[length] || path[length] == '/'));
#endif
  }
  int saved = errno; free(path); free(prefix); errno = saved;
  if (result < 0) return fail(env, "Verify restrictive rule's path spelling");
  napi_get_boolean(env, result != 0, &value); return value;
}

static napi_value close_fd(napi_env env, napi_callback_info call) {
  size_t count = 1; napi_value args[1], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  if (count != 1 || close(integer(env, args[0])) != 0) return fail(env, "Close descriptor");
  napi_get_undefined(env, &result); return result;
}
static napi_value secure_directory(napi_env env, napi_callback_info call) {
  size_t count = 1; napi_value args[1], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  int fd = count == 1 ? integer(env, args[0]) : -1; struct stat stat;
  if (fstat(fd, &stat) != 0 || !S_ISDIR(stat.st_mode) || stat.st_uid != getuid()) { errno = EACCES; return fail(env, "Private directory ownership"); }
  if (fchmod(fd, 0700) != 0 || fsync(fd) != 0) return fail(env, "Secure pinned directory");
  napi_get_undefined(env, &result); return result;
}
static napi_value sync_directory(napi_env env, napi_callback_info call) {
  size_t count = 1; napi_value args[1], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  if (count != 1 || fsync(integer(env, args[0])) != 0) return fail(env, "Sync pinned directory");
  napi_get_undefined(env, &result); return result;
}
static int same_file(const struct stat *a, const struct stat *b) {
#if defined(__APPLE__)
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_mode == b->st_mode && a->st_size == b->st_size && a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
    a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec &&
    a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec && b->st_nlink == 1;
#else
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_mode == b->st_mode && a->st_size == b->st_size && a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
    a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
    a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec && b->st_nlink == 1;
#endif
}
static napi_value inspect_at_mode(napi_env env, napi_callback_info call, bool size_details) {
  size_t count = 5; napi_value args[5]; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *name = (count == 4 || count == 5) ? string(env, args[1]) : NULL; bool body = false; double maximum = 0;
  if (count >= 4) { napi_get_value_bool(env, args[2], &body); napi_get_value_double(env, args[3], &maximum); }
  if (!leaf(name)) { free(name); errno = EINVAL; return fail(env, "Invalid leaf"); }
  int parent = integer(env, args[0]); struct stat stat;
  if (stat_exact(parent, name, &stat) != 0) {
    int saved = errno; free(name); errno = saved;
    if (saved == ENOENT) { napi_value result; napi_create_object(env, &result); prop_string(env, result, "kind", "absent"); return result; }
    return fail(env, "Inspect entry");
  }
  napi_value result = info(env, &stat);
  if (body && S_ISREG(stat.st_mode) && stat.st_nlink == 1) {
    int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    struct stat before, after;
    if (fd < 0 || fstat(fd, &before) != 0) { int saved = errno; if (fd >= 0) close(fd); free(name); errno = saved; return fail(env, "Read entry"); }
    if (!S_ISREG(before.st_mode) || before.st_nlink != 1 || before.st_size < 0) { close(fd); free(name); errno = EPERM; return fail(env, "Unsafe entry after opening"); }
#if defined(__APPLE__)
    if (check_name(parent, name, &before) != 0) {
      int saved = errno == ENOENT ? ESTALE : errno; close(fd); free(name); errno = saved; return fail(env, "Verify opened entry name");
    }
#endif
    if ((double)before.st_size > maximum) {
      close(fd); free(name);
      napi_value error = error_object(env, "Read limit exceeded", EFBIG);
      if (size_details) {
        char actual[32];
        snprintf(actual, sizeof(actual), "%lld", (long long)before.st_size);
        prop_string(env, error, "actualBytes", actual);
      }
      napi_throw(env, error);
      return NULL;
    }
    result = info(env, &before);
    void *bytes = NULL; napi_value buffer;
    if (napi_create_buffer(env, (size_t)before.st_size, &bytes, &buffer) != napi_ok) { close(fd); free(name); errno = ENOMEM; return fail(env, "Allocate entry"); }
    size_t offset = 0;
    while (offset < (size_t)before.st_size) {
      ssize_t got = pread(fd, (char *)bytes + offset, (size_t)before.st_size - offset, (off_t)offset);
      if (got < 0 && errno == EINTR) continue;
      if (got <= 0) { int saved = got == 0 ? ESTALE : errno; close(fd); free(name); errno = saved; return fail(env, "Read changed entry"); }
      offset += (size_t)got;
    }
    // Trusted deterministic regression checkpoint; production callers omit the fifth argument.
    if (count == 5) {
      napi_value receiver, ignored; napi_get_undefined(env, &receiver);
      if (napi_call_function(env, receiver, args[4], 0, NULL, &ignored) != napi_ok) { close(fd); free(name); return NULL; }
    }
    if (fstat(fd, &after) != 0 || !same_file(&before, &after)) { close(fd); free(name); errno = ESTALE; return fail(env, "Entry changed while reading"); }
#if defined(__APPLE__)
    if (check_name(parent, name, &after) != 0) {
      int saved = errno == ENOENT ? ESTALE : errno; close(fd); free(name); errno = saved; return fail(env, "Verify read entry name");
    }
#endif
    close(fd); napi_set_named_property(env, result, "bytes", buffer);
  }
  free(name); return result;
}
static napi_value inspect_at(napi_env env, napi_callback_info call) { return inspect_at_mode(env, call, false); }
static napi_value inspect_at_with_size(napi_env env, napi_callback_info call) { return inspect_at_mode(env, call, true); }
static napi_value create_at(napi_env env, napi_callback_info call) {
  size_t count = 4; napi_value args[4], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *name = count == 4 ? string(env, args[1]) : NULL; void *bytes = NULL; size_t length = 0;
  if (count != 4 || !leaf(name) || napi_get_buffer_info(env, args[2], &bytes, &length) != napi_ok) { free(name); errno = EINVAL; return fail(env, "Create input"); }
  int parent = integer(env, args[0]);
  if (check_new_name(parent, name) != 0) { int saved = errno; free(name); errno = saved; return fail(env, "Verify new entry name"); }
  int fd = openat(parent, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (fd < 0) { int saved = errno; free(name); errno = saved; return fail(env, "Create private entry"); }
  size_t offset = 0;
  while (offset < length) {
    ssize_t wrote = write(fd, (char *)bytes + offset, length - offset);
    if (wrote < 0 && errno == EINTR) continue;
    if (wrote <= 0) { int saved = wrote == 0 ? EIO : errno; close(fd); free(name); errno = saved; return fail(env, "Write private entry"); }
    offset += (size_t)wrote;
  }
  if (fchmod(fd, (mode_t)(integer(env, args[3]) & 0777)) != 0 || fsync(fd) != 0 || fsync(parent) != 0) {
    int saved = errno; close(fd); free(name); errno = saved; return fail(env, "Sync private entry");
  }
  close(fd); free(name); napi_get_undefined(env, &result); return result;
}
static int rename_flags(int a, const char *source, int b, const char *destination, int exchange) {
#if defined(__APPLE__)
  return renameatx_np(a, source, b, destination, exchange ? RENAME_SWAP : RENAME_EXCL);
#else
#if defined(SYS_renameat2)
  return (int)syscall(SYS_renameat2, a, source, b, destination, exchange ? 2 : 1);
#else
  (void)a; (void)source; (void)b; (void)destination; (void)exchange; errno = ENOSYS; return -1;
#endif
#endif
}
static napi_value mutate(napi_env env, napi_callback_info call) {
  size_t count = 5; napi_value args[5], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *a = count == 5 ? string(env, args[1]) : NULL;
  char *b = count == 5 ? string(env, args[3]) : NULL; bool exchange = false;
  if (count == 5) napi_get_value_bool(env, args[4], &exchange);
  if (!leaf(a) || !leaf(b)) { free(a); free(b); errno = EINVAL; return fail(env, "Invalid mutation leaf"); }
  int first = integer(env, args[0]), second = integer(env, args[2]);
#if defined(__APPLE__)
  struct stat source, destination;
  int checked = stat_exact(first, a, &source);
  if (checked == 0) {
    checked = stat_exact(second, b, &destination);
    if (!exchange && checked == 0) { checked = -1; errno = EEXIST; }
    else if (!exchange && errno == ENOENT) checked = check_new_name(second, b);
  }
  if (checked != 0) {
    int saved = errno; free(a); free(b); errno = saved; return fail(env, "Verify atomic rename names");
  }
  // For no-replace, the kernel reserves the entire destination equivalence class.
  // For exchange, the caller still checks the actually displaced inode and retains conflicts.
#endif
  int status = rename_flags(first, a, second, b, exchange); int saved = errno;
  free(a); free(b); errno = saved;
  if (status != 0) return fail(env, "Atomic descriptor-relative rename");
  if (fsync(first) != 0 || (first != second && fsync(second) != 0)) return fail(env, "Sync mutation directories (commit uncertain)");
  napi_get_undefined(env, &result); return result;
}
static napi_value lock_open(napi_env env, napi_callback_info call) {
  size_t count = 2; napi_value args[2], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *name = count == 2 ? string(env, args[1]) : NULL;
  if (!leaf(name)) { free(name); errno = EINVAL; return fail(env, "Invalid lock leaf"); }
  int parent = integer(env, args[0]);
  int fd = openat(parent, name, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600); int saved = errno; free(name); errno = saved;
  if (fd < 0) return fail(env, "Open lock");
  struct stat stat;
  if (fstat(fd, &stat) != 0 || !S_ISREG(stat.st_mode) || stat.st_nlink != 1 || (stat.st_mode & 077) || stat.st_uid != getuid()) {
    close(fd); errno = EACCES; return fail(env, "Unsafe lock inode");
  }
  napi_create_int32(env, fd, &result); return result;
}
static napi_value lock_try(napi_env env, napi_callback_info call) {
  size_t count = 2; napi_value args[2], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  bool unlock = false; if (count == 2) napi_get_value_bool(env, args[1], &unlock);
  if (count != 2) { errno = EINVAL; return fail(env, "Lock arguments"); }
  int status = flock(integer(env, args[0]), unlock ? LOCK_UN : LOCK_EX | LOCK_NB);
  if (status != 0 && errno != EWOULDBLOCK && errno != EAGAIN) return fail(env, "OS file lock");
  napi_get_boolean(env, status == 0, &result); return result;
}
static napi_value list_at(napi_env env, napi_callback_info call) {
  size_t count = 2; napi_value args[2], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  double maximum = UINT32_MAX;
  if (!count || (count == 2 && (napi_get_value_double(env, args[1], &maximum) != napi_ok ||
      !(maximum >= 0 && maximum <= UINT32_MAX) || maximum != (uint32_t)maximum))) {
    errno = EINVAL; return fail(env, "Directory listing budget");
  }
  int fd = fcntl(integer(env, args[0]), F_DUPFD_CLOEXEC, 0);
  DIR *directory = fd < 0 ? NULL : fdopendir(fd);
  if (!directory) { int saved = errno; if (fd >= 0) close(fd); errno = saved; return fail(env, "List pinned directory"); }
  rewinddir(directory); napi_create_array(env, &result); uint32_t index = 0;
  for (;;) {
    errno = 0; struct dirent *entry = readdir(directory);
    if (!entry) break;
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
    if (index >= maximum) { errno = E2BIG; break; }
    napi_value name; napi_create_string_utf8(env, entry->d_name, NAPI_AUTO_LENGTH, &name); napi_set_element(env, result, index++, name);
  }
  int saved = errno; closedir(directory);
  if (saved) { errno = saved; return fail(env, "List pinned directory"); }
  return result;
}

static int same_directory(const struct stat *expected, const struct stat *actual) {
  return S_ISDIR(actual->st_mode) && expected->st_dev == actual->st_dev && expected->st_ino == actual->st_ino && expected->st_uid == actual->st_uid;
}

static int reopen_scratch_directory(int parent, const char *name, const struct stat *entry) {
  int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  mode_t mode = (entry->st_mode & 07777) | S_IRWXU;
  int fd = openat(parent, name, flags);
  if (fd < 0 && errno == EACCES && (entry->st_mode & S_IRWXU) != S_IRWXU) {
#if defined(__linux__)
    // O_PATH can pin a mode-000 directory without traversing it. chmod the pinned inode.
    int handle = openat(parent, name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (handle < 0) return -1;
    struct stat current;
    if (fstat(handle, &current) != 0 || !same_directory(entry, &current)) { close(handle); errno = ESTALE; return -1; }
    char proc[64]; snprintf(proc, sizeof(proc), "/proc/self/fd/%d", handle);
    int status = chmod(proc, mode), saved = errno;
    close(handle); errno = saved;
    if (status != 0) return -1;
#else
    // parent is pinned, name is one leaf, and Darwin supports the no-follow flag.
    if (fchmodat(parent, name, mode, AT_SYMLINK_NOFOLLOW) != 0) return -1;
#endif
    fd = openat(parent, name, flags);
  }
  if (fd < 0) return -1;
  struct stat opened;
  if (fstat(fd, &opened) != 0 || !same_directory(entry, &opened)) { close(fd); errno = ESTALE; return -1; }
  return fd;
}

struct scratch_parent {
  struct scratch_parent *previous;
  struct stat identity;
  char leaf[];
};

static int leave_scratch_directory(int fd, const struct scratch_parent *frame, const struct stat *child, struct stat *opened) {
  int parent = openat(fd, "..", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (parent < 0) return -1;
  struct stat entry;
  if (fstat(parent, opened) != 0) goto fail;
  if (!same_directory(&frame->identity, opened)) { errno = ESTALE; goto fail; }
  if (fstatat(parent, frame->leaf, &entry, AT_SYMLINK_NOFOLLOW) != 0) goto fail;
  if (!same_directory(child, &entry)) { errno = ESTALE; goto fail; }
  if (unlinkat(parent, frame->leaf, AT_REMOVEDIR) != 0) goto fail;
  return parent;
fail:;
  int saved = errno; close(parent); errno = saved;
  return -1;
}

static int clear_scratch(int root, const struct stat *identity) {
  int fd = fcntl(root, F_DUPFD_CLOEXEC, 0);
  if (fd < 0) return -1;
  int result = -1;
  struct stat current = *identity;
  struct scratch_parent *frames = NULL;
  DIR *directory = NULL;
  for (;;) {
    if (!directory) {
      if ((current.st_mode & S_IRWXU) != S_IRWXU && fchmod(fd, (current.st_mode & 07777) | S_IRWXU) != 0) break;
      directory = fdopendir(fd);
      if (!directory) break;
      rewinddir(directory);
    }
    errno = 0; struct dirent *next = readdir(directory);
    if (!next) {
      if (errno) break;
      if (!frames) { result = 0; break; }
      struct stat parent_identity;
      int parent = leave_scratch_directory(fd, frames, &current, &parent_identity);
      if (parent < 0) break;
      struct scratch_parent *frame = frames;
      frames = frame->previous; free(frame);
      closedir(directory); directory = NULL; fd = parent; current = parent_identity;
      continue;
    }
    const char *name = next->d_name;
    if (!leaf(name)) continue;
    struct stat entry;
    if (fstatat(fd, name, &entry, AT_SYMLINK_NOFOLLOW) != 0) break;
    if (!S_ISDIR(entry.st_mode)) {
      if (unlinkat(fd, name, 0) != 0) break;
      continue;
    }
    if (entry.st_uid != identity->st_uid || entry.st_dev != identity->st_dev) { errno = EACCES; break; }
    struct scratch_parent *frame = malloc(sizeof(*frame) + strlen(name) + 1);
    if (!frame) { errno = ENOMEM; break; }
    int child = reopen_scratch_directory(fd, name, &entry);
    if (child < 0) { int saved = errno; free(frame); errno = saved; break; }
    frame->previous = frames; frame->identity = current; strcpy(frame->leaf, name); frames = frame;
    // Save identities, not open ancestors. When reopening the parent, restart its listing;
    // each entry processed before descent, including the child, has already been removed.
    closedir(directory); directory = NULL; fd = child; current = entry;
  }
  int saved = errno;
  if (directory) closedir(directory); else close(fd);
  while (frames) { struct scratch_parent *frame = frames; frames = frame->previous; free(frame); }
  errno = saved;
  return result;
}

static napi_value clear_command_scratch(napi_env env, napi_callback_info call) {
  size_t count = 1; napi_value args[1], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  int fd = count == 1 ? integer(env, args[0]) : -1; struct stat stat;
  if (fstat(fd, &stat) != 0) return fail(env, "Inspect command scratch");
  if (!S_ISDIR(stat.st_mode) || stat.st_uid != getuid()) { errno = EACCES; return fail(env, "Command scratch ownership"); }
  if (clear_scratch(fd, &stat) != 0) return fail(env, "Clear command scratch");
  napi_get_undefined(env, &result); return result;
}
static int cleanup_leaf(const struct stat *entry) {
  return (S_ISREG(entry->st_mode) && entry->st_nlink == 1) || S_ISLNK(entry->st_mode);
}

static int same_entry(const struct stat *expected, const struct stat *actual) {
  return (expected->st_mode & S_IFMT) == (actual->st_mode & S_IFMT) &&
    expected->st_dev == actual->st_dev && expected->st_ino == actual->st_ino && expected->st_uid == actual->st_uid;
}

static napi_value pin_cleanup_leaf(napi_env env, napi_callback_info call) {
  size_t count = 2; napi_value args[2]; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *name = count == 2 ? string(env, args[1]) : NULL;
  if (!leaf(name)) { free(name); errno = EINVAL; return fail(env, "Invalid cleanup leaf"); }
  int parent = integer(env, args[0]), fd = -1;
  struct stat entry, pinned, current;
  if (stat_exact(parent, name, &entry) != 0) goto fail;
  if (!cleanup_leaf(&entry) || entry.st_uid != getuid()) { errno = EACCES; goto fail; }
#if defined(__linux__)
  fd = openat(parent, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
#else
  // O_SYMLINK pins the link itself; O_EVTONLY neither reads file data nor blocks on open.
  fd = openat(parent, name, O_EVTONLY | O_NONBLOCK | O_CLOEXEC | (S_ISLNK(entry.st_mode) ? O_SYMLINK : O_NOFOLLOW));
#endif
  if (fd < 0 || fstat(fd, &pinned) != 0 || stat_exact(parent, name, &current) != 0) goto fail;
  if (!cleanup_leaf(&pinned) || !same_entry(&entry, &pinned) || !same_entry(&pinned, &current)) { errno = ESTALE; goto fail; }
  free(name); napi_value result = info(env, &pinned); prop_number(env, result, "fd", fd); return result;
fail:;
  int saved = errno; if (fd >= 0) close(fd); free(name); errno = saved;
  return fail(env, "Pin exact cleanup leaf");
}

// Only operate in broker-private custody, never in a directory exposed to a child.
// There is no portable compare-and-unlink syscall for arbitrary names.
static napi_value remove_cleanup_entry_at(napi_env env, napi_callback_info call, bool directory) {
  size_t count = 3; napi_value args[3], result; napi_get_cb_info(env, call, &count, args, NULL, NULL);
  char *name = count == 3 ? string(env, args[1]) : NULL;
  if (!leaf(name)) { free(name); errno = EINVAL; return fail(env, "Invalid cleanup leaf"); }
  int parent = integer(env, args[0]), fd = integer(env, args[2]);
  struct stat custody, expected, entry;
  if (fstat(parent, &custody) != 0 || fstat(fd, &expected) != 0 || stat_exact(parent, name, &entry) != 0) goto fail;
  if (!S_ISDIR(custody.st_mode) || custody.st_uid != getuid() || (custody.st_mode & 077) || expected.st_dev != custody.st_dev ||
      !(directory ? S_ISDIR(entry.st_mode) : cleanup_leaf(&entry)) || !same_entry(&expected, &entry) || entry.st_uid != custody.st_uid) {
    errno = ESTALE; goto fail;
  }
  if (unlinkat(parent, name, directory ? AT_REMOVEDIR : 0) != 0 || fsync(parent) != 0) goto fail;
  // APFS can report a nonzero link count for an open directory after rmdir.
#if defined(__APPLE__)
  if (!directory)
#endif
  {
    if (fstat(fd, &entry) != 0) goto fail;
    if (entry.st_nlink != 0) { errno = ESTALE; goto fail; }
  }
  if (fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) == 0) { errno = ESTALE; goto fail; }
  if (errno != ENOENT) goto fail;
  free(name); napi_get_undefined(env, &result); return result;
fail:;
  int saved = errno; free(name); errno = saved;
  return fail(env, "Remove verified entry in cleanup custody");
}
static napi_value remove_empty_directory_at(napi_env env, napi_callback_info call) { return remove_cleanup_entry_at(env, call, true); }
static napi_value remove_cleanup_leaf_at(napi_env env, napi_callback_info call) { return remove_cleanup_entry_at(env, call, false); }
static napi_value initialize(napi_env env, napi_value exports) {
  napi_property_descriptor functions[] = {
    {"pin", NULL, pin, NULL, NULL, NULL, napi_default, NULL},
    {"pinAt", NULL, pin_at, NULL, NULL, NULL, napi_default, NULL},
    {"aliasesPrefix", NULL, path_aliases_prefix, NULL, NULL, NULL, napi_default, NULL},
    {"close", NULL, close_fd, NULL, NULL, NULL, napi_default, NULL},
    {"secure", NULL, secure_directory, NULL, NULL, NULL, napi_default, NULL},
    {"sync", NULL, sync_directory, NULL, NULL, NULL, napi_default, NULL},
    {"inspect", NULL, inspect_at, NULL, NULL, NULL, napi_default, NULL},
    {"inspectWithSizeDiagnostics", NULL, inspect_at_with_size, NULL, NULL, NULL, napi_default, NULL},
    {"create", NULL, create_at, NULL, NULL, NULL, napi_default, NULL},
    {"mutate", NULL, mutate, NULL, NULL, NULL, napi_default, NULL},
    {"lockOpen", NULL, lock_open, NULL, NULL, NULL, napi_default, NULL},
    {"lockTry", NULL, lock_try, NULL, NULL, NULL, napi_default, NULL},
    {"list", NULL, list_at, NULL, NULL, NULL, napi_default, NULL},
    {"clearCommandScratch", NULL, clear_command_scratch, NULL, NULL, NULL, napi_default, NULL},
    {"removeEmptyDirectoryAt", NULL, remove_empty_directory_at, NULL, NULL, NULL, napi_default, NULL},
    {"pinCleanupLeaf", NULL, pin_cleanup_leaf, NULL, NULL, NULL, napi_default, NULL},
    {"removeCleanupLeafAt", NULL, remove_cleanup_leaf_at, NULL, NULL, NULL, napi_default, NULL}
  };
  napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
  prop_number(env, exports, "protocol", 7);
  return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
