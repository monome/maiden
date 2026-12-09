const std = @import("std");
const httpz = @import("httpz");
const config = @import("../common/config.zig");
const fsx = @import("../common/fsx.zig");
const respond = @import("respond.zig");
const server = @import("server.zig");

const App = server.App;
const Io = std.Io;
const log = std.log.scoped(.server);

/// Responses at or below this size are copied into the request arena.
/// Larger bodies are streamed with Content-Length using a buffer of the
/// same size so resident memory stays bounded on norns.
const transfer_buffer_size: usize = 64 * 1024;

/// Inclusive byte range within a resource of `total` bytes.
const ByteRange = struct {
    start: u64,
    end: u64, // inclusive
};

/// GET / → 302 /maiden/
pub fn redirectRoot(_: *App, _: *httpz.Request, res: *httpz.Response) !void {
    res.setStatus(.found);
    res.header("Location", "/maiden/");
}

/// GET /maiden (no trailing slash) → 302 /maiden/; otherwise serve web_path.
pub fn maiden(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    if (std.mem.eql(u8, req.url.path, "/maiden")) {
        res.setStatus(.found);
        res.header("Location", "/maiden/");
        return;
    }
    try serveStatic(app, req, res, app.cfg.web_path, "/maiden");
}

/// GET /doc/* → serve doc_path.
pub fn doc(app: *App, req: *httpz.Request, res: *httpz.Response) !void {
    try serveStatic(app, req, res, app.cfg.doc_path, "/doc");
}

fn serveStatic(app: *App, req: *httpz.Request, res: *httpz.Response, root: []const u8, prefix: []const u8) !void {
    _ = app;
    const path = req.url.path;
    var rel = path[prefix.len..];
    if (rel.len > 0 and rel[0] == '/') rel = rel[1..];
    if (rel.len == 0) rel = "index.html";
    rel = fsx.relativeInside(rel) catch {
        try respond.notFound(req, res, "not found");
        return;
    };
    if (rel.len == 0) rel = "index.html";

    const is_hashed = std.mem.eql(u8, prefix, "/maiden") and
        (std.mem.eql(u8, rel, "assets") or std.mem.startsWith(u8, rel, "assets/"));
    const write_cache_headers: respond.WriteCacheHeaders = if (is_hashed)
        respond.cacheHeadersHashed
    else
        respond.cacheHeadersRevalidated;

    const full = try std.fs.path.join(res.arena, &.{ root, rel });
    if (fsx.statFile(full)) |st| {
        if (st.kind == .directory) {
            const index = try std.fs.path.join(res.arena, &.{ full, "index.html" });
            try sendPath(req, res, index, false, write_cache_headers);
            return;
        }
    } else |_| {}
    try sendPath(req, res, full, false, write_cache_headers);
}

fn etagMatches(header_val: []const u8, etag: []const u8) bool {
    var it = std.mem.splitScalar(u8, header_val, ',');
    while (it.next()) |part| {
        const trimmed = std.mem.trim(u8, part, " \t");
        if (std.mem.eql(u8, trimmed, "*") or std.mem.eql(u8, trimmed, etag)) {
            return true;
        }
    }
    return false;
}

/// True when `Accept-Encoding` advertises `gzip` with a non-zero q-value (quality value).
fn acceptsGzip(header_val: ?[]const u8) bool {
    const raw = header_val orelse return false;
    var parts = std.mem.splitScalar(u8, raw, ',');
    while (parts.next()) |part| {
        var params = std.mem.splitScalar(u8, part, ';');
        const coding = std.mem.trim(u8, params.next() orelse continue, " \t");
        if (!std.ascii.eqlIgnoreCase(coding, "gzip")) continue;
        while (params.next()) |param| {
            const trimmed = std.mem.trim(u8, param, " \t");
            const eq = std.mem.indexOfScalar(u8, trimmed, '=') orelse continue;
            const k = std.mem.trim(u8, trimmed[0..eq], " \t");
            if (!std.ascii.eqlIgnoreCase(k, "q")) continue;
            const v = std.mem.trim(u8, trimmed[eq + 1 ..], " \t");
            const q = std.fmt.parseFloat(f64, v) catch return false;
            return q > 0.0;
        }
        return true;
    }
    return false;
}

const GzipSidecar = struct {
    file: std.Io.File,
    size: u64,
};

