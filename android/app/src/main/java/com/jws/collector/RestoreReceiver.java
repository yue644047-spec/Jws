package com.jws.collector;

import android.content.*;

public final class RestoreReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction()) &&
                !Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) return;
        try { if(PhoneSettings.get(context).enabled()&&PhoneSettings.get(context).paired())PhoneReceiverService.start(context); }
        catch(Exception ignored) {PhoneReceiverService.status="自动连接未能恢复，请打开 Jws 后重试";}
        try {
            Collector collector = Collector.get(context);
            SyncJobService.schedule(context);
            if (collector.settings.notificationsEnabled()) NotificationCollectorService.rebind(context);
        } catch (Exception ignored) { }
    }
}
