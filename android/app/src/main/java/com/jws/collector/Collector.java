package com.jws.collector;

import android.content.Context;
import com.jws.collector.core.*;
import java.io.IOException;
import java.util.concurrent.*;

/** One serial sender per app process; the capture thread only commits local files. */
public final class Collector {
    public interface Completion { void done(boolean success); }
    private static Collector instance;
    public final CollectorSettings settings;
    public final FileOutbox files;
    private final Context context;
    private final HubTransport transport;
    private final DeliveryQueue delivery;
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private final ExecutorService eventWriter = Executors.newSingleThreadExecutor();
    public volatile String message = "填写电脑接收地址后即可上报";
    public volatile String captureMessage = "已停止";
    public volatile String autoMessage = "开启通知或短信自动采集后，新内容会自动保存和上报";
    public volatile boolean captureActive;
    public volatile int frames, pending, blocked, sent;

    public static synchronized Collector get(Context context) {
        if (instance == null) {
            try { instance = new Collector(context.getApplicationContext()); }
            catch (IOException error) { throw new IllegalStateException("手机存储暂不可用，原始文件已保留", error); }
        }
        return instance;
    }

    private Collector(Context context) throws IOException {
        this.context = context;
        settings = new CollectorSettings(context);
        files = new FileOutbox(context.getFilesDir().toPath().resolve("outbox"));
        transport = new HubTransport(settings, files);
        delivery = new DeliveryQueue(files, transport);
        worker.scheduleWithFixedDelay(() -> sync(false), 0, 5, TimeUnit.SECONDS);
        SyncJobService.schedule(context);
    }

    public void save(String endpoint, String token, String interval, boolean check, Completion completion) {
        // Validate before queueing so the UI can report a field error immediately.
        Endpoint.normalize(endpoint); Endpoint.token(token); Endpoint.interval(interval);
        worker.execute(() -> {
            boolean success = false;
            try {
                settings.save(endpoint, token, interval);
                delivery.retryNow();
                message = check ? transport.check() : "设置已保存，采集间隔在下次开始时生效";
                SyncJobService.schedule(context);
                success = true;
            } catch (Exception error) { message = "设置保存未完成，请检查本机存储"; }
            if (completion != null) completion.done(success);
        });
    }

    public void addText(String text, Completion completion) {
        worker.execute(() -> {
            boolean success = false;
            try {
                files.addText(settings.device, text);
                message = "已保存到手机";
                refresh();
                SyncJobService.schedule(context);
                success = true;
            } catch (Exception error) { message = error.getMessage() == null ? "本地保存未完成" : error.getMessage(); }
            if (completion != null) completion.done(success);
            if (success) sync(false);
        });
    }

    public void imageSaved() {
        worker.execute(() -> {
            try { refresh(); SyncJobService.schedule(context); }
            catch (IOException error) { message = "读取本地队列失败，原文件已保留"; }
        });
    }

    public void captureEvent(QueueRecord event, Completion completion) {
        eventWriter.execute(() -> {
            boolean saved = false;
            try {
                boolean sms = event != null && event.app.equals("sms");
                if (event != null && (sms ? settings.smsEnabled() : settings.notificationsEnabled())) {
                    saved = files.addEvent(event);
                    if (saved) {
                        settings.recordEvent(sms);
                        autoMessage = sms ? "新短信已自动保存" : "新通知已自动保存";
                        refresh();
                        SyncJobService.schedule(context);
                        requestSync(false, null);
                    }
                }
            } catch (Exception error) {
                autoMessage = error.getMessage() == null ? "自动采集保存未完成，请检查手机存储" : error.getMessage();
            } finally { if (completion != null) completion.done(saved); }
        });
    }

    public void requestSync(boolean force, Completion completion) {
        worker.execute(() -> {
            boolean success = sync(force);
            if (completion != null) completion.done(success);
        });
    }

    private boolean sync(boolean force) {
        try {
            if (force) delivery.retryNow();
            if (!settings.ready()) { refresh(); return false; }
            DeliveryQueue.Result result = delivery.flush(System.currentTimeMillis());
            sent += result.sent;
            pending = result.remaining;
            blocked = result.blocked;
            if (!result.error.isEmpty()) message = result.error;
            else if (result.sent > 0) message = "电脑已确认接收 " + result.sent + " 条";
            return result.error.isEmpty();
        } catch (Exception error) {
            message = "本地队列暂不可用，原始文件已保留";
            return false;
        }
    }

    private void refresh() throws IOException {
        var rows = files.list();
        pending = rows.size();
        int count = 0;
        for (QueueRecord row : rows) if (row.blocked) count++;
        blocked = count;
    }
}