fn openGzipSidecar(arena: std.mem.Allocator, path: []const u8) ?GzipSidecar {
    const gz_path = std.fmt.allocPrint(arena, "{s}.gz", .{path}) catch return null;
    const gz_file = fsx.openFile(gz_path) catch return null;
    const gz_st = gz_file.stat(fsx.io) catch {
        fsx.closeFile(gz_file);
        return null;
    };
    if (gz_st.kind != .file or gz_st.size == 0) {
        fsx.closeFile(gz_file);
        return null;
    }
    return .{ .file = gz_file, .size = gz_st.size };
}

/// Send a filesystem path as the response body (or headers-only for HEAD).
/// Supports a single `Range: bytes=` request so media elements can seek.
pub fn sendPath(
    req: *httpz.Request,
    res: *httpz.Response,
    path: []const u8,
    sniff: bool,
    write_cache_headers: respond.WriteCacheHeaders,
) !void {
    const file = fsx.openFile(path) catch {
        try respond.notFound(req, res, "not found");
        return;
    };
    defer fsx.closeFile(file);

    const st = try file.stat(fsx.io);
    const ctype = contentType(file, path, sniff);

    res.header("Content-Type", ctype);
    try write_cache_headers(res, req.url.path, file, st);

    const is_cacheable = write_cache_headers != respond.cacheHeadersDust;
    const range_header = req.header("range");

    const sidecar: ?GzipSidecar = if (is_cacheable) openGzipSidecar(res.arena, path) else null;
    defer if (sidecar) |s| fsx.closeFile(s.file);

    if (sidecar != null) {
        res.header("Vary", "Accept-Encoding");
    }

    if (is_cacheable and range_header == null) {
        const matched = if (req.header("if-none-match")) |inm| blk: {
            const etag = res.headers.get("ETag") orelse break :blk false;
            break :blk etagMatches(inm, etag);
        } else if (req.header("if-modified-since")) |ims| blk: {
            const since = respond.parseHttpDate(ims) orelse break :blk false;
            break :blk st.mtime.toSeconds() <= since;
        } else false;

        if (matched) {
            res.setStatus(.not_modified);
            res.body = "";
            return;
        }
    }

    if (sidecar) |s| {
        if (range_header == null and acceptsGzip(req.header("accept-encoding"))) {
            res.header("Content-Encoding", "gzip");
            res.setStatus(.ok);

            if (req.method == .HEAD) {
                const len = try std.fmt.allocPrint(res.arena, "{d}", .{s.size});
                res.header("Content-Length", len);
                return;
            }

            if (s.size <= transfer_buffer_size) {
                const data = try res.arena.alloc(u8, @intCast(s.size));
                const n = s.file.readPositionalAll(fsx.io, data, 0) catch 0;
                res.body = data[0..n];
                return;
            }

            try streamFileBody(res, s.file, 0, s.size);
            return;
        }
    }

    res.header("Accept-Ranges", "bytes");

    const range_result = parseBytesRange(range_header, st.size);
    const range: ?ByteRange = switch (range_result) {
        .none => null,
        .one => |r| r,
        .unsatisfiable => {
            res.setStatus(.range_not_satisfiable);
            const cr = try std.fmt.allocPrint(res.arena, "bytes */{d}", .{st.size});
            res.header("Content-Range", cr);
            // Empty body; httpz will emit Content-Length: 0.
            return;
        },
    };

    if (range) |r| {
        res.setStatus(.partial_content);
        const cr = try std.fmt.allocPrint(res.arena, "bytes {d}-{d}/{d}", .{ r.start, r.end, st.size });
        res.header("Content-Range", cr);
    } else {
        res.setStatus(.ok);
    }

    const start: u64 = if (range) |r| r.start else 0;
    const end: u64 = if (range) |r| r.end else if (st.size == 0) 0 else st.size - 1;
    const length: u64 = if (st.size == 0) 0 else end - start + 1;

    if (req.method == .HEAD) {
        const len = try std.fmt.allocPrint(res.arena, "{d}", .{length});
        res.header("Content-Length", len);
        return;
    }

    if (length == 0) {
        res.body = "";
        return;
    }

    // Prefer Content-Length over Transfer-Encoding: chunked so media elements
    // can seek. Keep the arena allocation small; stream anything larger.
    if (length <= transfer_buffer_size) {
        const data = try res.arena.alloc(u8, @intCast(length));
        const n = file.readPositionalAll(fsx.io, data, start) catch 0;
        res.body = data[0..n];
        return;
    }

    try streamFileBody(res, file, start, length);
}

