package com.jws.collector;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;
import android.service.notification.StatusBarNotification;
import com.jws.collector.core.NoticeLedger;
import org.json.*;
import java.io.File;
import java.util.concurrent.*;

public final class PhoneReceiverService extends Service {
    public static final String START="com.jws.collector.PHONE_START",STOP="com.jws.collector.PHONE_STOP",CHANNEL="jws-phone-alerts-v1";
    private static final String CONNECTION_CHANNEL="jws-phone-connection-v1";
    public static volatile boolean active;
    public static volatile String status="手机提醒尚未开启";
    public static volatile long lastConnectedAt;
    public static volatile int received;
    private final ScheduledExecutorService worker=Executors.newSingleThreadScheduledExecutor();
    private final PhoneTransport transport=new PhoneTransport();
    private volatile boolean stopped;
    private boolean launched;
    private PhoneSettings settings;
    private NoticeLedger ledger;
    private int failures;
    private boolean notificationBlocked;
    public static void start(Context context) {context.startForegroundService(new Intent(context,PhoneReceiverService.class).setAction(START));}
    public static NoticeLedger ledger(Context context) throws Exception {return new NoticeLedger(new File(context.getFilesDir(),"phone-inbox"));}
    @Override public void onCreate(){super.onCreate();NotificationManager manager=getSystemService(NotificationManager.class);manager.createNotificationChannel(new NotificationChannel(CONNECTION_CHANNEL,"电脑提醒连接状态",NotificationManager.IMPORTANCE_LOW));manager.createNotificationChannel(new NotificationChannel(CHANNEL,"电脑发来的提醒",NotificationManager.IMPORTANCE_HIGH));Intent open=new Intent(this,MainActivity.class);PendingIntent pending=PendingIntent.getActivity(this,2401,open,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);PendingIntent stop=PendingIntent.getService(this,2402,new Intent(this,PhoneReceiverService.class).setAction(STOP),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);Notification notification=new Notification.Builder(this,CONNECTION_CHANNEL).setSmallIcon(R.drawable.ic_collector).setContentTitle("Jws 手机提醒连接").setContentText("自动接收电脑提醒；点击打开，或选择停止接收").setContentIntent(pending).setOngoing(true).addAction(new Notification.Action.Builder(null,"停止接收",stop).build()).build();if(Build.VERSION.SDK_INT>=34)startForeground(2400,notification,ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);else startForeground(2400,notification);}
    @Override public int onStartCommand(Intent intent,int flags,int startId){if(intent!=null&&STOP.equals(intent.getAction())){try{PhoneSettings.get(this).enabled(false);}catch(Exception ignored){}status="已停止接收电脑提醒";stopSelf();return START_NOT_STICKY;}if(!launched){launched=true;worker.execute(()->{try{settings=PhoneSettings.get(this);ledger=ledger(this);if(!settings.enabled()||!settings.paired()){stopSelf();return;}tick();}catch(Exception e){status="提醒凭据或存储不可用，请重新打开应用检查";stopSelf();}});}return START_STICKY;}
    private void tick(){if(stopped)return;try{
        if(!settings.enabled()){stopSelf();return;}active=true;notificationBlocked=false;processSaved();JSONObject response=transport.poll(settings);lastConnectedAt=System.currentTimeMillis();failures=0;JSONArray messages=response.getJSONArray("messages");for(int i=0;i<messages.length();i++){try{JSONObject packet=messages.getJSONObject(i);ledger.receive(packet.getString("id"),packet.toString());process(packet.getString("id"),true);}catch(Exception error){failures++;}}if(!response.optBoolean("enabled",true))status="电脑已暂停手机提醒";else if(notificationBlocked)status="通知权限或提醒渠道被关闭，请在系统中允许 Jws 通知";else status=failures==0?"连接正常 · 本次运行已发布 "+received+" 条提醒":"连接正常，部分提醒或回执将在重连后重试";
    }catch(Exception error){failures++;if(error instanceof PhoneTransport.TransportError&&((PhoneTransport.TransportError)error).status==401){status="连接已失效或手机时间异常，请重新配对检查";}else status="连接暂不可达，提醒与回执已保留，将自动重连";}
        if(!stopped)worker.schedule(this::tick,failures==0?1:Math.min(60,3L<<Math.min(failures-1,4)),TimeUnit.SECONDS);
    }
    private void processSaved() throws Exception {for(String id:ledger.ids()){if(stopped)return;try{process(id,false);}catch(Exception ignored){}}}
    private void process(String id,boolean offeredNow) throws Exception {
        JSONObject packet=new JSONObject(ledger.read(id));if(!settings.snapshot().optString("deviceId").equals(packet.optString("deviceId"))){ledger.discardExpired(id);return;}JSONObject notice=transport.decrypt(settings,packet);long current=System.currentTimeMillis()+settings.snapshot().optLong("serverOffset",0);if(notice.getLong("expiresAt")<=current){getSystemService(NotificationManager.class).cancel(id,2403);ledger.discardExpired(id);return;}
        if(!ledger.posted(id)){if(!offeredNow)return;NotificationManager manager=getSystemService(NotificationManager.class);NotificationChannel channel=manager.getNotificationChannel(CHANNEL);if(!manager.areNotificationsEnabled()||channel==null||channel.getImportance()==NotificationManager.IMPORTANCE_NONE){notificationBlocked=true;status="通知权限或提醒渠道被关闭，请在系统中允许 Jws 通知";transport.ack(settings,id,"blocked");return;}
            PendingIntent open=PendingIntent.getActivity(this,id.hashCode(),new Intent(this,PhoneNoticeActivity.class).putExtra("noticeId",id),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);Notification publicVersion=new Notification.Builder(this,CHANNEL).setSmallIcon(R.drawable.ic_collector).setContentTitle("Jws 新提醒").setContentText("解锁后查看内容").build();Notification notification=new Notification.Builder(this,CHANNEL).setSmallIcon(R.drawable.ic_collector).setContentTitle(notice.getString("title")).setContentText(notice.getString("body")).setStyle(new Notification.BigTextStyle().bigText(notice.getString("body"))).setContentIntent(open).setAutoCancel(true).setOnlyAlertOnce(true).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(publicVersion).build();manager.notify(id,2403,notification);
            boolean visible=false;for(StatusBarNotification n:manager.getActiveNotifications())if(id.equals(n.getTag())&&n.getId()==2403)visible=true;if(!visible){status="通知尚未在系统中确认显示，稍后重试";return;}ledger.markPosted(id);received++;
        }
        if(ledger.needsAck(id)){String state=ledger.opened(id)?"opened":"displayed";transport.ack(settings,id,state);ledger.markAcked(id,state);}
    }
    @Override public void onDestroy(){stopped=true;active=false;transport.cancel();worker.shutdownNow();stopForeground(STOP_FOREGROUND_REMOVE);super.onDestroy();}
    @Override public IBinder onBind(Intent intent){return null;}
}
