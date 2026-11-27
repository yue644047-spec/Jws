package com.jws.collector.core;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Wire-compatible with hub/src/mobile/crypto.ts. No Android dependency. */
public final class PhoneCrypto {
    public static final class Envelope {
        public final String iv, ciphertext, tag;
        public Envelope(String iv, String ciphertext, String tag) { this.iv=iv; this.ciphertext=ciphertext; this.tag=tag; }
    }
    private static final SecureRandom RANDOM=new SecureRandom();
    public static byte[] utf8(String value) { return value.getBytes(StandardCharsets.UTF_8); }
    public static String text(byte[] value) { return new String(value, StandardCharsets.UTF_8); }
    public static String base64(byte[] value) { return Base64.getEncoder().encodeToString(value); }
    public static byte[] unbase64(String value) { return Base64.getDecoder().decode(value); }
    public static String nonce() { byte[] value=new byte[18]; RANDOM.nextBytes(value); return Base64.getUrlEncoder().withoutPadding().encodeToString(value); }
    public static byte[] sha(String value) throws Exception { return MessageDigest.getInstance("SHA-256").digest(utf8(value)); }
    public static String pairId(String code) throws Exception { StringBuilder hex=new StringBuilder(); for(byte b:sha("jws-pair-id-v1\n"+code)) hex.append(String.format("%02x",b&255)); return hex.substring(0,32); }
    public static byte[] pairKey(String code) throws Exception { return sha("jws-pair-key-v1\n"+code); }
    public static byte[] subkey(byte[] key,String label) throws Exception { Mac h=Mac.getInstance("HmacSHA256"); h.init(new SecretKeySpec(key,"HmacSHA256")); return h.doFinal(utf8(label)); }
    public static String mac(byte[] root,String value) throws Exception { Mac h=Mac.getInstance("HmacSHA256"); h.init(new SecretKeySpec(subkey(root,"jws-auth-key-v1"),"HmacSHA256")); return base64(h.doFinal(utf8(value))); }
    public static boolean verify(byte[] root,String value,String proof) throws Exception { return proof!=null&&MessageDigest.isEqual(utf8(mac(root,value)),utf8(proof)); }
    public static Envelope seal(byte[] key,String value,String aad) throws Exception { byte[] iv=new byte[12]; RANDOM.nextBytes(iv); Cipher c=Cipher.getInstance("AES/GCM/NoPadding"); c.init(Cipher.ENCRYPT_MODE,new SecretKeySpec(key,"AES"),new GCMParameterSpec(128,iv)); c.updateAAD(utf8(aad)); byte[] all=c.doFinal(utf8(value)); return new Envelope(base64(iv),base64(Arrays.copyOf(all,all.length-16)),base64(Arrays.copyOfRange(all,all.length-16,all.length))); }
    public static String open(byte[] key,Envelope e,String aad) throws Exception { byte[] iv=unbase64(e.iv),tag=unbase64(e.tag),ct=unbase64(e.ciphertext); if(iv.length!=12||tag.length!=16||ct.length>24576)throw new IllegalArgumentException("加密参数无效");byte[] all=Arrays.copyOf(ct,ct.length+tag.length); System.arraycopy(tag,0,all,ct.length,tag.length); Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.DECRYPT_MODE,new SecretKeySpec(key,"AES"),new GCMParameterSpec(128,iv));c.updateAAD(utf8(aad));return text(c.doFinal(all)); }
    public static String noticeAad(String deviceId,String id,long createdAt,long expiresAt) { return "jws-notice-v1\n"+deviceId+"\n"+id+"\n"+createdAt+"\n"+expiresAt; }
}