/// Write response headers with Content-Length, then copy `length` bytes from
/// `file` starting at `start` using a fixed stack buffer.
fn streamFileBody(res: *httpz.Response, file: std.Io.File, start: u64, length: u64) !void {
    const len = try std.fmt.allocPrint(res.arena, "{d}", .{length});
    res.header("Content-Length", len);

    // Empty body + Content-Length header → prepareHeader ends headers without
    // chunked encoding. Mark written so httpz does not send a second response.
    try res.writeHeader();
    res.written = true;

    var offset = start;
    var remaining = length;
    var buf: [transfer_buffer_size]u8 = undefined;
    while (remaining > 0) {
        const want: usize = @intCast(@min(remaining, buf.len));
        const n = file.readPositionalAll(fsx.io, buf[0..want], offset) catch 0;
        if (n == 0) break;
        res.conn.writeAll(buf[0..n]) catch |err| switch (err) {
            // Client hung up mid-body. Response is already committed.
            error.BrokenPipe, error.ConnectionResetByPeer => {
                log.err("stream body: {s}", .{@errorName(err)});
                res.conn.handover = .close;
                return;
            },
            else => return err,
        };
        offset += n;
        remaining -= n;
    }
}

const RangeParse = union(enum) {
    none,
    one: ByteRange,
    unsatisfiable,
};

/// Parse `Range: bytes=...` for a single contiguous range. Multiple ranges and
/// non-bytes units are ignored (full response).
fn parseBytesRange(header: ?[]const u8, total: u64) RangeParse {
    const raw = header orelse return .none;
    if (!std.mem.startsWith(u8, raw, "bytes=")) return .none;
    const spec = raw["bytes=".len..];
    if (std.mem.indexOfScalar(u8, spec, ',') != null) return .none; // multi-range unsupported

    const dash = std.mem.indexOfScalar(u8, spec, '-') orelse return .none;
    const start_s = spec[0..dash];
    const end_s = spec[dash + 1 ..];

    if (total == 0) {
        if (start_s.len == 0) return .unsatisfiable;
        return .unsatisfiable;
    }

    if (start_s.len == 0) {
        // suffix: bytes=-N → last N bytes
        const suffix = std.fmt.parseInt(u64, end_s, 10) catch return .none;
        if (suffix == 0) return .unsatisfiable;
        const n = @min(suffix, total);
        return .{ .one = .{ .start = total - n, .end = total - 1 } };
    }

    const start = std.fmt.parseInt(u64, start_s, 10) catch return .none;
    if (start >= total) return .unsatisfiable;

    const end = if (end_s.len == 0)
        total - 1
    else blk: {
        const e = std.fmt.parseInt(u64, end_s, 10) catch return .none;
        break :blk @min(e, total - 1);
    };
    if (end < start) return .unsatisfiable;
    return .{ .one = .{ .start = start, .end = end } };
}

