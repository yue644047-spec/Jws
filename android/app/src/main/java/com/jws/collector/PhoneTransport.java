package com.jws.collector;
import com.jws.collector.core.PhoneCrypto;
import com.jws.collector.core.PhoneEndpoint;
import org.json.*;
import java.io.*;
import java.net.*;

public final class PhoneTransport {
    public static final class TransportError extends IOException { public final int status;TransportError(int status,String message){super(message);this.status=status;} }
    private volatile HttpURLConnection active;
    public void cancel(){HttpURLConnection current=active;if(current!=null)current.disconnect();}
    private JSONObject request(String endpoint,String path,String token,String proof,JSONObject body) throws Exception {
        HttpURLConnection connection=(HttpURLConnection)new URL(PhoneEndpoint.normalize(endpoint)+path).openConnection();active=connection;
        try{connection.setInstanceFollowRedirects(false);connection.setConnectTimeout(8000);connection.setReadTimeout(22000);connection.setRequestProperty("Accept","application/json");if(!token.isEmpty())connection.setRequestProperty("Authorization","Bearer "+token);if(!proof.isEmpty())connection.setRequestProperty("X-Jws-Proof",proof);
            if(body!=null){byte[] bytes=PhoneCrypto.utf8(body.toString());connection.setRequestMethod("POST");connection.setRequestProperty("Content-Type","application/json; charset=utf-8");connection.setDoOutput(true);connection.setFixedLengthStreamingMode(bytes.length);try(OutputStream out=connection.getOutputStream()){out.write(bytes);}}
            int code=connection.getResponseCode();if(code<200||code>=300)throw new TransportError(code,code==401?"连接校验失败，请检查配对与手机时间":code==403?"接收地址拒绝访问":code==409?"连接已变化，请稍后重试":code==429?"请求过快，稍后重试":"接收服务返回错误："+code);
            try(InputStream input=connection.getInputStream();ByteArrayOutputStream output=new ByteArrayOutputStream()){byte[] buffer=new byte[4096];int n;while((n=input.read(buffer))!=-1){if(output.size()+n>400000)throw new IOException("提醒响应过大");output.write(buffer,0,n);}return new JSONObject(PhoneCrypto.text(output.toByteArray()));}
        }finally{active=null;connection.disconnect();}
    }
    private static JSONObject envelope(PhoneCrypto.Envelope e) throws Exception {return new JSONObject().put("v",1).put("iv",e.iv).put("ciphertext",e.ciphertext).put("tag",e.tag);}
    private static PhoneCrypto.Envelope envelope(JSONObject e) throws Exception {if(e.getInt("v")!=1)throw new IOException("加密协议不匹配");return new PhoneCrypto.Envelope(e.getString("iv"),e.getString("ciphertext"),e.getString("tag"));}
    public void pair(PhoneSettings settings,String server,String code,String label) throws Exception {
        server=PhoneEndpoint.normalize(server);code=code.trim();if(!code.matches("[A-Za-z0-9_-]{22}"))throw new IOException("配对码应为电脑生成的22位字符");String id=PhoneCrypto.pairId(code);JSONObject saved=settings.snapshot(),pending=saved.optJSONObject("pendingPair"),request;
        if(pending!=null&&id.equals(pending.optString("id"))&&server.equals(pending.optString("server")))request=new JSONObject(pending.getString("request"));else{
            JSONObject information=new JSONObject().put("clientId",saved.getString("clientId")).put("label",label).put("platform","android");request=new JSONObject().put("pairId",id).put("envelope",envelope(PhoneCrypto.seal(PhoneCrypto.pairKey(code),information.toString(),"jws-pair-request-v1\n"+id)));
            saved.put("pendingPair",new JSONObject().put("id",id).put("server",server).put("request",request.toString()));settings.update(saved);
        }
        JSONObject response=request(server,"/api/mobile/pair","","",request),session=new JSONObject(PhoneCrypto.open(PhoneCrypto.pairKey(code),envelope(response),"jws-pair-reply-v1\n"+id));
        if(!"jws-mobile-session-v1".equals(session.optString("protocol"))||!session.optString("deviceId").matches("[a-f0-9]{32}")||!session.optString("token").matches("[A-Za-z0-9_-]{43}")||PhoneCrypto.unbase64(session.optString("key")).length!=32)throw new IOException("配对回执无效，未覆盖已有设置");
        JSONObject next=settings.snapshot().put("server",server).put("deviceId",session.getString("deviceId")).put("token",session.getString("token")).put("key",session.getString("key")).put("serverOffset",session.getLong("serverAt")-System.currentTimeMillis()).put("enabled",true);next.remove("pendingPair");settings.update(next);
    }
    public JSONObject poll(PhoneSettings settings) throws Exception {
        JSONObject s=settings.snapshot();byte[] key=PhoneCrypto.unbase64(s.getString("key"));String device=s.getString("deviceId"),nonce=PhoneCrypto.nonce();long at=System.currentTimeMillis()+s.optLong("serverOffset",0);
        String proof=PhoneCrypto.mac(key,"jws-poll-v1\n"+device+"\n"+at+"\n"+nonce);JSONObject response=request(s.getString("server"),"/api/mobile/deliveries?deviceId="+device+"&at="+at+"&nonce="+nonce+"&waitMs=10000",s.getString("token"),proof,null);String payload=response.getString("payload");if(!PhoneCrypto.verify(key,"jws-receive-v1\n"+nonce+"\n"+payload,response.getString("proof")))throw new IOException("提醒响应签名无效");JSONObject result=new JSONObject(PhoneCrypto.text(PhoneCrypto.unbase64(payload)));if(!"jws-mobile-deliveries-v1".equals(result.optString("protocol"))||!device.equals(result.optString("deviceId")))throw new IOException("提醒设备不匹配");long offset=result.getLong("serverAt")-System.currentTimeMillis();JSONObject next=settings.snapshot();if(Math.abs(offset-next.optLong("serverOffset",0))>30000){next.put("serverOffset",offset);settings.update(next);}return result;
    }
    public JSONObject decrypt(PhoneSettings settings,JSONObject packet) throws Exception {
        JSONObject s=settings.snapshot();String device=s.getString("deviceId"),id=packet.getString("id");long created=packet.getLong("createdAt"),expires=packet.getLong("expiresAt");if(!id.matches("[a-f0-9]{32}")||!device.equals(packet.optString("deviceId")))throw new IOException("提醒编号或设备无效");byte[] key=PhoneCrypto.subkey(PhoneCrypto.unbase64(s.getString("key")),"jws-content-key-v1");JSONObject notice=new JSONObject(PhoneCrypto.open(key,envelope(packet.getJSONObject("envelope")),PhoneCrypto.noticeAad(device,id,created,expires)));
        if(!id.equals(notice.optString("id"))||created!=notice.getLong("createdAt")||expires!=notice.getLong("expiresAt")||notice.getString("title").length()>180||notice.getString("body").length()>6000)throw new IOException("提醒内容校验失败");return notice;
    }
    public void ack(PhoneSettings settings,String id,String status) throws Exception {JSONObject s=settings.snapshot();String device=s.getString("deviceId");byte[] key=PhoneCrypto.unbase64(s.getString("key"));long at=System.currentTimeMillis()+s.optLong("serverOffset",0);String proof=PhoneCrypto.mac(key,"jws-ack-v1\n"+device+"\n"+id+"\n"+status+"\n"+at);JSONObject response=request(s.getString("server"),"/api/mobile/ack",s.getString("token"),"",new JSONObject().put("id",id).put("status",status).put("clientAt",at).put("proof",proof));String payload=response.getString("payload");if(!PhoneCrypto.verify(key,"jws-ack-reply-v1\n"+id+"\n"+status+"\n"+at+"\n"+payload,response.getString("proof")))throw new IOException("回执确认签名无效");JSONObject result=new JSONObject(PhoneCrypto.text(PhoneCrypto.unbase64(payload)));if(!result.optBoolean("accepted")||!id.equals(result.optString("id")))throw new IOException("电脑未确认回执");}
}
