package com.jws.collector;

import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.*;
import android.hardware.display.*;
import android.media.*;
import android.media.projection.*;
import android.os.*;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.security.MessageDigest;
import java.util.Arrays;

public final class ScreenCaptureService extends Service {
    public static final String START = "com.jws.collector.START", STOP = "com.jws.collector.STOP";
    private static final int NOTIFICATION_ID = 1;
    private Collector collector;
    private HandlerThread thread;
    private Handler handler;
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private volatile boolean stopping;
    private long lastAttempt;
    private long intervalMillis;
    private byte[] lastDigest;
    private int width, height;
    private final MediaProjection.Callback callback = new MediaProjection.Callback() {
        @Override public void onStop() { finishCapture("系统已停止采集，请重新授权开始"); }
        @Override public void onCapturedContentResize(int width, int height) {
            if (!stopping && display != null) resize(width, height);
        }
    };

    @Override public void onCreate() {
        super.onCreate();
        collector = Collector.get(this);
        thread = new HandlerThread("jws-screen");
        thread.start();
        handler = new Handler(thread.getLooper());
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            handler.post(() -> finishCapture("已停止采集，待发送记录继续保留"));
            return START_NOT_STICKY;
        }
        if (stopping) return START_NOT_STICKY;
        if (!START.equals(intent.getAction()) || collector.captureActive) return START_NOT_STICKY;
        try {
            NotificationManager manager = getSystemService(NotificationManager.class);
            manager.createNotificationChannel(new NotificationChannel("capture", getString(R.string.capture_channel), NotificationManager.IMPORTANCE_LOW));
            PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, ScreenCaptureService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification notification = new Notification.Builder(this, "capture").setSmallIcon(R.drawable.ic_capture)
                    .setContentTitle(getString(R.string.app_name)).setContentText(getString(R.string.capture_notification))
                    .setContentIntent(open).setOngoing(true).setOnlyAlertOnce(true)
                    .addAction(new Notification.Action.Builder(null, getString(R.string.stop_capture), stop).build()).build();
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            Intent consent = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra("consent", Intent.class) : intent.getParcelableExtra("consent");
            int resultCode = intent.getIntExtra("resultCode", Activity.RESULT_CANCELED);
            if (resultCode != Activity.RESULT_OK || consent == null) throw new IllegalStateException();
            collector.captureActive = true;
            collector.captureMessage = "正在启动采集";
            collector.frames = 0;
            intervalMillis = collector.settings.interval() * 1000L;
            handler.post(() -> startProjection(resultCode, consent));
        } catch (Exception error) {
            handler.post(() -> finishCapture("采集未能启动，请重新授权"));
        }
        return START_NOT_STICKY;
    }

    private void startProjection(int resultCode, Intent consent) {
        if (stopping) return;
        try {
            projection = getSystemService(MediaProjectionManager.class).getMediaProjection(resultCode, consent);
            projection.registerCallback(callback, handler);
            int[] size = screenSize();
            int[] scaled = scaledSize(size[0], size[1]);
            width = scaled[0]; height = scaled[1];
            reader = newReader(width, height);
            // Exactly one virtual display per consent token. Rotation resizes this display.
            display = projection.createVirtualDisplay("Jws capture", width, height, getResources().getConfiguration().densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, handler);
            collector.captureMessage = "正在采集";
        } catch (Exception error) { finishCapture("系统未能建立采集会话，请重新授权"); }
    }

    private ImageReader newReader(int width, int height) {
        ImageReader next = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
        next.setOnImageAvailableListener(this::onFrame, handler);
        return next;
    }

    private void onFrame(ImageReader source) {
        if (stopping) return;
        try (Image image = source.acquireLatestImage()) {
            if (image == null) return;
            long now = SystemClock.elapsedRealtime();
            if (lastAttempt != 0 && now - lastAttempt < intervalMillis) return;
            lastAttempt = now;
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer pixels = plane.getBuffer();
            int pixelStride = plane.getPixelStride(), rowStride = plane.getRowStride();
            int imageWidth = image.getWidth(), imageHeight = image.getHeight();
            if (pixelStride != 4 || rowStride < imageWidth * 4) throw new IllegalStateException();
            // Copy only actual row pixels; padding must not affect the bitmap or its hash.
            int origin = pixels.position();
            ByteBuffer packed = ByteBuffer.allocate(imageWidth * imageHeight * 4);
            for (int y = 0; y < imageHeight; y++) {
                ByteBuffer row = pixels.duplicate();
                row.position(origin + y * rowStride);
                row.limit(origin + y * rowStride + imageWidth * 4);
                packed.put(row);
            }
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(packed.array());
            if (Arrays.equals(lastDigest, digest)) return;
            packed.rewind();
            Bitmap bitmap = Bitmap.createBitmap(imageWidth, imageHeight, Bitmap.Config.ARGB_8888);
            byte[] png;
            try (ByteArrayOutputStream encoded = new ByteArrayOutputStream()) {
                bitmap.copyPixelsFromBuffer(packed);
                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, encoded)) throw new IllegalStateException();
                png = encoded.toByteArray();
            } finally { bitmap.recycle(); }
            collector.files.addImage(collector.settings.device, png);
            lastDigest = digest;
            collector.frames++;
            collector.captureMessage = "正在采集";
            collector.imageSaved();
        } catch (Exception error) {
            collector.captureMessage = error instanceof java.io.IOException && error.getMessage() != null ?
                    error.getMessage() : "当前画面保存失败，稍后重试";
        }
    }

    private void resize(int rawWidth, int rawHeight) {
        int[] size = scaledSize(rawWidth, rawHeight);
        if (size[0] == width && size[1] == height) return;
        try {
            ImageReader next = newReader(size[0], size[1]);
            ImageReader previous = reader;
            display.setSurface(null);
            display.resize(size[0], size[1], getResources().getConfiguration().densityDpi);
            display.setSurface(next.getSurface());
            reader = next;
            width = size[0]; height = size[1];
            previous.close();
            lastDigest = null;
        } catch (Exception error) { finishCapture("画面尺寸切换失败，请重新授权采集"); }
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (Build.VERSION.SDK_INT < 34) handler.post(() -> {
            if (!stopping && display != null) { int[] size = screenSize(); resize(size[0], size[1]); }
        });
    }

    private int[] screenSize() {
        WindowManager windows = getSystemService(WindowManager.class);
        if (Build.VERSION.SDK_INT >= 30) {
            Rect bounds = windows.getMaximumWindowMetrics().getBounds();
            return new int[]{bounds.width(), bounds.height()};
        }
        DisplayMetrics metrics = new DisplayMetrics();
        windows.getDefaultDisplay().getRealMetrics(metrics);
        return new int[]{metrics.widthPixels, metrics.heightPixels};
    }

    private static int[] scaledSize(int width, int height) {
        double scale = Math.min(1.0, 1600.0 / Math.max(width, height));
        return new int[]{Math.max(2, (int)(width * scale) / 2 * 2), Math.max(2, (int)(height * scale) / 2 * 2)};
    }

    private void finishCapture(String message) {
        if (stopping) return;
        stopping = true;
        collector.captureActive = false;
        collector.captureMessage = message;
        release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void release() {
        if (display != null) { display.release(); display = null; }
        if (reader != null) { reader.close(); reader = null; }
        if (projection != null) {
            projection.unregisterCallback(callback);
            projection.stop();
            projection = null;
        }
    }

    @Override public void onDestroy() {
        if (handler != null) handler.post(() -> {
            if (!stopping) {
                stopping = true;
                collector.captureActive = false;
                collector.captureMessage = "采集服务已结束，请重新授权开始";
                release();
            }
            thread.quitSafely();
        });
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
