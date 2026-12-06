const std = @import("std");
const httpz = @import("httpz");
const dust = @import("../../project/dust.zig");
const fsx = @import("../../common/fsx.zig");
const urlx = @import("../../common/urlx.zig");
const zip_stream = @import("../../common/zip_stream.zig");
const respond = @import("../respond.zig");
const static = @import("../static.zig");
const server = @import("../server.zig");

const App = server.App;
const log = std.log.scoped(.server);

const zip_chunk_size: usize = 64 * 1024;

var save_seq: std.atomic.Value(u32) = .init(0);

const body_read_timeout_ms: usize = 300_000;

/// GET/HEAD /api/v1/dust and /api/v1/dust/*
pub fn get(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const name = dustName(res.arena, req.url.path) catch {
        try respond.err(res, .bad_request, "invalid path");
        return;
    };
    const abs = dust.devicePath(res.arena, app.cfg.dust_path, name) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };

    if (name.len == 0 or std.mem.eql(u8, name, "/")) {
        const st = fsx.statFile(abs) catch {
            try respond.notFound(req, res, "file does not exist");
            return;
        };
        const entries = dust.listDir(res.arena, abs, "/api/v1/dust") catch |e| {
            try respond.err(res, .bad_request, @errorName(e));
            return;
        };
        const body = try formatDirListing(res.arena, "", "/api/v1/dust", entries);
        var lm_buf: [respond.http_date_len]u8 = undefined;
        const last_modified = respond.formatHttpDateFromStat(&lm_buf, st);
        try res.headerOpts("Last-Modified", last_modified, .{ .dupe_value = true });
        if (req.method == .HEAD) {
            res.setStatus(.ok);
            res.header("Cache-Control", "no-store");
            res.content_type = .JSON;
            const len = try std.fmt.allocPrint(res.arena, "{d}", .{body.len});
            res.header("Content-Length", len);
            return;
        }
        respond.jsonBody(res, .ok, body);
        return;
    }

    const st = fsx.statFile(abs) catch {
        try respond.notFound(req, res, "file does not exist");
        return;
    };

    if (st.kind == .directory) {
        var n = name;
        if (n.len > 0 and n[0] == '/') n = n[1..];
        const prefix = try dustUrlPrefix(res.arena, n);
        const entries = try dust.listDir(res.arena, abs, prefix);
        const body = try formatDirListing(res.arena, n, prefix, entries);
        var lm_buf: [respond.http_date_len]u8 = undefined;
        const last_modified = respond.formatHttpDateFromStat(&lm_buf, st);
        try res.headerOpts("Last-Modified", last_modified, .{ .dupe_value = true });
        if (req.method == .HEAD) {
            res.setStatus(.ok);
            res.header("Cache-Control", "no-store");
            res.content_type = .JSON;
            const len = try std.fmt.allocPrint(res.arena, "{d}", .{body.len});
            res.header("Content-Length", len);
            return;
        }
        respond.jsonBody(res, .ok, body);
        return;
    }

    try static.sendPath(req, res, abs, true);
}

