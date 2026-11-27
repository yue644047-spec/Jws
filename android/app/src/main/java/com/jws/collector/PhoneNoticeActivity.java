package com.jws.collector;
import android.app.Activity;
import android.os.Bundle;
import android.widget.*;
import com.jws.collector.core.NoticeLedger;
import org.json.JSONObject;

/** Only the immutable notification PendingIntent can open this unexported activity. */
public final class PhoneNoticeActivity extends Activity {
    @Override public void onCreate(Bundle state){super.onCreate(state);LinearLayout body=new LinearLayout(this);body.setOrientation(LinearLayout.VERTICAL);body.setPadding(32,50,32,32);ScrollView scroll=new ScrollView(this);scroll.addView(body);setContentView(scroll);TextView title=new TextView(this),text=new TextView(this),receipt=new TextView(this);title.setTextSize(23);text.setTextSize(17);title.setPadding(0,0,0,24);body.addView(title);body.addView(text);body.addView(receipt);Button close=new Button(this);close.setText("返回");close.setOnClickListener(v->finish());body.addView(close);
        try{String id=getIntent().getStringExtra("noticeId");NoticeLedger ledger=PhoneReceiverService.ledger(this);PhoneSettings settings=PhoneSettings.get(this);PhoneTransport transport=new PhoneTransport();JSONObject notice=transport.decrypt(settings,new JSONObject(ledger.read(id)));title.setText(notice.getString("title"));text.setText(notice.getString("body"));ledger.markOpened(id);receipt.setText("已在手机打开，正在回传确认");new Thread(()->{try{transport.ack(settings,id,"opened");ledger.markAcked(id,"opened");runOnUiThread(()->receipt.setText("电脑已确认打开回执"));}catch(Exception error){runOnUiThread(()->receipt.setText("打开记录已保留，恢复连接后补发回执"));}},"jws-notice-receipt").start();}catch(Exception error){title.setText("提醒记录暂不可用");text.setText("请返回 Jws 检查配对与本地存储，原件未被删除。");}
    }
}
