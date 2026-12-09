const std = @import("std");
const http = std.http;
const httpz = @import("httpz");
const fsx = @import("../common/fsx.zig");
const jsonx = @import("../common/jsonx.zig");

/// Canonial HTTP date example from RFCs, here just to establish length.
pub const http_date_len = "Sun, 06 Nov 1994 08:49:37 GMT".len;

/// Day and month names for HTTP dates per RFCs, not locale-specific.
const weekday_names = [_][]const u8{ "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
const month_names = [_][]const u8{ "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };

/// Signature for functions that write cache-related response headers for a file.
pub const WriteCacheHeaders = *const fn (
    res: *httpz.Response,
    url_path: []const u8,
    file: std.Io.File,
    stat: std.Io.File.Stat,
) anyerror!void;

fn writeLastModified(res: *httpz.Response, mtime_secs: i64) !void {
    var lm_buf: [http_date_len]u8 = undefined;
    const last_modified = formatHttpDate(&lm_buf, mtime_secs);
    try res.headerOpts("Last-Modified", last_modified, .{ .dupe_value = true });
}

/// Derive a quoted ETag from a Vite content-hashed asset path.
/// Vite appends `-<8 chars>` before the extension (e.g. `editor.api-BCmjBguA.js` → `"BCmjBguA"`).
/// Falls back to quoting the basename if the filename does not match.
pub fn hashedEtag(arena: std.mem.Allocator, url_path: []const u8) ![]const u8 {
    const base = std.fs.path.basename(url_path);
    const stem = if (std.mem.lastIndexOfScalar(u8, base, '.')) |dot|
        if (dot > 0) base[0..dot] else base
    else
        base;
    if (stem.len >= 9 and stem[stem.len - 9] == '-') {
        return std.fmt.allocPrint(arena, "\"{s}\"", .{stem[stem.len - 8 ..]});
    }
    return std.fmt.allocPrint(arena, "\"{s}\"", .{base});
}

/// Cache headers for versioned, content-hashed static assets (`/maiden/assets/*`).
pub fn cacheHeadersHashed(
    res: *httpz.Response,
    url_path: []const u8,
    _: std.Io.File,
    stat: std.Io.File.Stat,
) anyerror!void {
    res.header("Cache-Control", "public, max-age=31536000, immutable");
    const etag = try hashedEtag(res.arena, url_path);
    res.header("ETag", etag);
    try writeLastModified(res, stat.mtime.toSeconds());
}

/// Cache headers for unversioned static assets (`/maiden/*`, `/doc/*`).
pub fn cacheHeadersRevalidated(
    res: *httpz.Response,
    _: []const u8,
    file: std.Io.File,
    stat: std.Io.File.Stat,
) anyerror!void {
    res.header("Cache-Control", "public, no-cache");
    var hasher = std.crypto.hash.sha2.Sha256.init(.{});
    var buf: [64 * 1024]u8 = undefined;
    var offset: u64 = 0;
    while (true) {
        const n = file.readPositionalAll(fsx.io, &buf, offset) catch 0;
        if (n == 0) break;
        hasher.update(buf[0..n]);
        offset += n;
    }
    var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
    hasher.final(&digest);
    const etag = try std.fmt.allocPrint(res.arena, "\"{x}\"", .{digest[0..8]});
    res.header("ETag", etag);
    try writeLastModified(res, stat.mtime.toSeconds());
}

/// Cache headers for `/api/v1/dust` responses that have a filesystem stat.
pub fn cacheHeadersDust(
    res: *httpz.Response,
    _: []const u8,
    _: std.Io.File,
    stat: std.Io.File.Stat,
) anyerror!void {
    try cacheHeadersDustMtime(res, stat.mtime.toSeconds());
}

/// Cache headers for `/api/v1/dust` JSON / zip responses that have an mtime.
pub fn cacheHeadersDustMtime(res: *httpz.Response, mtime_secs: i64) !void {
    res.header("Cache-Control", "no-store");
    try writeLastModified(res, mtime_secs);
}

/// Middleware that adds a `Date` header to every response, formatting the
/// system clock at most once per second.
pub const DateHeader = struct {
    io: std.Io,
    mutex: std.Io.Mutex = .init,
    last_sec: i64 = -1,
    buf: [http_date_len]u8 = undefined,

    pub const Config = struct {
        io: std.Io,
    };

    pub fn init(cfg: Config) !DateHeader {
        return .{ .io = cfg.io };
    }

    pub fn execute(self: *DateHeader, _: *httpz.Request, res: *httpz.Response, executor: anytype) !void {
        const now_sec = std.Io.Timestamp.now(self.io, .real).toSeconds();
        var local_buf: [http_date_len]u8 = undefined;
        {
            self.mutex.lockUncancelable(self.io);
            defer self.mutex.unlock(self.io);
            if (now_sec != self.last_sec) {
                _ = formatHttpDate(&self.buf, now_sec);
                self.last_sec = now_sec;
            }
            local_buf = self.buf;
        }
        try res.headerOpts("Date", &local_buf, .{ .dupe_value = true });
        return executor.next();
    }
};

/// Write JSON `value` with status and `Cache-Control: no-store`.
pub fn value(res: *httpz.Response, status: http.Status, val: anytype) !void {
    res.setStatus(status);
    res.header("Cache-Control", "no-store");
    try res.json(val, jsonx.omit_null);
}

/// Write JSON `value` with status without adding a `Cache-Control` header
/// (for callers that already wrote `cacheHeadersDustMtime`).
pub fn valueNoCacheHeader(res: *httpz.Response, status: http.Status, val: anytype) !void {
    res.setStatus(status);
    try res.json(val, jsonx.omit_null);
}

/// Write `{"error": message}` JSON.
pub fn err(res: *httpz.Response, status: http.Status, message: []const u8) !void {
    try value(res, status, .{ .@"error" = message });
}

/// 404 with JSON body for GET, empty body for HEAD (api-tests expect no HEAD body).
pub fn notFound(req: *httpz.Request, res: *httpz.Response, message: []const u8) !void {
    if (std.mem.startsWith(u8, req.url.path, "/api/")) {
        // Ensure API responses; particularly those under /api/v1/dust/{path},
        // are not cached by the browser or proxy. Setting this here is intended
        // to ensure that paths which may not exist when restoring editor state
        // are still being checked with each request since update/install
        // operations could introduce files previously missing
        res.header("Cache-Control", "no-store");
    }

    if (req.method == .HEAD) {
        res.setStatus(.not_found);
        return;
    }
    res.setStatus(.not_found);
    try res.json(.{ .@"error" = message }, jsonx.omit_null);
}

/// Write `{"message": message}` JSON.
pub fn msg(res: *httpz.Response, status: http.Status, message: []const u8) !void {
    try value(res, status, .{ .message = message });
}

/// Write a pre-encoded JSON body with status and `Cache-Control: no-store`.
pub fn jsonBody(res: *httpz.Response, status: http.Status, body: []const u8) void {
    res.setStatus(status);
    res.header("Cache-Control", "no-store");
    res.content_type = .JSON;
    res.body = body;
}

/// Write a pre-encoded JSON body with status without adding a `Cache-Control`
/// header (for callers that already wrote `cacheHeadersDustMtime`).
pub fn jsonBodyNoCacheHeader(res: *httpz.Response, status: http.Status, body: []const u8) void {
    res.setStatus(status);
    res.content_type = .JSON;
    res.body = body;
}

/// Format Unix seconds as IMF-fix HTTP-date into `buf`.
pub fn formatHttpDate(buf: *[http_date_len]u8, secs: i64) []const u8 {
    const epoch = std.time.epoch;
    const unsigned: u64 = if (secs < 0) 0 else @intCast(secs);
    const es = epoch.EpochSeconds{ .secs = unsigned };
    const ed = es.getEpochDay();
    const yd = ed.calculateYearDay();
    const md = yd.calculateMonthDay();
    const ds = es.getDaySeconds();
    // 1970-01-01 was Thursday; weekday_names[0] is Sunday.
    const weekday = @as(usize, @intCast((ed.day + 4) % 7));
    const month = @as(usize, @intCast(md.month.numeric() - 1));
    return std.fmt.bufPrint(buf, "{s}, {d:0>2} {s} {d:0>4} {d:0>2}:{d:0>2}:{d:0>2} GMT", .{
        weekday_names[weekday],
        md.day_index + 1,
        month_names[month],
        yd.year,
        ds.getHoursIntoDay(),
        ds.getMinutesIntoHour(),
        ds.getSecondsIntoMinute(),
    }) catch unreachable;
}

/// Format file mtime as IMF-fix HTTP-date into `buf`.
pub fn formatHttpDateFromStat(buf: *[http_date_len]u8, st: std.Io.File.Stat) []const u8 {
    return formatHttpDate(buf, st.mtime.toSeconds());
}

fn parseMonthName(name: []const u8) ?u4 {
    for (month_names, 0..) |m, i| {
        if (std.ascii.eqlIgnoreCase(m, name)) return @intCast(i + 1);
    }
    return null;
}

/// Parse IMF-fix HTTP-date (`Sun, 06 Nov 1994 08:49:37 GMT`) to Unix seconds.
/// Requires exact length 29 — trailing junk is rejected.
pub fn parseHttpDate(raw_value: []const u8) ?i64 {
    const v = std.mem.trim(u8, raw_value, " \t");
    if (v.len < http_date_len) return null;
    // Skip weekday and comma+space: "Sun, "
    if (v.len < 5 or v[3] != ',' or v[4] != ' ') return null;
    const day = std.fmt.parseInt(u8, v[5..7], 10) catch return null;
    if (v[7] != ' ') return null;
    const month = parseMonthName(v[8..11]) orelse return null;
    if (v[11] != ' ') return null;
    const year = std.fmt.parseInt(u16, v[12..16], 10) catch return null;
    if (v[16] != ' ') return null;
    const hour = std.fmt.parseInt(u8, v[17..19], 10) catch return null;
    if (v[19] != ':') return null;
    const minute = std.fmt.parseInt(u8, v[20..22], 10) catch return null;
    if (v[22] != ':') return null;
    const second = std.fmt.parseInt(u8, v[23..25], 10) catch return null;
    // Require an exact IMF-fix date. fetch() joins duplicate headers with ", ",
    // and HTTP-dates themselves contain commas — rejecting trailing junk avoids
    // treating the first of two joined dates as authoritative.
    if (v.len != http_date_len or !std.ascii.eqlIgnoreCase(v[25..29], " GMT")) return null;
    if (day == 0 or day > 31 or hour > 23 or minute > 59 or second > 60) return null;

    const epoch = std.time.epoch;
    if (year < epoch.epoch_year) return null;
    var days: u64 = 0;
    var y: epoch.Year = epoch.epoch_year;
    while (y < year) : (y += 1) {
        days += epoch.getDaysInYear(y);
    }
    var month_i: u4 = 1;
    while (month_i < month) : (month_i += 1) {
        days += epoch.getDaysInMonth(year, @fromBackingInt(@intCast(month_i)));
    }
    if (day == 0 or day > epoch.getDaysInMonth(year, @fromBackingInt(@intCast(month)))) return null;
    days += day - 1;
    return @intCast(days * epoch.secs_per_day + @as(u64, hour) * 3600 + @as(u64, minute) * 60 + second);
}

/// True when an existing resource is newer than `If-Unmodified-Since` (precondition failed).
pub fn ifUnmodifiedSinceFailed(req: *httpz.Request, abs: []const u8) bool {
    const raw = req.header("if-unmodified-since") orelse return false;
    const since = parseHttpDate(raw) orelse return false;
    const st = fsx.statFile(abs) catch return false;
    return st.mtime.toSeconds() > since;
}