/// PUT /api/v1/dust and /api/v1/dust/*
pub fn put(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const name = dustName(res.arena, req.url.path) catch {
        try respond.err(res, .bad_request, "invalid path");
        return;
    };
    const abs = dust.devicePath(res.arena, app.cfg.dust_path, name) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };

    const qs = try req.query();
    if (qs.get("kind")) |kind| {
        if (std.mem.eql(u8, kind, "directory")) {
            fsx.makePath(abs) catch |e| {
                try respond.err(res, .internal_server_error, @errorName(e));
                return;
            };
            fsx.syncParent(abs);
            const text = try std.fmt.allocPrint(res.arena, "created directory {s}", .{abs});
            try respond.msg(res, .ok, text);
            return;
        }
    }

    if (respond.ifUnmodifiedSinceFailed(req, abs)) {
        try respond.err(res, .precondition_failed, "file has been modified");
        return;
    }

    if (req.header("content-length")) |raw_len| {
        if (std.fmt.parseInt(u64, raw_len, 10)) |content_length| {
            if (fsx.volumeStats(app.cfg.dust_path)) |stats| {
                if (content_length > stats.bytes_available) {
                    try respond.err(res, .insufficient_storage, "not enough space");
                    return;
                }
            } else |_| {}
        } else |_| {}
    }

    const content_type = if (req.header("content-type")) |ct| try res.arena.dupe(u8, ct) else null;
    if (std.fs.path.dirname(abs)) |dir| {
        fsx.makePath(dir) catch |e| {
            try respond.err(res, .internal_server_error, @errorName(e));
            return;
        };
    }

    // Write to a sibling first so a full disk does not truncate the live script.
    const tmp = try std.fmt.allocPrint(res.arena, "{s}.maiden-save-{d}", .{ abs, save_seq.fetchAdd(1, .monotonic) });
    var committed = false;
    defer if (!committed) fsx.deleteFile(tmp) catch {};

    const file = fsx.createFile(tmp) catch |e| {
        try respond.err(res, .internal_server_error, @errorName(e));
        return;
    };
    defer fsx.closeFile(file);

    var body_reader = req.reader(body_read_timeout_ms) catch |e| {
        try respond.err(res, .bad_request, @errorName(e));
        return;
    };
    // Use httpz Reader.read directly — its Io.Reader has an empty buffer and
    // discardRemaining/readSliceShort panic or busy-loop on that interface.
    const saved = streamMultipartValue(res.arena, &body_reader, content_type, file) catch |e| switch (e) {
        error.NoMultipart, error.FieldNotFound => {
            try respond.err(res, .bad_request, "http: no such file");
            return;
        },
        else => {
            try respond.err(res, .internal_server_error, @errorName(e));
            return;
        },
    };
    fsx.syncFile(file);
    fsx.rename(tmp, abs) catch |e| {
        try respond.err(res, .internal_server_error, @errorName(e));
        return;
    };
    committed = true;
    fsx.syncParent(abs);

    const filename = if (saved.filename.len > 0) saved.filename else "value";
    const text = try std.fmt.allocPrint(res.arena, "uploaded {s} ({d}) to {s}", .{ filename, saved.bytes, abs });
    var lm_buf: [respond.http_date_len]u8 = undefined;
    if (fsx.statFile(abs)) |st| {
        const last_modified = respond.formatHttpDateFromStat(&lm_buf, st);
        try res.headerOpts("Last-Modified", last_modified, .{ .dupe_value = true });
        try respond.value(res, .ok, .{ .message = text });
    } else |_| {
        try respond.msg(res, .ok, text);
    }
}

/// PATCH /api/v1/dust and /api/v1/dust/* — rename via form field `name`.
pub fn patch(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const name = dustName(res.arena, req.url.path) catch {
        try respond.err(res, .bad_request, "invalid path");
        return;
    };
    const abs = dust.devicePath(res.arena, app.cfg.dust_path, name) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };

    if (!fsx.accessExists(abs)) {
        try respond.err(res, .not_found, "file does not exist");
        return;
    }
    const content_type = if (req.header("content-type")) |ct| try res.arena.dupe(u8, ct) else null;
    const body_bytes = try readBody(req, res.arena, 64 * 1024);
    const new_name = extractFormName(res.arena, body_bytes, content_type) catch {
        try respond.err(res, .bad_request, "missing 'name' key in form");
        return;
    };

    var n = name;
    if (n.len > 0 and n[0] == '/') n = n[1..];
    const parent = std.fs.path.dirname(n) orelse "";
    const rename_rel = if (parent.len > 0)
        try std.fs.path.join(res.arena, &.{ parent, new_name })
    else
        new_name;
    const rename_abs = dust.devicePath(res.arena, app.cfg.dust_path, rename_rel) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };

    fsx.rename(abs, rename_abs) catch |e| {
        try respond.err(res, .internal_server_error, @errorName(e));
        return;
    };
    fsx.syncParent(rename_abs);

    var parts: std.ArrayListUnmanaged([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, rename_rel, '/');
    while (it.next()) |part| {
        if (part.len == 0) continue;
        try parts.append(res.arena, part);
    }
    const url = try dust.resourcePath(res.arena, "/api/v1/dust", parts.items);
    try respond.value(res, .ok, .{ .url = url });
}

const MoveBody = struct {
    sources: []const []const u8 = &.{},
    destination: []const u8 = "",
    overwrite: bool = false,
};

const MoveSource = struct {
    from_url: []const u8,
    rel: []const u8,
    abs: []const u8,
    basename: []const u8,
};

