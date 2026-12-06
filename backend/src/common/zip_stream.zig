const std = @import("std");

/// Streaming ZIP writer (store method only).
///
/// Each entry is emitted as a local header with general-purpose bit 3 set, so
/// sizes and CRC follow in a data descriptor after the payload. File bytes are
/// never buffered whole: callers feed them through `write` in small chunks.
/// Only central-directory bookkeeping (name, crc, sizes, offset) is retained
/// until `finish`, which appends the central directory and end record.
///
/// Retained bookkeeping is capped by `max_memory` (default 5 MiB). Exceeding
/// that budget fails with `error.ZipMemoryLimit` before allocating further.
///
/// Classic ZIP fields are used (no zip64): an entry or archive past 4 GiB, or
/// more than 65535 entries, fails with `error.ZipTooLarge`.

/// Default ceiling for retained central-directory bookkeeping.
pub const default_max_memory: usize = 5 * 1024 * 1024;

pub const Error = error{
    ZipTooLarge,
    ZipMemoryLimit,
    ZipNameTooLong,
    ZipUnsafeName,
    WriteFailed,
    OutOfMemory,
};

pub const WriteFn = *const fn (ctx: *anyopaque, bytes: []const u8) anyerror!void;

const local_sig = std.zip.local_file_header_sig;
const central_sig = std.zip.central_file_header_sig;
const end_sig = std.zip.end_record_sig;
const data_descriptor_sig: u32 = 0x08074b50;

/// Bit 3: sizes/CRC live in a trailing data descriptor.
const flag_data_descriptor: u16 = 1 << 3;
/// Bit 11: UTF-8 entry names.
const flag_utf8: u16 = 1 << 11;
const entry_flags: u16 = flag_data_descriptor | flag_utf8;

const version_needed: u16 = 20;
/// 1980-01-01 00:00:00 DOS date/time (reproducible when mtime is unknown).
const dos_time: u16 = 0;
const dos_date: u16 = 0x21;

const CentralRecord = struct {
    name: []u8,
    crc32: u32,
    size: u32,
    local_header_offset: u32,
    is_dir: bool,
};

