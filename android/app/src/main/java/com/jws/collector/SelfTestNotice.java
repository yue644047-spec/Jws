package com.jws.collector;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;

/** A fixed diagnostic notification that must return through the real system listener. */
public final class SelfTestNotice {
    public static final String TAG = "jws-auto-self-test";
    public static void post(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("auto-self-test", "自动采集检查", NotificationManager.IMPORTANCE_DEFAULT));
        manager.notify(TAG, 2, new Notification.Builder(context, "auto-self-test")
                .setSmallIcon(R.drawable.ic_capture).setContentTitle("Jws 自动采集检查")
                .setContentText("本机测试通知：检查通知授权、手机队列和电脑接收是否连通。")
                .setAutoCancel(true).build());
    }
}