/// POST /api/v1/dust/move — relocate one or more dust entries into a destination directory.
pub fn move(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const body_bytes = try readBody(req, res.arena, 256 * 1024);
    const parsed = std.json.parseFromSlice(MoveBody, res.arena, body_bytes, .{
        .allocate = .alloc_always,
        .ignore_unknown_fields = true,
    }) catch {
        try respond.err(res, .bad_request, "invalid json body");
        return;
    };
    const body = parsed.value;
    if (body.sources.len == 0) {
        try respond.err(res, .bad_request, "missing sources");
        return;
    }
    if (body.destination.len == 0) {
        try respond.err(res, .bad_request, "missing destination");
        return;
    }

    const dest_rel = apiUrlToDustRel(res.arena, body.destination) catch {
        try respond.err(res, .bad_request, "invalid destination");
        return;
    };
    const dest_abs = dust.devicePath(res.arena, app.cfg.dust_path, dest_rel) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid destination");
            return;
        },
        else => return e,
    };
    const dest_st = fsx.statFile(dest_abs) catch {
        try respond.err(res, .not_found, "destination does not exist");
        return;
    };
    if (dest_st.kind != .directory) {
        try respond.err(res, .bad_request, "destination is not a directory");
        return;
    }
    const dest_norm = normalizeRel(dest_rel);

    var resolved: std.ArrayListUnmanaged(MoveSource) = .empty;
    for (body.sources) |source_url| {
        const rel = apiUrlToDustRel(res.arena, source_url) catch {
            try respond.err(res, .bad_request, "invalid source");
            return;
        };
        const norm = normalizeRel(rel);
        if (isProtectedRel(norm)) {
            try respond.err(res, .bad_request, "cannot move protected path");
            return;
        }
        const abs = dust.devicePath(res.arena, app.cfg.dust_path, rel) catch |e| switch (e) {
            error.BadPath => {
                try respond.err(res, .bad_request, "invalid source");
                return;
            },
            else => return e,
        };
        if (!fsx.accessExists(abs)) {
            try respond.err(res, .not_found, "file does not exist");
            return;
        }
        if (pathIsBelowOrEqual(dest_norm, norm)) {
            try respond.err(res, .bad_request, "cannot move a path into itself");
            return;
        }
        const basename = std.fs.path.basename(norm);
        if (basename.len == 0) {
            try respond.err(res, .bad_request, "cannot move protected path");
            return;
        }
        try resolved.append(res.arena, .{
            .from_url = try dustUrlForRel(res.arena, norm),
            .rel = norm,
            .abs = abs,
            .basename = basename,
        });
    }

    // Drop sources nested under another source; the child moves with its parent.
    var kept: std.ArrayListUnmanaged(MoveSource) = .empty;
    for (resolved.items, 0..) |candidate, i| {
        var nested = false;
        for (resolved.items, 0..) |other, j| {
            if (i == j) continue;
            if (std.mem.eql(u8, candidate.rel, other.rel)) continue;
            if (pathIsBelowOrEqual(candidate.rel, other.rel)) {
                nested = true;
                break;
            }
        }
        if (!nested) try kept.append(res.arena, candidate);
    }

    // Drop no-ops (already in the destination) and reject duplicate basenames.
    var to_move: std.ArrayListUnmanaged(MoveSource) = .empty;
    for (kept.items) |candidate| {
        const parent = std.fs.path.dirname(candidate.rel) orelse "";
        if (std.mem.eql(u8, parent, dest_norm)) continue;
        for (to_move.items) |existing| {
            if (std.mem.eql(u8, existing.basename, candidate.basename)) {
                try respond.err(res, .bad_request, "duplicate source basename");
                return;
            }
        }
        try to_move.append(res.arena, candidate);
    }

    var conflicts: std.ArrayListUnmanaged(struct { name: []const u8, url: []const u8 }) = .empty;
    for (to_move.items) |candidate| {
        const target_abs = try std.fs.path.join(res.arena, &.{ dest_abs, candidate.basename });
        if (fsx.accessExists(target_abs)) {
            const target_rel = if (dest_norm.len > 0)
                try std.fs.path.join(res.arena, &.{ dest_norm, candidate.basename })
            else
                candidate.basename;
            try conflicts.append(res.arena, .{
                .name = candidate.basename,
                .url = try dustUrlForRel(res.arena, target_rel),
            });
        }
    }

    if (conflicts.items.len > 0 and !body.overwrite) {
        try respond.value(res, .conflict, .{ .conflicts = conflicts.items });
        return;
    }

    var moves: std.ArrayListUnmanaged(struct { from: []const u8, url: []const u8 }) = .empty;
    for (to_move.items) |candidate| {
        const target_abs = try std.fs.path.join(res.arena, &.{ dest_abs, candidate.basename });
        if (fsx.accessExists(target_abs)) {
            fsx.deleteTree(target_abs) catch |e| {
                try respond.err(res, .internal_server_error, @errorName(e));
                return;
            };
        }
        fsx.rename(candidate.abs, target_abs) catch |e| {
            try respond.err(res, .internal_server_error, @errorName(e));
            return;
        };
        fsx.syncParent(target_abs);
        const target_rel = if (dest_norm.len > 0)
            try std.fs.path.join(res.arena, &.{ dest_norm, candidate.basename })
        else
            try res.arena.dupe(u8, candidate.basename);
        try moves.append(res.arena, .{
            .from = candidate.from_url,
            .url = try dustUrlForRel(res.arena, target_rel),
        });
    }

    try respond.value(res, .ok, .{ .moves = moves.items });
}