pub const Writer = struct {
    allocator: std.mem.Allocator,
    write_fn: WriteFn,
    write_ctx: *anyopaque,
    /// Hard ceiling on retained bookkeeping (entry names + record structs).
    max_memory: usize = default_max_memory,
    /// Bytes currently charged against `max_memory`.
    memory_used: usize = 0,
    offset: u64 = 0,
    entries: std.ArrayListUnmanaged(CentralRecord) = .empty,
    open: ?OpenEntry = null,

    const OpenEntry = struct {
        name: []u8,
        local_header_offset: u32,
        crc: std.hash.Crc32,
        size: u64,
        is_dir: bool,
    };

    pub fn init(allocator: std.mem.Allocator, write_ctx: *anyopaque, write_fn: WriteFn) Writer {
        return initLimit(allocator, write_ctx, write_fn, default_max_memory);
    }

    pub fn initLimit(
        allocator: std.mem.Allocator,
        write_ctx: *anyopaque,
        write_fn: WriteFn,
        max_memory: usize,
    ) Writer {
        return .{
            .allocator = allocator,
            .write_fn = write_fn,
            .write_ctx = write_ctx,
            .max_memory = max_memory,
        };
    }

    pub fn deinit(self: *Writer) void {
        if (self.open) |*o| {
            self.allocator.free(o.name);
            self.open = null;
        }
        for (self.entries.items) |e| self.allocator.free(e.name);
        self.entries.deinit(self.allocator);
        self.* = undefined;
    }

    /// Bytes of retained bookkeeping currently charged to the memory budget.
    pub fn memoryUsed(self: *const Writer) usize {
        return self.memory_used;
    }

    fn charge(self: *Writer, bytes: usize) Error!void {
        if (bytes > self.max_memory or self.memory_used > self.max_memory - bytes) {
            return error.ZipMemoryLimit;
        }
        self.memory_used += bytes;
    }

    fn release(self: *Writer, bytes: usize) void {
        self.memory_used -= @min(bytes, self.memory_used);
    }

    /// Start a stored file entry. Call `write` zero or more times, then `endEntry`.
    pub fn beginFile(self: *Writer, name: []const u8) Error!void {
        try self.beginEntry(name, false);
    }

    /// Emit an empty directory entry (`name` gets a trailing `/` if missing).
    pub fn addDirectory(self: *Writer, name: []const u8) Error!void {
        var buf: [std.math.maxInt(u16) + 1]u8 = undefined;
        const dir_name = if (std.mem.endsWith(u8, name, "/")) name else blk: {
            if (name.len + 1 > buf.len) return error.ZipNameTooLong;
            @memcpy(buf[0..name.len], name);
            buf[name.len] = '/';
            break :blk buf[0 .. name.len + 1];
        };
        try self.beginEntry(dir_name, true);
        try self.endEntry();
    }

    pub fn write(self: *Writer, data: []const u8) Error!void {
        const o = &(self.open orelse @panic("zip_stream: write without beginFile"));
        if (o.is_dir and data.len != 0) @panic("zip_stream: write to directory entry");
        if (data.len == 0) return;
        if (o.size > std.math.maxInt(u32) or o.size + data.len > std.math.maxInt(u32)) {
            return error.ZipTooLarge;
        }
        o.crc.update(data);
        o.size += data.len;
        try self.emit(data);
    }

    pub fn endEntry(self: *Writer) Error!void {
        const o = self.open orelse @panic("zip_stream: endEntry without begin");
        self.open = null;
        // Name + CentralRecord were charged in beginEntry; keep that charge for
        // the retained central-directory record on success.
        var committed = false;
        defer {
            self.allocator.free(o.name);
            if (!committed) self.release(o.name.len + @sizeOf(CentralRecord));
        }

        if (o.size > std.math.maxInt(u32)) return error.ZipTooLarge;
        const size: u32 = @intCast(o.size);
        const crc = o.crc.final();

        // Data descriptor: signature + crc + compressed + uncompressed (APPNOTE 4.3.9).
        var dd: [16]u8 = undefined;
        std.mem.writeInt(u32, dd[0..4], data_descriptor_sig, .little);
        std.mem.writeInt(u32, dd[4..8], crc, .little);
        std.mem.writeInt(u32, dd[8..12], size, .little);
        std.mem.writeInt(u32, dd[12..16], size, .little);
        try self.emit(&dd);

        const name_copy = try self.allocator.dupe(u8, o.name);
        errdefer self.allocator.free(name_copy);
        try self.entries.append(self.allocator, .{
            .name = name_copy,
            .crc32 = crc,
            .size = size,
            .local_header_offset = o.local_header_offset,
            .is_dir = o.is_dir,
        });
        committed = true;
    }

    /// Write the central directory and end-of-central-directory record.
    pub fn finish(self: *Writer) Error!void {
        if (self.open != null) @panic("zip_stream: finish while an entry is open");
        if (self.entries.items.len > std.math.maxInt(u16)) return error.ZipTooLarge;
        if (self.offset > std.math.maxInt(u32)) return error.ZipTooLarge;

        const cd_offset: u32 = @intCast(self.offset);
        var cd_size: u64 = 0;

        for (self.entries.items) |e| {
            var hdr: [46]u8 = undefined;
            @memcpy(hdr[0..4], &central_sig);
            std.mem.writeInt(u16, hdr[4..6], version_needed, .little); // made by
            std.mem.writeInt(u16, hdr[6..8], version_needed, .little); // needed
            std.mem.writeInt(u16, hdr[8..10], entry_flags, .little);
            std.mem.writeInt(u16, hdr[10..12], 0, .little); // store
            std.mem.writeInt(u16, hdr[12..14], dos_time, .little);
            std.mem.writeInt(u16, hdr[14..16], dos_date, .little);
            std.mem.writeInt(u32, hdr[16..20], e.crc32, .little);
            std.mem.writeInt(u32, hdr[20..24], e.size, .little);
            std.mem.writeInt(u32, hdr[24..28], e.size, .little);
            std.mem.writeInt(u16, hdr[28..30], @intCast(e.name.len), .little);
            std.mem.writeInt(u16, hdr[30..32], 0, .little); // extra
            std.mem.writeInt(u16, hdr[32..34], 0, .little); // comment
            std.mem.writeInt(u16, hdr[34..36], 0, .little); // disk
            std.mem.writeInt(u16, hdr[36..38], 0, .little); // int attrs
            const ext_attrs: u32 = if (e.is_dir) 0o040755 << 16 else 0o100644 << 16;
            std.mem.writeInt(u32, hdr[38..42], ext_attrs, .little);
            std.mem.writeInt(u32, hdr[42..46], e.local_header_offset, .little);
            try self.emit(&hdr);
            try self.emit(e.name);
            cd_size += hdr.len + e.name.len;
        }

        if (cd_size > std.math.maxInt(u32)) return error.ZipTooLarge;
        const count: u16 = @intCast(self.entries.items.len);

        var eocd: [22]u8 = undefined;
        @memcpy(eocd[0..4], &end_sig);
        std.mem.writeInt(u16, eocd[4..6], 0, .little);
        std.mem.writeInt(u16, eocd[6..8], 0, .little);
        std.mem.writeInt(u16, eocd[8..10], count, .little);
        std.mem.writeInt(u16, eocd[10..12], count, .little);
        std.mem.writeInt(u32, eocd[12..16], @intCast(cd_size), .little);
        std.mem.writeInt(u32, eocd[16..20], cd_offset, .little);
        std.mem.writeInt(u16, eocd[20..22], 0, .little);
        try self.emit(&eocd);
    }

    fn beginEntry(self: *Writer, name: []const u8, is_dir: bool) Error!void {
        if (self.open != null) @panic("zip_stream: begin while an entry is open");
        if (!isSafeEntryName(name)) return error.ZipUnsafeName;
        if (name.len == 0 or name.len > std.math.maxInt(u16)) return error.ZipNameTooLong;
        if (self.offset > std.math.maxInt(u32)) return error.ZipTooLarge;
        if (self.entries.items.len >= std.math.maxInt(u16)) return error.ZipTooLarge;

        // Reserve the open-entry name (and room for its eventual CD record) before
        // any bytes leave the writer, so a memory-limit miss does not emit a header.
        try self.charge(name.len + @sizeOf(CentralRecord));
        errdefer self.release(name.len + @sizeOf(CentralRecord));

        const local_offset: u32 = @intCast(self.offset);
        var hdr: [30]u8 = undefined;
        @memcpy(hdr[0..4], &local_sig);
        std.mem.writeInt(u16, hdr[4..6], version_needed, .little);
        std.mem.writeInt(u16, hdr[6..8], entry_flags, .little);
        std.mem.writeInt(u16, hdr[8..10], 0, .little); // store
        std.mem.writeInt(u16, hdr[10..12], dos_time, .little);
        std.mem.writeInt(u16, hdr[12..14], dos_date, .little);
        std.mem.writeInt(u32, hdr[14..18], 0, .little); // crc placeholder
        std.mem.writeInt(u32, hdr[18..22], 0, .little); // comp size
        std.mem.writeInt(u32, hdr[22..26], 0, .little); // uncomp size
        std.mem.writeInt(u16, hdr[26..28], @intCast(name.len), .little);
        std.mem.writeInt(u16, hdr[28..30], 0, .little); // extra
        try self.emit(&hdr);
        try self.emit(name);

        const name_copy = try self.allocator.dupe(u8, name);
        self.open = .{
            .name = name_copy,
            .local_header_offset = local_offset,
            .crc = .init(),
            .size = 0,
            .is_dir = is_dir,
        };
    }

    fn emit(self: *Writer, bytes: []const u8) Error!void {
        if (bytes.len == 0) return;
        self.write_fn(self.write_ctx, bytes) catch return error.WriteFailed;
        self.offset += bytes.len;
    }
};

