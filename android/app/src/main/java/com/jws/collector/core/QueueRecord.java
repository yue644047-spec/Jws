package com.jws.collector.core;

/** A record's identity and payload stay unchanged throughout retries. */
public final class QueueRecord {
    public final String clientId, device, kind, text, imageFile, app, title;
    public final long createdAt;
    public int attempts;
    public long nextAttemptAt;
    public boolean blocked;
    public String lastError = "";

    public QueueRecord(String clientId, String device, String kind, String text, String imageFile, long createdAt) {
        this(clientId, device, kind, text, imageFile, createdAt, "", "");
    }

    public QueueRecord(String clientId, String device, String kind, String text, String imageFile, long createdAt, String app, String title) {
        this.clientId = clientId;
        this.device = device;
        this.kind = kind;
        this.text = text;
        this.imageFile = imageFile;
        this.createdAt = createdAt;
        this.app = app;
        this.title = title;
    }
}