/// GET /api/v1/dust/download?url=/api/v1/dust/...&zip=0|1
///
/// `zip=true` archives the resource. `zip=false` sends a single file as-is.
/// Directories always require `zip=true` (a directory cannot be sent raw).
pub fn download(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const qs = try req.query();
    const url = qs.get("url") orelse {
        try respond.err(res, .bad_request, "missing url");
        return;
    };
    const want_zip = parseBoolQuery(qs.get("zip")) catch {
        try respond.err(res, .bad_request, "invalid zip parameter");
        return;
    };
    const rel = apiUrlToDustRel(res.arena, url) catch {
        try respond.err(res, .bad_request, "invalid path");
        return;
    };
    const abs = dust.devicePath(res.arena, app.cfg.dust_path, rel) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };
    const st = fsx.statFile(abs) catch {
        try respond.notFound(req, res, "file does not exist");
        return;
    };

    const norm = normalizeRel(rel);
    const base = if (norm.len == 0) "dust" else std.fs.path.basename(norm);
    const safe_base = stripQuotes(base);

    if (st.kind == .file and !want_zip) {
        const disposition = try std.fmt.allocPrint(res.arena, "attachment; filename=\"{s}\"", .{safe_base});
        try res.headerOpts("Content-Disposition", disposition, .{ .dupe_value = true });
        try static.sendPath(req, res, abs, true);
        return;
    }

    if (st.kind != .file and st.kind != .directory) {
        try respond.err(res, .bad_request, "not a file or directory");
        return;
    }
    if (st.kind == .directory and !want_zip) {
        try respond.err(res, .bad_request, "directory download requires zip=true");
        return;
    }

    const zip_name = try std.fmt.allocPrint(res.arena, "{s}.zip", .{safe_base});
    const disposition = try std.fmt.allocPrint(res.arena, "attachment; filename=\"{s}\"", .{zip_name});

    res.setStatus(.ok);
    res.header("Cache-Control", "no-store");
    res.header("Content-Type", "application/zip");
    try res.headerOpts("Content-Disposition", disposition, .{ .dupe_value = true });

    var chunk_ctx: ChunkCtx = .{ .res = res };
    var zw = zip_stream.Writer.init(app.allocator, &chunk_ctx, chunkWrite);
    defer zw.deinit();

    const zip_err = if (st.kind == .directory)
        streamDirZip(&zw, abs, "")
    else
        streamFileZip(&zw, abs, safe_base);
    zip_err catch |e| {
        log.err("download zip {s}: {s}", .{ abs, @errorName(e) });
        if (!res.chunked) {
            const msg: []const u8 = switch (e) {
                error.ZipMemoryLimit => "archive too large to stream",
                else => @errorName(e),
            };
            try respond.err(res, .internal_server_error, msg);
        }
        return;
    };

    zw.finish() catch |e| {
        log.err("download zip finish {s}: {s}", .{ abs, @errorName(e) });
        return;
    };
}

/// Parse a boolean query value. Missing → false. Accepts 1/0, true/false, yes/no (case-insensitive).
fn parseBoolQuery(raw: ?[]const u8) error{InvalidBool}!bool {
    const v = raw orelse return false;
    if (std.ascii.eqlIgnoreCase(v, "1") or std.ascii.eqlIgnoreCase(v, "true") or std.ascii.eqlIgnoreCase(v, "yes")) {
        return true;
    }
    if (std.ascii.eqlIgnoreCase(v, "0") or std.ascii.eqlIgnoreCase(v, "false") or std.ascii.eqlIgnoreCase(v, "no")) {
        return false;
    }
    return error.InvalidBool;
}

