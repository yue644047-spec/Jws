package com.jws.collector;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import com.jws.collector.core.PhoneEndpoint;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;

public final class MainActivity extends Activity {
    private static final int CAPTURE_REQUEST = 101, NOTIFICATION_REQUEST = 102, SMS_REQUEST = 103, SELF_TEST_REQUEST = 104;
    private static final int PHONE_IMPORT_REQUEST=105,PHONE_NOTIFICATION_REQUEST=106;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private Collector collector;
    private EditText endpoint, token, interval, content;
    private TextView captureStatus, queueStatus, message;
    private TextView automaticStatus;
    private Switch notifications, sms;
    private boolean updatingAutomatic;
    private EditText phoneServer,phoneCode;
    private TextView phoneStatus;
    private Switch phoneEnabled;
    private Button phonePair;
    private boolean updatingPhone,pairingPhone;
    private Button start, stop, submit;
    private boolean awaitingConsent;
    private boolean preparingCapture;
    private long awaitingStartUntil;
    private final Runnable refresh = new Runnable() {
        @Override public void run() { updateView(); ui.postDelayed(this, 1000); }
    };

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        try { collector = Collector.get(this); }
        catch (Exception error) {
            TextView failure = new TextView(this);
            failure.setText("本地存储暂不可用，原文件已保留。请检查存储空间后重新打开应用。");
            failure.setPadding(dp(24), dp(60), dp(24), dp(24));
            setContentView(failure);
            return;
        }
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Color.rgb(245, 247, 252));
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                var bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets;
        });
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(22), dp(22), dp(22), dp(30));
        scroll.addView(body);
        label(body, "Jws 手机助手", 28, true);
        label(body, "采集资料，接收电脑提醒", 15, false);

        LinearLayout phone=section(body,"接收电脑提醒");
        label(phone,"导入电脑生成的配对文件，或填写服务地址与配对码。完成一次配对后自动重连，无需每天填写地址。",14,false);
        phoneServer=field(phone,"电脑公网 HTTPS 根地址，或局域网地址",InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_URI,false);
        phoneCode=field(phone,"电脑生成的22位一次性配对码",InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD,false);
        LinearLayout phoneActions=actions(phone);
        button(phoneActions,"导入配对文件",()->{Intent pick=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");startActivityForResult(pick,PHONE_IMPORT_REQUEST);});
        phonePair=button(phoneActions,"配对并开启",this::pairPhone);
        phoneEnabled=new Switch(this);phoneEnabled.setText("自动接收电脑提醒（常驻连接）");phoneEnabled.setTextSize(16);phone.addView(phoneEnabled);
        phoneEnabled.setOnCheckedChangeListener((view,enabled)->{if(updatingPhone)return;try{PhoneSettings settings=PhoneSettings.get(this);if(enabled){if(!settings.paired()){PhoneReceiverService.status="请先导入配对文件或填写配对码";updateView();return;}settings.enabled(true);startPhoneReceiver();}else{settings.enabled(false);stopService(new Intent(this,PhoneReceiverService.class));PhoneReceiverService.status="已停止接收电脑提醒";}}catch(Exception e){PhoneReceiverService.status="提醒设置暂不可用，原记录保留";}updateView();});
        phoneStatus=label(phone,"尚未配对",14,false);
        button(phone,"通知与后台设置",()->startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.fromParts("package",getPackageName(),null))));
        label(phone,"开启后显示常驻连接通知。请在 OPPO 设置中允许 Jws 后台运行；系统强行停止应用后需重新打开。此通道通过网络连接接收提醒，未接入厂商系统推送。",13,false);
        try{phoneServer.setText(PhoneSettings.get(this).snapshot().optString("server",collector.settings.endpoint()));}catch(Exception ignored){}

        LinearLayout automatic = section(body, "自动采集");
        label(automatic, "一次授权后，新通知和新短信会自行保存、上报，无需逐条操作。", 15, false);
        notifications = new Switch(this);
        notifications.setText("自动收集通知");
        notifications.setTextSize(17);
        notifications.setPadding(0, dp(8), 0, dp(8));
        automatic.addView(notifications, new LinearLayout.LayoutParams(-1, -2));
        notifications.setOnCheckedChangeListener((view, enabled) -> {
            if (updatingAutomatic) return;
            try {
                collector.settings.setNotificationsEnabled(enabled);
                if (enabled) {
                    if (NotificationCollectorService.hasAccess(this)) NotificationCollectorService.rebind(this);
                    else openNotificationSettings();
                }
            } catch (Exception error) { collector.autoMessage = "通知采集设置未完成，请检查系统授权"; }
            updateView();
        });
        sms = new Switch(this);
        sms.setText("自动收集新短信");
        sms.setTextSize(17);
        sms.setPadding(0, dp(8), 0, dp(8));
        automatic.addView(sms, new LinearLayout.LayoutParams(-1, -2));
        sms.setOnCheckedChangeListener((view, enabled) -> {
            if (updatingAutomatic) return;
            try {
                if (!enabled) collector.settings.setSmsEnabled(false);
                else if (checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED) collector.settings.setSmsEnabled(true);
                else requestPermissions(new String[]{Manifest.permission.RECEIVE_SMS}, SMS_REQUEST);
            } catch (Exception error) { collector.autoMessage = "短信采集设置未完成，请检查系统权限"; }
            updateView();
        });
        automaticStatus = label(automatic, "", 14, false);
        LinearLayout automaticActions = actions(automatic);
        button(automaticActions, "通知使用权", this::openNotificationSettings);
        button(automaticActions, "应用与后台设置", () -> startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", getPackageName(), null))));
        button(automatic, "检查自动采集", this::selfTest);
        label(automatic, "通知使用权需在系统中允许 Jws。短信只接收授权后新到的内容；部分系统会隐藏验证码或限制短信权限。OPPO 还需允许应用后台运行。", 13, false);

        LinearLayout connection = section(body, "电脑连接");
        endpoint = field(connection, "接收根地址，例如 http://192.168.1.10:7788", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false);
        token = field(connection, "电脑配置中的接收密钥", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, false);
        LinearLayout connectionActions = actions(connection);
        button(connectionActions, "保存设置", () -> save(false, null));
        button(connectionActions, "测试连接", () -> save(true, null));

        LinearLayout capture = section(body, "屏幕采集");
        captureStatus = label(capture, "已停止", 15, true);
        interval = field(capture, "采集间隔（秒，5–3600）", InputType.TYPE_CLASS_NUMBER, false);
        label(capture, "每次开始都需系统授权。跨应用采集时，请在系统弹窗中选择整个屏幕；默认每 15 秒保存变化的画面。", 14, false);
        LinearLayout captureActions = actions(capture);
        start = button(captureActions, "开始采集", this::requestCapture);
        stop = button(captureActions, "停止", () -> startService(new Intent(this, ScreenCaptureService.class).setAction(ScreenCaptureService.STOP)));
        label(capture, "采集期间显示系统提示和常驻通知。锁屏、受保护页面与未显示的历史消息需按设备验证。", 13, false);

        LinearLayout note = section(body, "随手记录");
        content = field(note, "输入、粘贴，或从其他应用分享文字到这里", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true);
        LinearLayout noteActions = actions(note);
        button(noteActions, "粘贴", this::paste);
        submit = button(noteActions, "保存并上报", () -> {
            String text = content.getText().toString();
            submit.setEnabled(false);
            collector.addText(text, success -> runOnUiThread(() -> {
                if (isDestroyed()) return;
                submit.setEnabled(true);
                if (success && content.getText().toString().equals(text)) content.setText("");
                updateView();
            }));
        });

        LinearLayout delivery = section(body, "发送状态");
        queueStatus = label(delivery, "", 15, true);
        message = label(delivery, "", 14, false);
        button(delivery, "立即补发", () -> {
            collector.message = "正在检查本地队列";
            collector.requestSync(true, null);
            updateView();
        });
        label(delivery, "电脑确认后才清理手机记录。未采集到的画面无法补发；系统挂起或重启后，重新打开应用可继续发送已保存记录。", 13, false);
        setContentView(scroll);

        endpoint.setText(state == null ? collector.settings.endpoint() : state.getString("endpoint", ""));
        token.setText(state == null ? collector.settings.token() : state.getString("token", ""));
        interval.setText(state == null ? Integer.toString(collector.settings.interval()) : state.getString("interval", "15"));
        if (state != null) {
            content.setText(state.getString("content", ""));
            awaitingConsent = state.getBoolean("awaitingConsent");
        } else acceptShare(getIntent());
        updateView();
    }

    private void save(boolean check, Collector.Completion completion) {
        try {
            collector.message = check ? "正在保存并测试连接" : "正在保存设置";
            collector.save(endpoint.getText().toString(), token.getText().toString(), interval.getText().toString(), check, completion);
        } catch (IllegalArgumentException error) {
            collector.message = error.getMessage();
            if (completion != null) completion.done(false);
        }
        updateView();
    }

    private void pairPhone(){if(pairingPhone)return;final String server,code;try{server=PhoneEndpoint.normalize(phoneServer.getText().toString());code=phoneCode.getText().toString().trim();if(!code.matches("[A-Za-z0-9_-]{22}"))throw new IllegalArgumentException("请导入配对文件，或输入电脑生成的22位配对码");}catch(Exception error){PhoneReceiverService.status=error.getMessage();updateView();return;}
        pairingPhone=true;phonePair.setEnabled(false);PhoneReceiverService.status="正在与电脑完成加密配对";updateView();
        new Thread(()->{boolean success=false;try{new PhoneTransport().pair(PhoneSettings.get(this),server,code,(Build.MANUFACTURER+" "+Build.MODEL).trim());PhoneReceiverService.status="配对成功，正在启动手机提醒";success=true;}catch(Exception error){PhoneReceiverService.status=error instanceof PhoneTransport.TransportError?error.getMessage():"配对未完成，请核对地址、配对码与有效期";}final boolean paired=success;runOnUiThread(()->{if(isDestroyed())return;pairingPhone=false;phonePair.setEnabled(true);if(paired){phoneCode.setText("");startPhoneReceiver();}updateView();});},"jws-phone-pair").start();
    }
    private void startPhoneReceiver(){try{if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED){requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS},PHONE_NOTIFICATION_REQUEST);return;}PhoneReceiverService.start(this);}catch(Exception error){PhoneReceiverService.status="连接服务未能启动，请允许后台运行后重试";}}
    private void importPhonePair(Uri uri){try(InputStream input=getContentResolver().openInputStream(uri);ByteArrayOutputStream output=new ByteArrayOutputStream()){if(input==null)throw new IOException();byte[] buffer=new byte[1024];int count;while((count=input.read(buffer))!=-1){if(output.size()+count>4096)throw new IOException();output.write(buffer,0,count);}JSONObject pair=new JSONObject(new String(output.toByteArray(),StandardCharsets.UTF_8));if(!"jws-mobile-pair-v1".equals(pair.optString("protocol"))||!pair.optString("pairingCode").matches("[A-Za-z0-9_-]{22}"))throw new IOException();phoneServer.setText(PhoneEndpoint.normalize(pair.getString("endpoint")));phoneCode.setText(pair.getString("pairingCode"));PhoneReceiverService.status="配对信息已填入，请核对地址并点击“配对并开启”";}catch(Exception error){PhoneReceiverService.status="无法读取有效配对文件，请从电脑重新生成";}updateView();}

    private void requestCapture() {
        if (collector.captureActive || awaitingConsent || preparingCapture) return;
        preparingCapture = true;
        save(false, success -> runOnUiThread(() -> {
            if (isDestroyed()) return;
            preparingCapture = false;
            if (!success) { updateView(); return; }
            awaitingConsent = true;
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_REQUEST);
            } else launchConsent();
        }));
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if(code==PHONE_NOTIFICATION_REQUEST){if(Build.VERSION.SDK_INT<33||checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)==PackageManager.PERMISSION_GRANTED)startPhoneReceiver();else{try{PhoneSettings.get(this).enabled(false);}catch(Exception ignored){}PhoneReceiverService.status="系统未允许显示通知；配对已保留，请到应用通知设置中允许";}updateView();}
        // Notification permission is optional; the system still exposes the active FGS.
        if (code == NOTIFICATION_REQUEST) launchConsent();
        if (code == SMS_REQUEST && collector != null) {
            boolean granted = checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED;
            try { collector.settings.setSmsEnabled(granted); }
            catch (Exception error) { collector.autoMessage = "短信采集设置保存失败"; }
            collector.autoMessage = granted ? "已开启新短信自动采集" : "系统未授予短信权限，请到应用权限检查；部分系统或安装来源会限制此权限";
            updateView();
        }
        if (code == SELF_TEST_REQUEST && collector != null) {
            if (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) selfTest();
            else collector.autoMessage = "测试通知未获准显示；自动监听其他 App 通知仍以通知使用权为准";
            updateView();
        }
    }

    private void selfTest() {
        if (!collector.settings.notificationsEnabled() || !NotificationCollectorService.hasAccess(this)) {
            collector.autoMessage = "请先开启自动收集通知，并在系统中允许 Jws 的通知使用权";
            updateView(); return;
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, SELF_TEST_REQUEST); return;
        }
        try {
            SelfTestNotice.post(this);
            collector.autoMessage = "测试通知已交给系统；采集数增加后会自动上报电脑";
        } catch (Exception error) { collector.autoMessage = "测试通知未能显示，请检查应用通知权限"; }
        updateView();
    }

    private void openNotificationSettings() {
        try { startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)); }
        catch (Exception error) { collector.autoMessage = "无法打开通知使用权，请在系统设置中搜索通知使用权并选择 Jws"; }
    }

    private void launchConsent() {
        try { startActivityForResult(getSystemService(MediaProjectionManager.class).createScreenCaptureIntent(), CAPTURE_REQUEST); }
        catch (Exception error) {
            awaitingConsent = false;
            collector.captureMessage = "无法打开系统屏幕采集授权";
        }
        updateView();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if(request==PHONE_IMPORT_REQUEST){if(result==RESULT_OK&&data!=null&&data.getData()!=null)importPhonePair(data.getData());return;}
        if (request != CAPTURE_REQUEST || collector == null) return;
        awaitingConsent = false;
        if (result == RESULT_OK && data != null) {
            try {
                awaitingStartUntil = SystemClock.elapsedRealtime() + 10000;
                startForegroundService(new Intent(this, ScreenCaptureService.class).setAction(ScreenCaptureService.START)
                        .putExtra("resultCode", result).putExtra("consent", data));
            } catch (Exception error) {
                awaitingStartUntil = 0;
                collector.captureMessage = "采集服务未能启动，请重新尝试";
            }
        } else collector.captureMessage = "未授权屏幕采集，随手记录仍可使用";
        updateView();
    }

    private void paste() {
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        if (clipboard.hasPrimaryClip() && clipboard.getPrimaryClip() != null && clipboard.getPrimaryClip().getItemCount() > 0) {
            CharSequence value = clipboard.getPrimaryClip().getItemAt(0).coerceToText(this);
            if (value != null) content.setText(value.toString());
        }
    }

    @Override protected void onNewIntent(Intent intent) { super.onNewIntent(intent); setIntent(intent); acceptShare(intent); }
    private void acceptShare(Intent intent) {
        if (content == null || intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (text != null) {
            if (!content.getText().toString().isEmpty()) content.append("\n");
            content.append(text);
            collector.message = "分享内容已填入，点击保存并上报";
        }
    }

    private void updateView() {
        if (collector == null || captureStatus == null) return;
        updatingAutomatic = true;
        notifications.setChecked(collector.settings.notificationsEnabled());
        sms.setChecked(collector.settings.smsEnabled());
        updatingAutomatic = false;
        if(phoneStatus!=null)try{PhoneSettings settings=PhoneSettings.get(this);updatingPhone=true;phoneEnabled.setChecked(settings.enabled());updatingPhone=false;phoneStatus.setText((settings.paired()?"已配对 · "+settings.snapshot().optString("server"):"尚未配对")+"\n"+PhoneReceiverService.status+(PhoneReceiverService.lastConnectedAt>0?"\n最近连接："+android.text.format.DateFormat.format("MM-dd HH:mm:ss",PhoneReceiverService.lastConnectedAt):""));}catch(Exception error){updatingPhone=false;phoneStatus.setText("提醒凭据不可用，原件已保留");}
        String notificationState = !collector.settings.notificationsEnabled() ? "已关闭" :
                !NotificationCollectorService.hasAccess(this) ? "等待系统允许通知使用权" :
                NotificationCollectorService.connected ? "已连接，自动接收" : "已授权，等待系统连接";
        String smsState = !collector.settings.smsEnabled() ? "已关闭" :
                checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED ? "已授权，自动接收" : "短信权限已被收回";
        automaticStatus.setText("通知：" + notificationState + "\n短信：" + smsState +
                "\n累计采集：通知 " + collector.settings.notificationCount() + " · 短信 " + collector.settings.smsCount() +
                "\n" + collector.autoMessage);
        boolean starting = !collector.captureActive && SystemClock.elapsedRealtime() < awaitingStartUntil;
        captureStatus.setText((preparingCapture ? "正在准备采集" : awaitingConsent ? "等待系统授权" : starting ? "正在启动采集" : collector.captureMessage) + " · 本次已保存 " + collector.frames + " 帧");
        queueStatus.setText("待发送 " + collector.pending + " · 本次已送达 " + collector.sent + (collector.blocked > 0 ? "\n需检查后重试 " + collector.blocked + " 条" : ""));
        message.setText(collector.message);
        start.setEnabled(!collector.captureActive && !preparingCapture && !awaitingConsent && !starting);
        stop.setEnabled(collector.captureActive || starting);
    }

    @Override protected void onResume() {
        super.onResume();
        ui.removeCallbacks(refresh);
        if (collector != null) {
            try{if(PhoneSettings.get(this).enabled()&&PhoneSettings.get(this).paired()&&!PhoneReceiverService.active&&(Build.VERSION.SDK_INT<33||checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)==PackageManager.PERMISSION_GRANTED))startPhoneReceiver();}catch(Exception ignored){}
            if (collector.settings.notificationsEnabled() && !NotificationCollectorService.connected) {
                try { NotificationCollectorService.rebind(this); } catch (Exception ignored) { }
            }
            ui.post(refresh);
        }
    }
    @Override protected void onPause() { ui.removeCallbacks(refresh); super.onPause(); }
    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (content == null) return;
        out.putString("endpoint", endpoint.getText().toString());
        out.putString("token", token.getText().toString());
        out.putString("interval", interval.getText().toString());
        out.putString("content", content.getText().toString());
        out.putBoolean("awaitingConsent", awaitingConsent);
    }

    private LinearLayout section(LinearLayout parent, String title) {
        LinearLayout section = new LinearLayout(this);
        section.setOrientation(LinearLayout.VERTICAL);
        section.setPadding(dp(16), dp(14), dp(16), dp(16));
        section.setBackgroundColor(Color.WHITE);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(18);
        parent.addView(section, layout);
        label(section, title, 18, true);
        return section;
    }
    private TextView label(LinearLayout parent, String value, int size, boolean bold) {
        TextView text = new TextView(this);
        text.setText(value); text.setTextSize(size); text.setTextColor(Color.rgb(35, 49, 73));
        if (bold) text.setTypeface(null, android.graphics.Typeface.BOLD);
        text.setPadding(0, dp(5), 0, dp(7));
        parent.addView(text, new LinearLayout.LayoutParams(-1, -2));
        return text;
    }
    private EditText field(LinearLayout parent, String hint, int type, boolean multiline) {
        EditText field = new EditText(this);
        field.setHint(hint); field.setTextSize(15); field.setInputType(type);
        field.setSingleLine(!multiline);
        field.setSaveEnabled(false);
        field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        if (multiline) { field.setMinLines(4); field.setGravity(Gravity.TOP); }
        parent.addView(field, new LinearLayout.LayoutParams(-1, -2));
        return field;
    }
    private LinearLayout actions(LinearLayout parent) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        parent.addView(row, new LinearLayout.LayoutParams(-1, -2));
        return row;
    }
    private Button button(LinearLayout parent, String title, Runnable action) {
        Button button = new Button(this);
        button.setText(title); button.setTextSize(14); button.setAllCaps(false);
        button.setOnClickListener(view -> action.run());
        parent.addView(button, new LinearLayout.LayoutParams(-2, -2));
        return button;
    }
    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
