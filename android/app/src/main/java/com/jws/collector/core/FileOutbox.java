package com.jws.collector.core;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

/** Real device storage, also exercised on the JVM with actual files. */
public final class FileOutbox {
    public static final int MAX_RECORDS = 500;
    public static final long MAX_BYTES = 128L * 1024 * 1024;
    public static final int MAX_IMAGE_BYTES = 8 * 1024 * 1024;
    private static final int LEGACY_MAGIC = 0x4a575331;
    private static final int MAGIC = 0x4a575332;
    private final Path pending, images;
    private final Path eventJournal;
    private final LinkedHashSet<String> seenEvents = new LinkedHashSet<>();

    public FileOutbox(Path root) throws IOException {
        pending = Files.createDirectories(root.resolve("pending"));
        images = Files.createDirectories(root.resolve("images"));
        eventJournal = root.resolve("seen-events.bin");
        if (Files.exists(eventJournal)) {
            try (DataInputStream in = new DataInputStream(Files.newInputStream(eventJournal))) {
                int count = in.readInt();
                if (count < 0 || count > 4096) throw new IOException("事件去重记录损坏，原文件已保留");
                for (int i = 0; i < count; i++) seenEvents.add(readString(in));
            }
        }
    }

    public synchronized List<QueueRecord> list() throws IOException {
        List<QueueRecord> records = new ArrayList<>();
        try (DirectoryStream<Path> entries = Files.newDirectoryStream(pending, "*.item")) {
            for (Path entry : entries) {
                try (DataInputStream in = new DataInputStream(new BufferedInputStream(Files.newInputStream(entry)))) {
                    int version = in.readInt();
                    if (version != MAGIC && version != LEGACY_MAGIC) throw new IOException("本地队列版本不正确，文件已保留");
                    String id = readString(in), device = readString(in), kind = readString(in), text = readString(in), image = readString(in);
                    String app = version == MAGIC ? readString(in) : "";
                    String title = version == MAGIC ? readString(in) : "";
                    QueueRecord row = new QueueRecord(id, device, kind, text, image, in.readLong(), app, title);
                    row.attempts = in.readInt();
                    row.nextAttemptAt = in.readLong();
                    row.blocked = in.readBoolean();
                    row.lastError = readString(in);
                    validate(row);
                    if (!entry.getFileName().toString().equals(row.clientId + ".item") || in.read() != -1) {
                        throw new IOException("本地队列记录不完整，文件已保留");
                    }
                    records.add(row);
                }
            }
        }
        records.sort(Comparator.comparingLong(row -> row.createdAt));
        return records;
    }

    public synchronized QueueRecord addText(String device, String text) throws IOException {
        if (text.trim().isEmpty() || text.length() > 200000 || text.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("请输入 1–200000 个字符的内容");
        }
        checkCapacity(text.getBytes(StandardCharsets.UTF_8).length + 1024L);
        QueueRecord row = new QueueRecord("text-" + UUID.randomUUID(), device, "text", text, "", System.currentTimeMillis());
        save(row);
        return row;
    }

    public synchronized QueueRecord addImage(String device, byte[] png) throws IOException {
        if (png.length == 0 || png.length > MAX_IMAGE_BYTES) throw new IOException("图片超过 8 MiB，未保存该帧");
        checkCapacity(png.length + 1024L);
        String id = "screen-" + UUID.randomUUID();
        QueueRecord row = new QueueRecord(id, device, "image", "", id + ".png", System.currentTimeMillis());
        atomicWrite(imagePath(row.imageFile), png);
        // Publish the record only after its image is completely on disk.
        save(row);
        return row;
    }

