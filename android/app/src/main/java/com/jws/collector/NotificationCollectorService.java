package com.jws.collector;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import com.jws.collector.core.CapturedEvent;
import com.jws.collector.core.QueueRecord;
import java.util.List;

public final class NotificationCollectorService extends NotificationListenerService {
    public static volatile boolean connected;

    public static boolean hasAccess(Context context) {
        return context.getSystemService(NotificationManager.class).isNotificationListenerAccessGranted(
                new ComponentName(context, NotificationCollectorService.class));
    }

    public static void rebind(Context context) {
        if (hasAccess(context)) requestRebind(new ComponentName(context, NotificationCollectorService.class));
    }

    @Override public void onListenerConnected() {
        connected = true;
        try {
            if (!Collector.get(this).settings.notificationsEnabled()) return;
            StatusBarNotification[] active = getActiveNotifications();
            if (active != null) for (StatusBarNotification event : active) capture(event);
        } catch (Exception error) { report("通知连接已建立，读取当前通知未完成"); }
    }

    @Override public void onListenerDisconnected() {
        connected = false;
        try { if (Collector.get(this).settings.notificationsEnabled()) rebind(this); }
        catch (Exception ignored) { }
    }

    @Override public void onDestroy() { connected = false; super.onDestroy(); }
    @Override public void onNotificationPosted(StatusBarNotification event) { capture(event); }

    private void capture(StatusBarNotification event) {
        if (event == null || (getPackageName().equals(event.getPackageName()) && !SelfTestNotice.TAG.equals(event.getTag()))) return;
        try {
            Collector collector = Collector.get(this);
            if (!collector.settings.notificationsEnabled()) return;
            Bundle extras = event.getNotification().extras;
            if (extras == null) return;
            String title = text(extras, Notification.EXTRA_TITLE);
            String body = text(extras, Notification.EXTRA_BIG_TEXT);
            if (body.isEmpty()) body = text(extras, Notification.EXTRA_TEXT);
            if (body.isEmpty()) {
                CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
                if (lines != null) body = android.text.TextUtils.join("\n", lines);
            }
            if (body.isEmpty()) {
                android.os.Parcelable[] messageBundles = extras.getParcelableArray(Notification.EXTRA_MESSAGES);
                List<Notification.MessagingStyle.Message> messages = messageBundles == null ? null :
                        Notification.MessagingStyle.Message.getMessagesFromBundleArray(messageBundles);
                if (messages != null && !messages.isEmpty()) {
                    Notification.MessagingStyle.Message latest = messages.get(messages.size() - 1);
                    if (latest.getText() != null) body = latest.getText().toString();
                }
            }
            QueueRecord row = CapturedEvent.notification(collector.settings.device, event.getPackageName(),
                    event.getKey(), event.getPostTime(), title, body);
            if (row == null) collector.autoMessage = "部分通知没有提供可读文字，请检查系统或来源应用的内容隐藏设置";
            else collector.captureEvent(row, null);
        } catch (Exception error) { report("本次通知读取未完成，请检查通知使用权与本机存储"); }
    }

    private static String text(Bundle extras, String key) {
        CharSequence value = extras.getCharSequence(key);
        return value == null ? "" : value.toString();
    }
    private void report(String message) {
        try { Collector.get(this).autoMessage = message; } catch (Exception ignored) { }
    }
}