const ChunkCtx = struct {
    res: *httpz.Response,
};

fn chunkWrite(ctx: *anyopaque, bytes: []const u8) anyerror!void {
    const self: *ChunkCtx = @ptrCast(@alignCast(ctx));
    try self.res.chunk(bytes);
}

fn stripQuotes(base: []const u8) []const u8 {
    var name = base;
    while (name.len > 0 and (name[0] == '"' or name[0] == '\'')) name = name[1..];
    while (name.len > 0 and (name[name.len - 1] == '"' or name[name.len - 1] == '\'')) {
        name = name[0 .. name.len - 1];
    }
    if (name.len == 0) return "download";
    return name;
}

fn streamFileZip(zw: *zip_stream.Writer, abs: []const u8, entry_name: []const u8) !void {
    if (!zip_stream.isSafeEntryName(entry_name)) return error.ZipUnsafeName;
    try zw.beginFile(entry_name);
    // On failure, Writer.deinit frees the open entry; finish is not called.

    const file = try fsx.openFile(abs);
    defer fsx.closeFile(file);
    var buf: [zip_chunk_size]u8 = undefined;
    var offset: u64 = 0;
    while (true) {
        const n = file.readPositionalAll(fsx.io, &buf, offset) catch |e| return e;
        if (n == 0) break;
        try zw.write(buf[0..n]);
        offset += n;
    }
    try zw.endEntry();
}

fn streamDirZip(zw: *zip_stream.Writer, abs_dir: []const u8, prefix: []const u8) !void {
    var dir = try fsx.openDirIterate(abs_dir);
    defer fsx.closeDir(dir);

    var names: std.ArrayListUnmanaged([]const u8) = .empty;
    defer {
        for (names.items) |n| zw.allocator.free(n);
        names.deinit(zw.allocator);
    }

    var it = dir.iterate();
    while (try fsx.dirNext(&it)) |entry| {
        // Include dotfiles; skip only `.` and `..`.
        if (std.mem.eql(u8, entry.name, ".") or std.mem.eql(u8, entry.name, "..")) continue;
        // Do not follow symlinks: only regular files and directories.
        if (entry.kind != .file and entry.kind != .directory) continue;
        try names.append(zw.allocator, try zw.allocator.dupe(u8, entry.name));
    }
    std.mem.sort([]const u8, names.items, {}, struct {
        fn less(_: void, a: []const u8, b: []const u8) bool {
            return std.mem.lessThan(u8, a, b);
        }
    }.less);

    var emitted = false;
    for (names.items) |name| {
        const child_abs = try std.fs.path.join(zw.allocator, &.{ abs_dir, name });
        defer zw.allocator.free(child_abs);
        const entry_name = if (prefix.len == 0)
            try zw.allocator.dupe(u8, name)
        else
            try std.fmt.allocPrint(zw.allocator, "{s}/{s}", .{ prefix, name });
        defer zw.allocator.free(entry_name);

        const st = fsx.statFile(child_abs) catch continue;
        if (st.kind == .sym_link) continue;
        if (st.kind == .directory) {
            try streamDirZip(zw, child_abs, entry_name);
            emitted = true;
        } else if (st.kind == .file) {
            if (!zip_stream.isSafeEntryName(entry_name)) continue;
            try streamFileZip(zw, child_abs, entry_name);
            emitted = true;
        }
    }

    if (!emitted and prefix.len > 0) {
        try zw.addDirectory(prefix);
    }
}

/// DELETE /api/v1/dust and /api/v1/dust/*
pub fn delete(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    const name = dustName(res.arena, req.url.path) catch {
        try respond.err(res, .bad_request, "invalid path");
        return;
    };
    const abs = dust.devicePath(res.arena, app.cfg.dust_path, name) catch |e| switch (e) {
        error.BadPath => {
            try respond.err(res, .bad_request, "invalid path");
            return;
        },
        else => return e,
    };

    if (!fsx.accessExists(abs)) {
        try respond.err(res, .not_found, "file does not exist");
        return;
    }
    fsx.deleteTree(abs) catch |e| {
        try respond.err(res, .internal_server_error, @errorName(e));
        return;
    };
    const text = try std.fmt.allocPrint(res.arena, "deleted {s}", .{abs});
    try respond.msg(res, .ok, text);
}

