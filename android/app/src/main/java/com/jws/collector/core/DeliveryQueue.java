package com.jws.collector.core;

import java.io.IOException;
import java.util.List;

public final class DeliveryQueue {
    public interface Transport { Reply send(QueueRecord row) throws Exception; }
    public static final class Reply {
        public boolean accepted;
        public String id = "", clientId = "", device = "", error = "";
        public boolean retryable = true;
    }
    public static final class Result {
        public int sent, remaining, blocked;
        public String error = "";
    }
    private final FileOutbox storage;
    private final Transport transport;

    public DeliveryQueue(FileOutbox storage, Transport transport) {
        this.storage = storage;
        this.transport = transport;
    }

    public synchronized void retryNow() throws IOException {
        for (QueueRecord row : storage.list()) {
            row.blocked = false;
            row.nextAttemptAt = 0;
            storage.save(row);
        }
    }

    public synchronized Result flush(long now) throws IOException {
        Result result = new Result();
        int processed = 0;
        for (QueueRecord row : storage.list()) {
            if (row.blocked || row.nextAttemptAt > now) continue;
            if (processed++ >= 30) break;
            Reply reply;
            try { reply = transport.send(row); }
            catch (Exception error) { reply = new Reply(); reply.error = "发送未完成，记录已保留"; }
            if (reply.accepted && !reply.id.isEmpty() && row.clientId.equals(reply.clientId) && row.device.equals(reply.device)) {
                storage.acknowledge(row);
                result.sent++;
            } else {
                if (reply.accepted) {
                    reply.error = "接收确认与本地记录不匹配";
                    reply.retryable = false;
                }
                row.attempts = Math.min(row.attempts + 1, 1000000);
                row.nextAttemptAt = now + Math.min(300000L, 5000L << Math.min(row.attempts - 1, 6));
                row.blocked = !reply.retryable;
                row.lastError = reply.error.isEmpty() ? "电脑尚未确认接收" : reply.error;
                storage.save(row);
                result.error = row.lastError;
                break;
            }
        }
        List<QueueRecord> remaining = storage.list();
        result.remaining = remaining.size();
        for (QueueRecord row : remaining) if (row.blocked) result.blocked++;
        return result;
    }
}