/// Reject absolute paths, `..` segments, backslashes, and empty names.
pub fn isSafeEntryName(name: []const u8) bool {
    if (name.len == 0) return false;
    if (name[0] == '/' or name[0] == '\\') return false;
    if (std.mem.indexOfScalar(u8, name, '\\') != null) return false;
    if (std.mem.indexOfScalar(u8, name, 0) != null) return false;
    var it = std.mem.splitScalar(u8, name, '/');
    while (it.next()) |part| {
        if (part.len == 0) continue; // allow trailing slash for directories
        if (std.mem.eql(u8, part, "..") or std.mem.eql(u8, part, ".")) return false;
        if (part[0] == ':') return false;
    }
    return true;
}

fn sinkAppend(ctx: *anyopaque, bytes: []const u8) anyerror!void {
    const list: *std.ArrayListUnmanaged(u8) = @ptrCast(@alignCast(ctx));
    const gpa = std.testing.allocator;
    try list.appendSlice(gpa, bytes);
}

test "store one file and nested path: signatures, payload, central directory" {
    const gpa = std.testing.allocator;
    var out: std.ArrayListUnmanaged(u8) = .empty;
    defer out.deinit(gpa);

    var zw = Writer.init(gpa, &out, sinkAppend);
    defer zw.deinit();

    try zw.beginFile("hello.txt");
    try zw.write("hello, world\n");
    try zw.endEntry();

    try zw.addDirectory("empty");

    try zw.beginFile("dir/nested.txt");
    try zw.write("nested");
    try zw.endEntry();

    try zw.finish();

    try std.testing.expect(std.mem.indexOf(u8, out.items, &local_sig) != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, "hello, world\n") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, "nested") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, "hello.txt") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, "dir/nested.txt") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, "empty/") != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, &central_sig) != null);
    try std.testing.expect(std.mem.indexOf(u8, out.items, &end_sig) != null);

    // Local header sizes are zero (data descriptor); CRC of hello.txt follows payload.
    const hello_crc = std.hash.Crc32.hash("hello, world\n");
    var crc_bytes: [4]u8 = undefined;
    std.mem.writeInt(u32, &crc_bytes, hello_crc, .little);
    try std.testing.expect(std.mem.indexOf(u8, out.items, &crc_bytes) != null);

    // Round-trip through std.zip via a temp file (Iterator needs a seekable File.Reader).
    const io = std.testing.io;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    try tmp.dir.writeFile(io, .{ .sub_path = "t.zip", .data = out.items });
    var file = try tmp.dir.openFile(io, "t.zip", .{});
    defer file.close(io);
    var read_buf: [512]u8 = undefined;
    var file_reader = file.reader(io, &read_buf);
    var it = try std.zip.Iterator.init(&file_reader);
    var count: usize = 0;
    var saw_hello = false;
    var saw_nested = false;
    var saw_empty = false;
    while (try it.next()) |entry| {
        count += 1;
        var name_buf: [256]u8 = undefined;
        const filename = try entry.getFilename(&file_reader, &name_buf, .{});
        if (std.mem.eql(u8, filename, "hello.txt")) {
            saw_hello = true;
            var buf: [64]u8 = undefined;
            var w: std.Io.Writer = .fixed(&buf);
            try entry.extractTo(&file_reader, &w);
            try std.testing.expectEqualStrings("hello, world\n", w.buffered());
        } else if (std.mem.eql(u8, filename, "dir/nested.txt")) {
            saw_nested = true;
            var buf: [64]u8 = undefined;
            var w: std.Io.Writer = .fixed(&buf);
            try entry.extractTo(&file_reader, &w);
            try std.testing.expectEqualStrings("nested", w.buffered());
        } else if (std.mem.eql(u8, filename, "empty/")) {
            saw_empty = true;
        }
    }
    try std.testing.expectEqual(@as(usize, 3), count);
    try std.testing.expect(saw_hello and saw_nested and saw_empty);
}

test "isSafeEntryName rejects zip-slip" {
    try std.testing.expect(isSafeEntryName("a/b.txt"));
    try std.testing.expect(isSafeEntryName("dir/"));
    try std.testing.expect(!isSafeEntryName("../x"));
    try std.testing.expect(!isSafeEntryName("/abs"));
    try std.testing.expect(!isSafeEntryName("a/../b"));
    try std.testing.expect(!isSafeEntryName("a\\b"));
}

test "memory limit refuses further entries" {
    const gpa = std.testing.allocator;
    var out: std.ArrayListUnmanaged(u8) = .empty;
    defer out.deinit(gpa);

    // Enough for one short entry (name + CD record), not a second.
    const per_entry = "a.txt".len + @sizeOf(CentralRecord);
    var zw = Writer.initLimit(gpa, &out, sinkAppend, per_entry);
    defer zw.deinit();

    try zw.beginFile("a.txt");
    try zw.write("x");
    try zw.endEntry();
    try std.testing.expectEqual(per_entry, zw.memoryUsed());

    try std.testing.expectError(error.ZipMemoryLimit, zw.beginFile("b.txt"));
    try std.testing.expectEqual(per_entry, zw.memoryUsed());
}