/// Relative dust path from the request URL, percent-decoded once.
fn dustName(allocator: std.mem.Allocator, path: []const u8) error{ InvalidEscape, OutOfMemory }![]const u8 {
    const prefix = "/api/v1/dust";
    const raw = if (path.len > prefix.len) path[prefix.len..] else "";
    if (raw.len == 0) return "";
    return try urlx.percentDecodePath(allocator, raw);
}

/// Decode an absolute dust API url (`/api/v1/dust/...`) to a relative path.
fn apiUrlToDustRel(allocator: std.mem.Allocator, url: []const u8) error{ BadPath, InvalidEscape, OutOfMemory }![]const u8 {
    const prefix = "/api/v1/dust";
    if (!std.mem.startsWith(u8, url, prefix)) return error.BadPath;
    const rest = url[prefix.len..];
    if (rest.len == 0) return "";
    if (rest[0] != '/') return error.BadPath;
    return try urlx.percentDecodePath(allocator, rest);
}

fn normalizeRel(rel: []const u8) []const u8 {
    var n = rel;
    if (n.len > 0 and n[0] == '/') n = n[1..];
    while (n.len > 0 and n[n.len - 1] == '/') n = n[0 .. n.len - 1];
    return n;
}

fn isProtectedRel(norm: []const u8) bool {
    if (norm.len == 0) return true;
    const protected = [_][]const u8{ "code", "audio", "data", "data/sources", "data/catalogs" };
    for (protected) |p| {
        if (std.mem.eql(u8, norm, p)) return true;
    }
    return false;
}

/// True when `path` equals `ancestor` or is strictly under it on a `/` boundary.
fn pathIsBelowOrEqual(path: []const u8, ancestor: []const u8) bool {
    if (std.mem.eql(u8, path, ancestor)) return true;
    if (ancestor.len == 0) return true;
    if (path.len <= ancestor.len) return false;
    return std.mem.startsWith(u8, path, ancestor) and path[ancestor.len] == '/';
}

