package com.jws.collector;

import android.Manifest;
import android.content.*;
import android.content.pm.PackageManager;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import com.jws.collector.core.CapturedEvent;

/** Receives new SMS broadcasts only. It does not change the default SMS app or read its database. */
public final class SmsReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction()) ||
                context.checkSelfPermission(Manifest.permission.RECEIVE_SMS) != PackageManager.PERMISSION_GRANTED) return;
        PendingResult pending = goAsync();
        boolean handedOff = false;
        try {
            Collector collector = Collector.get(context);
            if (!collector.settings.smsEnabled()) return;
            SmsMessage[] parts = Telephony.Sms.Intents.getMessagesFromIntent(intent);
            if (parts == null || parts.length == 0) return;
            StringBuilder text = new StringBuilder();
            for (SmsMessage part : parts) if (part != null && part.getMessageBody() != null) text.append(part.getMessageBody());
            SmsMessage first = parts[0];
            if (first == null || text.length() == 0) return;
            String sender = first.getOriginatingAddress();
            int subscription = intent.getIntExtra("subscription", -1);
            collector.captureEvent(CapturedEvent.sms(collector.settings.device, sender == null ? "未知号码" : sender,
                    text.toString(), first.getTimestampMillis(), subscription), saved -> pending.finish());
            handedOff = true;
        } catch (Exception error) {
            try { Collector.get(context).autoMessage = "新短信接收未完成，请检查短信权限与本机存储"; }
            catch (Exception ignored) { }
        } finally { if (!handedOff) pending.finish(); }
    }
}
