package com.jws.collector;
import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import com.jws.collector.core.PhoneCrypto;
import org.json.JSONObject;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Push credentials are stored separately, wrapped with an Android Keystore AES key. */
public final class PhoneSettings {
    private static PhoneSettings instance;
    private static final String ALIAS="jws-phone-credentials-v1";
    private final SharedPreferences preferences;
    private JSONObject data;
    public static synchronized PhoneSettings get(Context context) throws Exception {if(instance==null)instance=new PhoneSettings(context.getApplicationContext());return instance;}
    private SecretKey wrappingKey() throws Exception {KeyStore store=KeyStore.getInstance("AndroidKeyStore");store.load(null);if(!store.containsAlias(ALIAS)){KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build());return generator.generateKey();}return (SecretKey)store.getKey(ALIAS,null);}
    private PhoneSettings(Context context) throws Exception {preferences=context.getSharedPreferences("jws-phone-push",Context.MODE_PRIVATE);String sealed=preferences.getString("sealed","");if(sealed.isEmpty())data=new JSONObject().put("clientId",UUID.randomUUID().toString());else{byte[] all=PhoneCrypto.unbase64(sealed);if(all.length<29)throw new Exception("提醒凭据损坏，原件保留");Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,wrappingKey(),new GCMParameterSpec(128,Arrays.copyOf(all,12)));cipher.updateAAD(PhoneCrypto.utf8(ALIAS));data=new JSONObject(PhoneCrypto.text(cipher.doFinal(Arrays.copyOfRange(all,12,all.length))));}}
    public synchronized JSONObject snapshot() throws Exception {return new JSONObject(data.toString());}
    public synchronized void update(JSONObject value) throws Exception {Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,wrappingKey());cipher.updateAAD(PhoneCrypto.utf8(ALIAS));byte[] encrypted=cipher.doFinal(PhoneCrypto.utf8(value.toString())),iv=cipher.getIV(),all=Arrays.copyOf(iv,iv.length+encrypted.length);System.arraycopy(encrypted,0,all,iv.length,encrypted.length);if(!preferences.edit().putString("sealed",PhoneCrypto.base64(all)).commit())throw new Exception("手机提醒设置未能保存");data=new JSONObject(value.toString());}
    public synchronized void enabled(boolean enabled) throws Exception {JSONObject next=snapshot().put("enabled",enabled);update(next);}
    public synchronized boolean enabled() {return data.optBoolean("enabled",false);}
    public synchronized boolean paired() {return !data.optString("token").isEmpty()&&!data.optString("key").isEmpty()&&!data.optString("deviceId").isEmpty();}
}
