import com.jws.collector.core.*;
import java.nio.file.*;
import java.util.*;
import java.io.*;

/** Dependency-free tests of the exact production queue and file implementation. */
public final class CoreTest {
    private static int checks;
    private static final String DEVICE = "android-test-device";
    private static void check(boolean condition, String message) {
        checks++;
        if (!condition) throw new AssertionError(message);
    }
    private static DeliveryQueue.Reply accepted(QueueRecord row) {
        DeliveryQueue.Reply reply = new DeliveryQueue.Reply();
        reply.accepted = true; reply.id = "hub-item"; reply.device = row.device; reply.clientId = row.clientId;
        return reply;
    }
    private static void rejects(ThrowingRunnable action, String message) throws Exception {
        boolean rejected = false;
        try { action.run(); } catch (IOException | IllegalArgumentException error) { rejected = true; }
        check(rejected, message);
    }
    private interface ThrowingRunnable { void run() throws Exception; }

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]);
        Files.createDirectories(root);
        offlineAndLostAck(root.resolve("delivery"));
        mismatchAndBlocked(root.resolve("mismatch"));
        images(root.resolve("images"));
        limits(root.resolve("limits"));
        corruption(root.resolve("corrupt"));
        automaticEvents(root.resolve("automatic"));
        legacyUpgrade(root.resolve("legacy"));
        endpoint();
        System.out.println("Android production queue: " + checks + " checks passed (real files, restart, lost ACK, retry, image cleanup, limits, corruption, configuration).");
    }

    private static void offlineAndLostAck(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        QueueRecord row = disk.addText(DEVICE, "离线不丢\n" + "汉".repeat(70000));
        Set<String> stored = new HashSet<>();
        List<String> attempted = new ArrayList<>();
        int[] mode = {0};
        DeliveryQueue.Transport transport = record -> {
            attempted.add(record.clientId);
            if (mode[0] == 0) throw new IOException("offline");
            stored.add(record.device + ":" + record.clientId);
            if (mode[0] == 1) throw new IOException("response lost after server stored");
            return accepted(record);
        };
        DeliveryQueue sender = new DeliveryQueue(disk, transport);
        check(sender.flush(1000).remaining == 1, "offline must retain record");
        check(disk.list().get(0).nextAttemptAt == 6000, "first backoff is five seconds");
        check(sender.flush(1001).sent == 0 && attempted.size() == 1, "honor backoff");
        disk = new FileOutbox(root);
        check(disk.list().get(0).text.equals(row.text), "persist Unicode text beyond DataOutput.writeUTF limit");
        sender = new DeliveryQueue(disk, transport);
        mode[0] = 1;
        sender.retryNow(); sender.flush(10000);
        check(stored.size() == 1 && disk.list().size() == 1, "lost ack retains local record");
        mode[0] = 2;
        sender = new DeliveryQueue(new FileOutbox(root), transport);
        sender.retryNow();
        check(sender.flush(20000).sent == 1, "resend after restart succeeds");
        check(stored.size() == 1 && disk.list().isEmpty(), "resend uses identical server key");
        check(new HashSet<>(attempted).equals(Set.of(row.clientId)), "clientId never changes");
    }

    private static void mismatchAndBlocked(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        QueueRecord row = disk.addText(DEVICE, "wrong ack stays local");
        for (int mismatch = 0; mismatch < 3; mismatch++) {
            int which = mismatch;
            DeliveryQueue sender = new DeliveryQueue(disk, record -> {
                DeliveryQueue.Reply reply = accepted(record);
                if (which == 0) reply.device = "other-device";
                if (which == 1) reply.clientId = "other-client";
                if (which == 2) reply.id = "";
                return reply;
            });
            sender.retryNow();
            check(sender.flush(1000).blocked == 1 && disk.list().size() == 1, "reject mismatched/empty acknowledgement");
        }
        DeliveryQueue sender = new DeliveryQueue(disk, record -> {
            DeliveryQueue.Reply reply = new DeliveryQueue.Reply();
            reply.retryable = false; reply.error = "HTTP 409";
            return reply;
        });
        sender.retryNow(); sender.flush(2000);
        check(new FileOutbox(root).list().get(0).blocked, "permanent error persists over restart");
        sender = new DeliveryQueue(disk, CoreTest::accepted);
        check(sender.flush(Long.MAX_VALUE / 2).sent == 0, "blocked record needs explicit retry");
        sender.retryNow();
        check(sender.flush(5000).sent == 1 && disk.list().isEmpty(), "manual retry unblocks same record");
        check(row.clientId.startsWith("text-"), "valid protocol identifier");
    }

    private static void images(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        byte[] png = Base64.getDecoder().decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1EAAAAASUVORK5CYII=");
        QueueRecord row = disk.addImage(DEVICE, png);
        disk = new FileOutbox(root);
        check(Arrays.equals(disk.readImage(row.imageFile), png), "image bytes survive restart");
        DeliveryQueue sender = new DeliveryQueue(disk, record -> { throw new IOException("offline"); });
        sender.flush(1000);
        check(Files.exists(root.resolve("images").resolve(row.imageFile)), "image stays until acknowledgement");
        sender = new DeliveryQueue(disk, CoreTest::accepted);
        sender.retryNow(); sender.flush(10000);
        check(!Files.exists(root.resolve("images").resolve(row.imageFile)) && disk.list().isEmpty(), "cleanup only after matching ack");
        FileOutbox queue = disk;
        rejects(() -> queue.readImage("../escape.png"), "reject image path traversal");
        rejects(() -> queue.addImage(DEVICE, new byte[FileOutbox.MAX_IMAGE_BYTES + 1]), "enforce single-image limit");
    }

    private static void limits(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        rejects(() -> disk.addText(DEVICE, " "), "reject empty text");
        rejects(() -> disk.addText(DEVICE, "x".repeat(200001)), "enforce text limit");
        for (int i = 0; i < FileOutbox.MAX_RECORDS; i++) {
            disk.save(new QueueRecord("item-" + i, DEVICE, "text", "retained", "", i));
        }
        rejects(() -> disk.addText(DEVICE, "over quota"), "stop new capture at queue limit");
        check(disk.list().size() == 500, "capacity failure must retain old records");
        Path byteRoot = root.resolve("byte-limit");
        FileOutbox byteDisk = new FileOutbox(byteRoot);
        try (RandomAccessFile filler = new RandomAccessFile(byteRoot.resolve("images/filler.png").toFile(), "rw")) {
            filler.setLength(FileOutbox.MAX_BYTES);
        }
        rejects(() -> byteDisk.addText(DEVICE, "over bytes"), "enforce total byte limit");
    }

    private static void corruption(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        QueueRecord row = disk.addText(DEVICE, "keep me");
        Files.write(root.resolve("pending/broken.item.part"), new byte[]{1, 2});
        check(disk.list().size() == 1, "ignore unpublished partial files");
        Path broken = root.resolve("pending").resolve(row.clientId + ".item");
        Files.write(broken, new byte[]{1, 2, 3});
        rejects(disk::list, "corrupt record must surface as storage error");
        check(Files.size(broken) == 3, "keep corrupt file for recovery");
    }

    private static void endpoint() throws Exception {
        check(Endpoint.normalize(" http://192.168.1.2:7788/// ").equals("http://192.168.1.2:7788"), "normalize LAN endpoint");
        check(Endpoint.normalize("https://example.test/jws/").equals("https://example.test/jws"), "support reverse proxy prefix");
        for (String address : new String[]{"file:///etc/passwd", "https://user:secret@example.test", "http://localhost:0", "https://example.test?q=secret", "https://example.test/#part", "http://example.test\r\nInjected: x"}) {
            rejects(() -> Endpoint.normalize(address), "reject unsafe endpoint");
        }
        rejects(() -> Endpoint.token("short"), "reject short token");
        rejects(() -> Endpoint.token("long-token-012345\r\nInjected: x"), "reject header injection");
        rejects(() -> Endpoint.interval("4"), "reject too frequent interval");
        rejects(() -> Endpoint.interval("1.5"), "require integer interval");
        check(Endpoint.interval("3600") == 3600, "accept interval boundary");
    }

    private static void automaticEvents(Path root) throws Exception {
        FileOutbox disk = new FileOutbox(root);
        QueueRecord notice = CapturedEvent.notification(DEVICE, "com.example.chat", "notification-key", 12345, "测试联系人", "这是一条新消息");
        check(notice.kind.equals("notification") && notice.app.equals("com.example.chat"), "preserve notification source");
        check(disk.addEvent(notice), "automatic notification commits without manual submission");
        check(!disk.addEvent(notice), "repeated callback does not reset a pending record");
        disk = new FileOutbox(root);
        QueueRecord restored = disk.list().get(0);
        check(restored.title.equals("测试联系人") && restored.text.equals(notice.text) && restored.createdAt == 12345, "notification fields survive process restart");
        DeliveryQueue sender = new DeliveryQueue(disk, CoreTest::accepted);
        sender.flush(20000);
        check(disk.list().isEmpty(), "automatic event uses normal delivery acknowledgement");
        disk = new FileOutbox(root);
        check(!disk.addEvent(notice), "listener reconnect does not replay an acknowledged notification after restart");
        QueueRecord changed = CapturedEvent.notification(DEVICE, "com.example.chat", "notification-key", 12345, "测试联系人", "更新后的新消息");
        check(!notice.clientId.equals(changed.clientId) && disk.addEvent(changed), "changed notification content gets its own stable identity");
        QueueRecord sms = CapturedEvent.sms(DEVICE, "10690000", "【测试】验证码为123456，5分钟内有效", 20000, 1);
        check(sms.app.equals("sms") && sms.title.contains("10690000") && disk.addEvent(sms), "new SMS preserves sender and body");
        check(sms.clientId.equals(CapturedEvent.sms(DEVICE, "10690000", sms.text, 20000, 1).clientId), "SMS redelivery is stable");
        check(!sms.clientId.equals(CapturedEvent.sms(DEVICE, "10690000", sms.text, 20000, 2).clientId), "separate SIM subscriptions do not collide");
        check(CapturedEvent.notification(DEVICE, "app", "key", 0, "", "") == null, "ignore empty system events");
        check(!CapturedEvent.notification(DEVICE, "app", "key", 0, "title", "body\0").text.contains("\0"), "sanitize forbidden NUL characters");
    }

    private static void legacyUpgrade(Path root) throws Exception {
        Files.createDirectories(root.resolve("pending"));
        Path file = root.resolve("pending/legacy-id.item");
        try (DataOutputStream out = new DataOutputStream(Files.newOutputStream(file))) {
            out.writeInt(0x4a575331); // Fixture produced by the previously installed 0.1.0 format.
            for (String value : new String[]{"legacy-id", DEVICE, "text", "旧版未发出的记录", ""}) {
                byte[] bytes = value.getBytes(java.nio.charset.StandardCharsets.UTF_8);
                out.writeInt(bytes.length); out.write(bytes);
            }
            out.writeLong(1000); out.writeInt(3); out.writeLong(20000); out.writeBoolean(true);
            byte[] error = "old failure".getBytes(java.nio.charset.StandardCharsets.UTF_8);
            out.writeInt(error.length); out.write(error);
        }
        FileOutbox disk = new FileOutbox(root);
        QueueRecord row = disk.list().get(0);
        check(row.text.equals("旧版未发出的记录") && row.attempts == 3 && row.blocked, "upgrade reads old payload and retry metadata");
        check(row.app.isEmpty() && row.title.isEmpty(), "legacy records get empty optional metadata");
        disk.save(row);
        check(new FileOutbox(root).list().get(0).clientId.equals("legacy-id"), "new-format rewrite preserves original submission identity");
        DeliveryQueue sender = new DeliveryQueue(disk, CoreTest::accepted);
        sender.retryNow();
        check(sender.flush(30000).sent == 1 && disk.list().isEmpty(), "old pending record remains deliverable after upgrade");
    }
}
