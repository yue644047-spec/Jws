package com.jws.collector.core;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Converts system events into stable, replayable submissions without Android dependencies. */
public final class CapturedEvent {
    private CapturedEvent() { }

    public static QueueRecord notification(String device, String app, String notificationKey, long postedAt, String title, String text) {
        return event("notification", device, clean(app, 256), notificationKey, postedAt, title, text);
    }

    public static QueueRecord sms(String device, String sender, String body, long timestamp, int subscription) {
        return event("sms", device, "sms", sender + ":" + subscription, timestamp, "短信 · " + sender, body);
    }

    private static QueueRecord event(String channel, String device, String app, String key, long timestamp, String title, String text) {
        title = clean(title, 500);
        text = clean(text, 200000);
        if (title.isEmpty() && text.isEmpty()) return null;
        if (text.isEmpty()) text = title;
        timestamp = Math.max(0, timestamp);
        // Length-prefix each component so distinct field boundaries cannot collide.
        StringBuilder identity = new StringBuilder();
        for (String part : new String[]{channel, device, app, key, Long.toString(timestamp), title, text}) {
            identity.append(part.length()).append(':').append(part);
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(identity.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder id = new StringBuilder(channel + "-");
            for (byte value : digest) { id.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16)); }
            return new QueueRecord(id.toString(), device, "notification", text, "", timestamp, app, title);
        } catch (java.security.NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }

    private static String clean(String value, int limit) {
        if (value == null) return "";
        value = value.replace("\0", "").trim();
        return value.length() <= limit ? value : value.substring(0, limit);
    }
}