fn contentType(file: std.Io.File, path: []const u8, sniff: bool) []const u8 {
    if (extType(path)) |t| return t;
    if (!sniff) return "application/octet-stream";
    var buf: [512]u8 = undefined;
    const n = file.readPositionalAll(fsx.io, &buf, 0) catch 0;
    if (looksLikeText(buf[0..n])) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

/// True when `path` ends with `ext` (including the leading `.`), ignoring case.
fn hasExt(path: []const u8, ext: []const u8) bool {
    return path.len >= ext.len and std.ascii.eqlIgnoreCase(path[path.len - ext.len ..], ext);
}

/// MIME type from file extension, or null when unknown.
pub fn extType(path: []const u8) ?[]const u8 {
    if (hasExt(path, ".html")) return "text/html; charset=utf-8";
    if (hasExt(path, ".js")) return "application/javascript";
    if (hasExt(path, ".css")) return "text/css";
    if (hasExt(path, ".json")) return "application/json";
    if (hasExt(path, ".png")) return "image/png";
    if (hasExt(path, ".jpg") or hasExt(path, ".jpeg")) return "image/jpeg";
    if (hasExt(path, ".gif")) return "image/gif";
    if (hasExt(path, ".svg")) return "image/svg+xml";
    if (hasExt(path, ".ico")) return "image/x-icon";
    if (hasExt(path, ".woff")) return "font/woff";
    if (hasExt(path, ".woff2")) return "font/woff2";
    if (hasExt(path, ".map")) return "application/json";
    if (hasExt(path, ".txt")) return "text/plain; charset=utf-8";
    if (hasExt(path, ".wasm")) return "application/wasm";
    if (hasExt(path, ".sc") or hasExt(path, ".scd")) return "text/plain; charset=utf-8";
    if (hasExt(path, ".lua") or
        hasExt(path, ".md") or
        hasExt(path, ".csv") or
        hasExt(path, ".yml") or
        hasExt(path, ".yaml") or
        hasExt(path, ".toml") or
        hasExt(path, ".xml"))
    {
        return "text/plain; charset=utf-8";
    }
    if (hasExt(path, ".wav")) return "audio/wav";
    if (hasExt(path, ".mp3")) return "audio/mpeg";
    if (hasExt(path, ".ogg")) return "audio/ogg";
    if (hasExt(path, ".aif") or hasExt(path, ".aiff")) return "audio/aiff";
    return null;
}

fn looksLikeText(data: []const u8) bool {
    if (data.len == 0) return true;
    for (data) |c| {
        if (c == 0) return false;
        if (c < 0x09) return false;
        if (c > 0x0d and c < 0x20 and c != 0x1b) return false;
    }
    return true;
}

test "parseBytesRange open end" {
    const r = parseBytesRange("bytes=0-1", 100);
    try std.testing.expectEqual(RangeParse{ .one = .{ .start = 0, .end = 1 } }, r);
}

test "parseBytesRange to end" {
    const r = parseBytesRange("bytes=10-", 100);
    try std.testing.expectEqual(RangeParse{ .one = .{ .start = 10, .end = 99 } }, r);
}

test "parseBytesRange suffix" {
    const r = parseBytesRange("bytes=-20", 100);
    try std.testing.expectEqual(RangeParse{ .one = .{ .start = 80, .end = 99 } }, r);
}

test "parseBytesRange unsatisfiable" {
    const r = parseBytesRange("bytes=100-", 100);
    try std.testing.expect(r == .unsatisfiable);
}

test "parseBytesRange absent" {
    try std.testing.expect(parseBytesRange(null, 100) == .none);
}

test "extType audio case and aif variants" {
    try std.testing.expectEqualStrings("audio/wav", extType("hit.wav").?);
    try std.testing.expectEqualStrings("audio/wav", extType("hit.WAV").?);
    try std.testing.expectEqualStrings("audio/aiff", extType("tone.aif").?);
    try std.testing.expectEqualStrings("audio/aiff", extType("tone.AIF").?);
    try std.testing.expectEqualStrings("audio/aiff", extType("tone.aiff").?);
    try std.testing.expectEqualStrings("audio/aiff", extType("tone.AIFF").?);
    try std.testing.expectEqualStrings("text/plain; charset=utf-8", extType("script.LUA").?);
}

/// Read from `stream` until `\r\n\r\n` and at least `extra_body` bytes after it.
fn readHeadersAndBodyPrefix(io: Io, stream: Io.net.Stream, buf: []u8, extra_body: usize) !usize {
    var got: usize = 0;
    while (true) {
        if (got == buf.len) return error.ResponseTooLarge;
        var part = [_][]u8{buf[got..]};
        const n = try stream.read(io, &part);
        if (n == 0) return error.UnexpectedEof;
        got += n;
        if (std.mem.indexOf(u8, buf[0..got], "\r\n\r\n")) |idx| {
            const need = idx + 4 + extra_body;
            while (got < need) {
                if (got == buf.len) return error.ResponseTooLarge;
                var more = [_][]u8{buf[got..]};
                const m = try stream.read(io, &more);
                if (m == 0) return error.UnexpectedEof;
                got += m;
            }
            return got;
        }
    }
}

test "streamed file survives mid-body client disconnect" {
    const io = std.testing.io;
    const gpa = std.testing.allocator;
    fsx.setIo(io);

    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();

    // Larger than transfer_buffer_size so sendPath uses streamFileBody.
    const big_size = 512 * 1024;
    const big = try gpa.alloc(u8, big_size);
    defer gpa.free(big);
    @memset(big, 0xab);
    try tmp.dir.writeFile(io, .{ .sub_path = "big.bin", .data = big });
    try tmp.dir.writeFile(io, .{ .sub_path = "small.txt", .data = "ok\n" });
    try tmp.dir.createDirPath(io, "assets");
    const asset_raw = "console.log(1);\n";
    const asset_gz = "\x1f\x8b\x08\x00fakegz";
    try tmp.dir.writeFile(io, .{ .sub_path = "assets/editor.api-BCmjBguA.js", .data = asset_raw });
    try tmp.dir.writeFile(io, .{ .sub_path = "assets/editor.api-BCmjBguA.js.gz", .data = asset_gz });

    const web_path = try std.fmt.allocPrint(gpa, ".zig-cache/tmp/{s}", .{tmp.sub_path});
    defer gpa.free(web_path);

    var cfg: config.Config = .{
        .allocator = gpa,
        .web_path = try gpa.dupe(u8, web_path),
        .dust_path = try gpa.dupe(u8, web_path),
        .doc_path = try gpa.dupe(u8, web_path),
    };
    defer cfg.deinit();

    var app: App = .{
        .allocator = gpa,
        .io = io,
        .cfg = &cfg,
        .version = "test",
        .cache = .{ .allocator = gpa },
    };
    defer app.deinit();

    var listen_addr: Io.net.IpAddress = .{ .ip4 = .loopback(0) };
    var listener = try listen_addr.listen(io, .{});
    defer listener.socket.close(io);
    const port = listener.socket.address.getPort();

    var http_server = try httpz.Server(*App).init(io, gpa, .{
        .address = .localhost(port),
        .listen_fd = listener.socket.handle,
        .workers = .{ .count = 1, .max_conn = 8, .min_conn = 1 },
        .thread_pool = .{ .count = 2 },
    }, &app);
    defer http_server.deinit();

    const date_mw = try http_server.middleware(respond.DateHeader, .{ .io = io });
    var router = try http_server.router(.{});
    router.middlewares = &.{date_mw};
    router.get("/maiden/*", maiden, .{});

    const listen_thread = try http_server.listenInNewThread();
    defer {
        http_server.stop();
        listen_thread.join();
    }

    // Slow client: shrink the receive window so streamFileBody blocks in writeAll,
    // then hang up mid-body. Without the fix this aborts the process.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });

        var rcvbuf: c_int = 4096;
        try std.posix.setsockopt(
            stream.socket.handle,
            std.posix.SOL.SOCKET,
            std.posix.SO.RCVBUF,
            std.mem.asBytes(&rcvbuf),
        );

        var wbuf: [128]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll("GET /maiden/big.bin HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        try writer.interface.flush();

        var resp: [16 * 1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 1);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));

        // Give the server time to block on a full window, then disconnect.
        try io.sleep(.fromMilliseconds(50), .awake);
        stream.close(io);
    }

    // Worker must still be alive and able to serve another request.
    var small_etag_buf: [64]u8 = undefined;
    var small_etag: []const u8 = "";
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [128]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll("GET /maiden/small.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 3);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Cache-Control: public, no-cache\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Cache-Control: no-store") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Last-Modified: ") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Date: ") != null);
        const etag_prefix = "ETag: ";
        const etag_start = std.mem.indexOf(u8, headers, etag_prefix).? + etag_prefix.len;
        const etag_end = std.mem.indexOfPos(u8, headers, etag_start, "\r\n").?;
        const etag_slice = headers[etag_start..etag_end];
        @memcpy(small_etag_buf[0..etag_slice.len], etag_slice);
        small_etag = small_etag_buf[0..etag_slice.len];
        try std.testing.expectEqualStrings("ok\n", resp[header_end..][0..3]);
    }

    // Conditional GET with matching ETag returns 304.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.print(
            "GET /maiden/small.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nIf-None-Match: {s}\r\nConnection: close\r\n\r\n",
            .{small_etag},
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 0);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 304"));
    }

    // Versioned asset under /maiden/assets gets immutable Cache-Control and filename hash ETag.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll("GET /maiden/assets/editor.api-BCmjBguA.js HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, asset_raw.len);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Cache-Control: public, max-age=31536000, immutable\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "ETag: \"BCmjBguA\"\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Last-Modified: ") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Date: ") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Encoding:") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Accept-Ranges: bytes\r\n") != null);
        try std.testing.expectEqualStrings(asset_raw, resp[header_end..][0..asset_raw.len]);
    }

    // Accept-Encoding: gzip serves the .gz sidecar without Accept-Ranges.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll(
            "GET /maiden/assets/editor.api-BCmjBguA.js HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: br, gzip\r\nConnection: close\r\n\r\n",
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, asset_gz.len);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Encoding: gzip\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Vary: Accept-Encoding\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Type: application/javascript\r\n") != null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Accept-Ranges:") == null);
        try std.testing.expectEqualStrings(asset_gz, resp[header_end..][0..asset_gz.len]);
    }

    // Range request falls back to uncompressed 206 even when client accepts gzip and sidecar exists.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll(
            "GET /maiden/assets/editor.api-BCmjBguA.js HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\nRange: bytes=0-3\r\nConnection: close\r\n\r\n",
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 4);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 206"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Encoding:") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Accept-Ranges: bytes\r\n") != null);
        try std.testing.expectEqualStrings("cons", resp[header_end..][0..4]);
    }

    // Accept-Encoding: gzip;q=0 returns the original uncompressed body.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll(
            "GET /maiden/assets/editor.api-BCmjBguA.js HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip;q=0\r\nConnection: close\r\n\r\n",
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, asset_raw.len);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Encoding:") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Accept-Ranges: bytes\r\n") != null);
        try std.testing.expectEqualStrings(asset_raw, resp[header_end..][0..asset_raw.len]);
    }

    // Conditional 304 on an asset with a sidecar still emits Vary: Accept-Encoding.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll(
            "GET /maiden/assets/editor.api-BCmjBguA.js HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\nIf-None-Match: \"BCmjBguA\"\r\nConnection: close\r\n\r\n",
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 0);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 304"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Vary: Accept-Encoding\r\n") != null);
    }

    // Missing sidecar with Accept-Encoding: gzip returns the original body without Content-Encoding or Vary.
    {
        const addr: Io.net.IpAddress = .{ .ip4 = .loopback(port) };
        const stream = try addr.connect(io, .{ .mode = .stream });
        defer stream.close(io);

        var wbuf: [256]u8 = undefined;
        var writer = stream.writer(io, &wbuf);
        try writer.interface.writeAll(
            "GET /maiden/small.txt HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n",
        );
        try writer.interface.flush();

        var resp: [1024]u8 = undefined;
        const n = try readHeadersAndBodyPrefix(io, stream, &resp, 3);
        try std.testing.expect(std.mem.startsWith(u8, resp[0..n], "HTTP/1.1 200"));
        const header_end = std.mem.indexOf(u8, resp[0..n], "\r\n\r\n").? + 4;
        const headers = resp[0..header_end];
        try std.testing.expect(std.mem.indexOf(u8, headers, "Content-Encoding:") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Vary:") == null);
        try std.testing.expect(std.mem.indexOf(u8, headers, "Accept-Ranges: bytes\r\n") != null);
        try std.testing.expectEqualStrings("ok\n", resp[header_end..][0..3]);
    }
}

