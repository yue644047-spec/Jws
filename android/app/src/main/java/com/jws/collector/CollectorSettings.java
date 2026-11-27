package com.jws.collector;

import android.content.Context;
import android.content.SharedPreferences;
import com.jws.collector.core.Endpoint;
import java.util.UUID;

public final class CollectorSettings {
    private final SharedPreferences preferences;
    public final String device;

    public CollectorSettings(Context context) {
        preferences = context.getSharedPreferences("jws-settings", Context.MODE_PRIVATE);
        String stored = preferences.getString("device", "");
        device = stored.isEmpty() ? "android-" + UUID.randomUUID() : stored;
        if (stored.isEmpty() && !preferences.edit().putString("device", device).commit()) {
            throw new IllegalStateException("设备标识未能保存，请检查本机存储");
        }
    }

    public String endpoint() { return preferences.getString("endpoint", ""); }
    public String token() { return preferences.getString("token", ""); }
    public int interval() { return preferences.getInt("interval", 15); }
    public boolean ready() { return !endpoint().isEmpty() && !token().isEmpty(); }
    public boolean notificationsEnabled() { return preferences.getBoolean("notificationsEnabled", false); }
    public boolean smsEnabled() { return preferences.getBoolean("smsEnabled", false); }
    public int notificationCount() { return preferences.getInt("notificationCount", 0); }
    public int smsCount() { return preferences.getInt("smsCount", 0); }
    public long lastEventAt() { return preferences.getLong("lastEventAt", 0); }

    public void setNotificationsEnabled(boolean enabled) { setFlag("notificationsEnabled", enabled); }
    public void setSmsEnabled(boolean enabled) { setFlag("smsEnabled", enabled); }
    private void setFlag(String name, boolean enabled) {
        if (!preferences.edit().putBoolean(name, enabled).commit()) throw new IllegalStateException("自动采集设置未能保存");
    }
    public synchronized void recordEvent(boolean sms) {
        String key = sms ? "smsCount" : "notificationCount";
        if (!preferences.edit().putInt(key, preferences.getInt(key, 0) + 1)
                .putLong("lastEventAt", System.currentTimeMillis()).commit()) throw new IllegalStateException("采集计数未能保存，记录仍在队列中");
    }

    public void save(String address, String key, String interval) {
        String endpoint = Endpoint.normalize(address);
        String token = Endpoint.token(key);
        int seconds = Endpoint.interval(interval);
        if (!preferences.edit().putString("endpoint", endpoint).putString("token", token)
                .putInt("interval", seconds).commit()) throw new IllegalStateException("设置未能保存，请检查本机存储");
    }
}