fn dustUrlForRel(allocator: std.mem.Allocator, norm: []const u8) ![]u8 {
    var parts: std.ArrayListUnmanaged([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, norm, '/');
    while (it.next()) |part| {
        if (part.len == 0) continue;
        try parts.append(allocator, part);
    }
    return try dust.resourcePath(allocator, "/api/v1/dust", parts.items);
}

/// Percent-encode each segment of a decoded relative path under `/api/v1/dust`.
fn dustUrlPrefix(allocator: std.mem.Allocator, relative: []const u8) ![]u8 {
    var parts: std.ArrayListUnmanaged([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, relative, '/');
    while (it.next()) |part| {
        if (part.len == 0) continue;
        try parts.append(allocator, part);
    }
    return try dust.resourcePath(allocator, "/api/v1/dust", parts.items);
}

fn formatDirListing(allocator: std.mem.Allocator, path: []const u8, url: []const u8, entries: []const dust.FileInfo) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(allocator);
    errdefer out.deinit();
    var j: std.json.Stringify = .{ .writer = &out.writer };
    try j.beginObject();
    try j.objectField("path");
    try j.write(path);
    try j.objectField("url");
    try j.write(url);
    try j.objectField("entries");
    try j.beginArray();
    for (entries) |e| {
        try j.beginObject();
        try j.objectField("name");
        try j.write(e.name);
        try j.objectField("url");
        try j.write(e.url);
        if (e.is_dir) {
            try j.objectField("children");
            try j.beginArray();
            try j.endArray();
        }
        try j.endObject();
    }
    try j.endArray();
    try j.endObject();
    return try out.toOwnedSlice();
}

fn readBody(req: *httpz.Request, arena: std.mem.Allocator, limit: usize) ![]const u8 {
    if (req.body()) |b| {
        if (b.len > limit) return error.StreamTooLong;
        return b;
    }
    var r = try req.reader(30_000);
    var out: std.ArrayListUnmanaged(u8) = .empty;
    errdefer out.deinit(arena);
    var chunk: [8192]u8 = undefined;
    while (true) {
        const n = try r.read(&chunk);
        if (n == 0) break;
        if (out.items.len + n > limit) return error.StreamTooLong;
        try out.appendSlice(arena, chunk[0..n]);
    }
    return try out.toOwnedSlice(arena);
}

const SavedPart = struct {
    filename: []const u8,
    bytes: u64,
};

/// Stream the multipart part named "value" onto `file`. The request body is not buffered.
fn streamMultipartValue(allocator: std.mem.Allocator, reader: *httpz.Request.Reader, content_type: ?[]const u8, file: std.Io.File) !SavedPart {
    const ct = content_type orelse return error.NoMultipart;
    const boundary = multipartBoundary(ct) orelse return error.NoMultipart;
    var marker_buf: [208]u8 = undefined;
    const marker = std.fmt.bufPrint(&marker_buf, "--{s}", .{boundary}) catch return error.NoMultipart;
    var delim_buf: [212]u8 = undefined;
    const delim = std.fmt.bufPrint(&delim_buf, "\r\n{s}", .{marker}) catch return error.NoMultipart;

    var scan = MultipartScan{ .reader = reader };
    defer drainHttpzReader(reader);

    try scan.consumeThrough(marker);
    while (true) {
        if (std.mem.startsWith(u8, scan.buffered(), "--")) {
            scan.consume(2);
            return error.FieldNotFound;
        }
        const headers = try scan.readUntil(allocator, "\r\n\r\n", 8192);
        defer allocator.free(headers);
        const is_value = std.mem.indexOf(u8, headers, "name=\"value\"") != null;
        if (!is_value) {
            try scan.consumeThrough(delim);
            continue;
        }
        const filename = try allocator.dupe(u8, filenameFromHeaders(headers));
        var out_buf: [8192]u8 = undefined;
        var out = file.writer(fsx.io, &out_buf);
        const bytes = try scan.writeUntil(&out, delim);
        try flushFileWriter(&out);
        return .{ .filename = filename, .bytes = bytes };
    }
}

fn drainHttpzReader(reader: *httpz.Request.Reader) void {
    var buf: [4096]u8 = undefined;
    while (true) {
        const n = reader.read(&buf) catch break;
        if (n == 0) break;
    }
}

fn multipartBoundary(ct: []const u8) ?[]const u8 {
    const key = "boundary=";
    const at = std.mem.indexOf(u8, ct, key) orelse return null;
    var boundary = ct[at + key.len ..];
    if (std.mem.indexOfAny(u8, boundary, "; \t")) |end| boundary = boundary[0..end];
    if (boundary.len >= 2 and boundary[0] == '"') {
        boundary = boundary[1..];
        if (std.mem.indexOfScalar(u8, boundary, '"')) |end| boundary = boundary[0..end];
    }
    if (boundary.len == 0 or boundary.len > 200) return null;
    return boundary;
}

const MultipartScan = struct {
    reader: *httpz.Request.Reader,
    buf: [16384]u8 = undefined,
    start: usize = 0,
    end: usize = 0,

    fn buffered(self: *MultipartScan) []u8 {
        return self.buf[self.start..self.end];
    }

    fn consume(self: *MultipartScan, n: usize) void {
        self.start += n;
    }

    fn fill(self: *MultipartScan) !bool {
        if (self.start > 0) {
            const kept = self.end - self.start;
            std.mem.copyForwards(u8, self.buf[0..kept], self.buf[self.start..self.end]);
            self.start = 0;
            self.end = kept;
        }
        if (self.end == self.buf.len) return false;
        const n = self.reader.read(self.buf[self.end..]) catch return error.ReadFailed;
        if (n == 0) return false;
        self.end += n;
        return true;
    }

    fn consumeThrough(self: *MultipartScan, needle: []const u8) !void {
        while (true) {
            if (std.mem.indexOf(u8, self.buffered(), needle)) |i| {
                self.consume(i + needle.len);
                return;
            }
            const view = self.buffered();
            if (view.len >= needle.len) self.consume(view.len - (needle.len - 1));
            if (!try self.fill()) return error.FieldNotFound;
        }
    }

    fn readUntil(self: *MultipartScan, allocator: std.mem.Allocator, needle: []const u8, max: usize) ![]u8 {
        var acc: std.ArrayListUnmanaged(u8) = .empty;
        errdefer acc.deinit(allocator);
        while (true) {
            if (std.mem.indexOf(u8, self.buffered(), needle)) |i| {
                try acc.appendSlice(allocator, self.buffered()[0..i]);
                self.consume(i + needle.len);
                return try acc.toOwnedSlice(allocator);
            }
            const view = self.buffered();
            if (view.len >= needle.len) {
                const flush = view.len - (needle.len - 1);
                if (acc.items.len + flush > max) return error.NoMultipart;
                try acc.appendSlice(allocator, view[0..flush]);
                self.consume(flush);
            }
            if (!try self.fill()) return error.FieldNotFound;
        }
    }

    fn writeUntil(self: *MultipartScan, out: *std.Io.File.Writer, needle: []const u8) !u64 {
        var total: u64 = 0;
        while (true) {
            if (std.mem.indexOf(u8, self.buffered(), needle)) |i| {
                const chunk = self.buffered()[0..i];
                try writeFileChunk(out, chunk);
                total += chunk.len;
                self.consume(i + needle.len);
                return total;
            }
            const view = self.buffered();
            if (view.len >= needle.len) {
                const flush = view.len - (needle.len - 1);
                try writeFileChunk(out, view[0..flush]);
                total += flush;
                self.consume(flush);
            }
            if (!try self.fill()) return error.FieldNotFound;
        }
    }
};

fn writeFileChunk(out: *std.Io.File.Writer, data: []const u8) !void {
    out.interface.writeAll(data) catch |e| switch (e) {
        error.WriteFailed => {
            if (out.write_file_err) |file_err| return file_err;
            if (out.err) |file_err| return file_err;
            return e;
        },
    };
}

fn flushFileWriter(out: *std.Io.File.Writer) !void {
    out.interface.flush() catch |e| switch (e) {
        error.WriteFailed => {
            if (out.write_file_err) |file_err| return file_err;
            if (out.err) |file_err| return file_err;
            return e;
        },
    };
}

const Part = struct {
    data: []const u8,
    filename: []const u8,
};

fn extractMultipartField(body: []const u8, content_type: ?[]const u8, field: []const u8) !Part {
    const ct = content_type orelse return error.NoMultipart;
    const bkey = "boundary=";
    const bpos = std.mem.indexOf(u8, ct, bkey) orelse return error.NoMultipart;
    var boundary = ct[bpos + bkey.len ..];
    if (std.mem.indexOfAny(u8, boundary, "; \t")) |end| boundary = boundary[0..end];
    if (boundary.len >= 2 and boundary[0] == '"') {
        boundary = boundary[1..];
        if (std.mem.indexOfScalar(u8, boundary, '"')) |e| boundary = boundary[0..e];
    }

    var marker_buf: [128]u8 = undefined;
    const marker = std.fmt.bufPrint(&marker_buf, "--{s}", .{boundary}) catch return error.NoMultipart;
    var name_buf: [160]u8 = undefined;
    const disp = std.fmt.bufPrint(&name_buf, "name=\"{s}\"", .{field}) catch return error.FieldNotFound;

    var rest = body;
    while (std.mem.indexOf(u8, rest, marker)) |idx| {
        rest = rest[idx + marker.len ..];
        if (std.mem.startsWith(u8, rest, "--")) break;
        if (std.mem.startsWith(u8, rest, "\r\n")) rest = rest[2..];

        const header_end = std.mem.indexOf(u8, rest, "\r\n\r\n") orelse break;
        const headers = rest[0..header_end];
        const after = rest[header_end + 4 ..];

        if (std.mem.indexOf(u8, headers, disp) != null) {
            const next = std.mem.indexOf(u8, after, marker) orelse after.len;
            var data = after[0..next];
            if (std.mem.endsWith(u8, data, "\r\n")) data = data[0 .. data.len - 2];
            return .{ .data = data, .filename = filenameFromHeaders(headers) };
        }
        rest = after;
    }
    return error.FieldNotFound;
}

fn filenameFromHeaders(headers: []const u8) []const u8 {
    const key = "filename=\"";
    const i = std.mem.indexOf(u8, headers, key) orelse return "";
    const rest = headers[i + key.len ..];
    const end = std.mem.indexOfScalar(u8, rest, '"') orelse return "";
    return rest[0..end];
}

fn extractFormName(allocator: std.mem.Allocator, body: []const u8, content_type: ?[]const u8) ![]const u8 {
    if (content_type) |ct| {
        if (std.mem.indexOf(u8, ct, "multipart/") != null) {
            return (try extractMultipartField(body, ct, "name")).data;
        }
    }
    if (std.mem.indexOf(u8, body, "name=")) |i| {
        var v = body[i + 5 ..];
        if (std.mem.indexOfScalar(u8, v, '&')) |e| v = v[0..e];
        return urlx.percentDecode(allocator, v);
    }
    return error.MissingName;
}