    public synchronized boolean addEvent(QueueRecord row) throws IOException {
        if (row == null) return false;
        validate(row);
        if (seenEvents.contains(row.clientId) || Files.exists(recordPath(row.clientId))) return false;
        checkCapacity(row.text.getBytes(StandardCharsets.UTF_8).length + 2048L);
        save(row);
        // Commit the payload first. A crash before the journal commit can at most replay
        // the same server idempotency key, and cannot lose an undelivered event.
        seenEvents.add(row.clientId);
        while (seenEvents.size() > 4096) seenEvents.remove(seenEvents.iterator().next());
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream out = new DataOutputStream(bytes)) {
            out.writeInt(seenEvents.size());
            for (String id : seenEvents) writeString(out, id);
        }
        atomicWrite(eventJournal, bytes.toByteArray());
        return true;
    }

    public synchronized void save(QueueRecord row) throws IOException {
        validate(row);
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        try (DataOutputStream out = new DataOutputStream(bytes)) {
            out.writeInt(MAGIC);
            for (String value : new String[]{row.clientId, row.device, row.kind, row.text, row.imageFile, row.app, row.title}) writeString(out, value);
            out.writeLong(row.createdAt);
            out.writeInt(row.attempts);
            out.writeLong(row.nextAttemptAt);
            out.writeBoolean(row.blocked);
            writeString(out, row.lastError);
        }
        atomicWrite(recordPath(row.clientId), bytes.toByteArray());
    }

    public synchronized void acknowledge(QueueRecord row) throws IOException {
        Files.delete(recordPath(row.clientId));
        if (!row.imageFile.isEmpty()) {
            try { Files.deleteIfExists(imagePath(row.imageFile)); } catch (IOException ignored) { }
        }
    }

    public synchronized byte[] readImage(String name) throws IOException {
        Path path = imagePath(name);
        long size = Files.size(path);
        if (size == 0 || size > MAX_IMAGE_BYTES) throw new IOException("本地图片大小不正确，原记录已保留");
        return Files.readAllBytes(path);
    }

    private void checkCapacity(long extra) throws IOException {
        if (list().size() >= MAX_RECORDS) throw new IOException("待发送队列已达 500 条，补发后继续采集");
        long bytes = Files.exists(eventJournal) ? Files.size(eventJournal) : 0;
        for (Path folder : new Path[]{pending, images}) {
            try (DirectoryStream<Path> entries = Files.newDirectoryStream(folder)) {
                for (Path path : entries) bytes += Files.size(path);
            }
        }
        if (bytes + extra > MAX_BYTES) throw new IOException("本地队列已达 128 MiB，补发后继续采集");
    }

    private Path recordPath(String id) throws IOException {
        if (!id.matches("[A-Za-z0-9_-]{1,128}")) throw new IOException("本地提交标识不正确");
        return pending.resolve(id + ".item");
    }

    private Path imagePath(String name) throws IOException {
        if (!name.matches("[A-Za-z0-9_-]{1,128}\\.png")) throw new IOException("本地图片路径不正确");
        return images.resolve(name);
    }

    private void validate(QueueRecord row) throws IOException {
        recordPath(row.clientId);
        if (row.device.isEmpty() || row.device.length() > 128 || row.createdAt < 0 || row.attempts < 0 ||
                row.nextAttemptAt < 0 || row.text.length() > 200000 || row.app.length() > 256 || row.title.length() > 500 ||
                !("text".equals(row.kind) || "image".equals(row.kind) || "notification".equals(row.kind))) throw new IOException("本地队列存在无效记录，文件已保留");
        if ("image".equals(row.kind)) imagePath(row.imageFile);
    }

    private static void writeString(DataOutputStream out, String value) throws IOException {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        out.writeInt(bytes.length);
        out.write(bytes);
    }

    private static String readString(DataInputStream in) throws IOException {
        int length = in.readInt();
        if (length < 0 || length > 1000000) throw new IOException("本地记录长度不正确，文件已保留");
        byte[] bytes = new byte[length];
        in.readFully(bytes);
        return new String(bytes, StandardCharsets.UTF_8);
    }

    private static void atomicWrite(Path destination, byte[] bytes) throws IOException {
        Path temporary = destination.resolveSibling(destination.getFileName() + ".part");
        try (FileOutputStream file = new FileOutputStream(temporary.toFile())) {
            file.write(bytes);
            file.getFD().sync();
        }
        try { Files.move(temporary, destination, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); }
        catch (AtomicMoveNotSupportedException error) { Files.move(temporary, destination, StandardCopyOption.REPLACE_EXISTING); }
    }
}