test "acceptsGzip parses Accept-Encoding tokens and q-values" {
    try std.testing.expect(!acceptsGzip(null));
    try std.testing.expect(acceptsGzip("gzip"));
    try std.testing.expect(acceptsGzip("deflate, br, gzip"));
    try std.testing.expect(acceptsGzip("br, gzip;q=0.5"));
    try std.testing.expect(!acceptsGzip("gzip;q=0"));
    try std.testing.expect(!acceptsGzip("gzip; q=0.000"));
    try std.testing.expect(!acceptsGzip("deflate, br"));
}

test "hashedEtag extracts Vite filename hash" {
    const gpa = std.testing.allocator;
    const e1 = try respond.hashedEtag(gpa, "/maiden/assets/editor.api-BCmjBguA.js");
    defer gpa.free(e1);
    try std.testing.expectEqualStrings("\"BCmjBguA\"", e1);

    const e2 = try respond.hashedEtag(gpa, "/maiden/assets/codicon-DCmgc-ay.ttf");
    defer gpa.free(e2);
    try std.testing.expectEqualStrings("\"DCmgc-ay\"", e2);

    const e3 = try respond.hashedEtag(gpa, "/maiden/assets/plain.js");
    defer gpa.free(e3);
    try std.testing.expectEqualStrings("\"plain.js\"", e3);
}
