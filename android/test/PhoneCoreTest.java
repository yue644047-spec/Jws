import com.jws.collector.core.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;

/** Exercises the production phone protocol against Node-generated wire fixtures. */
public final class PhoneCoreTest {
    private static int checks;
    private static void check(boolean value,String label){checks++;if(!value)throw new AssertionError(label);}
    private interface Attempt{void run() throws Exception;}
    private static void rejects(Attempt action,String label) throws Exception{boolean rejected=false;try{action.run();}catch(Exception error){rejected=true;}check(rejected,label);}
    private static String text(Properties p,String key){return PhoneCrypto.text(PhoneCrypto.unbase64(p.getProperty(key)));}
    public static void main(String[] args) throws Exception {
        Properties input=new Properties();try(InputStream in=Files.newInputStream(Path.of(args[0]))){input.load(in);}
        byte[] root=PhoneCrypto.unbase64(input.getProperty("root"));String code=text(input,"code"),aad=text(input,"aad"),json=text(input,"json"),sign=text(input,"sign");
        check(PhoneCrypto.pairId(code).equals(input.getProperty("pairId")),"pair identifier matches Node");
        check(PhoneCrypto.base64(PhoneCrypto.pairKey(code)).equals(input.getProperty("pairKey")),"pair key matches Node");
        check(PhoneCrypto.mac(root,sign).equals(input.getProperty("proof")),"authentication derivation and HMAC match Node");
        PhoneCrypto.Envelope packet=new PhoneCrypto.Envelope(input.getProperty("iv"),input.getProperty("ciphertext"),input.getProperty("tag"));
        byte[] contentKey=PhoneCrypto.subkey(root,"jws-content-key-v1");
        check(PhoneCrypto.open(contentKey,packet,aad).equals(json),"decrypt real Node AES-GCM Chinese payload");
        rejects(()->PhoneCrypto.open(contentKey,packet,aad+"tampered"),"reject changed associated data");
        rejects(()->PhoneCrypto.open(new byte[32],packet,aad),"reject another device key");
        byte[] bad=PhoneCrypto.unbase64(packet.ciphertext);bad[0]^=1;
        rejects(()->PhoneCrypto.open(contentKey,new PhoneCrypto.Envelope(packet.iv,PhoneCrypto.base64(bad),packet.tag),aad),"reject modified ciphertext");
        check(!PhoneCrypto.verify(root,sign,"forged"),"reject forged response MAC");
        check(PhoneCrypto.noticeAad("phone","notice",1234L,5678L).equals("jws-notice-v1\nphone\nnotice\n1234\n5678"),"stable associated-data encoding");
        PhoneCrypto.Envelope javaPacket=PhoneCrypto.seal(contentKey,json,aad);
        Properties output=new Properties();output.setProperty("iv",javaPacket.iv);output.setProperty("ciphertext",javaPacket.ciphertext);output.setProperty("tag",javaPacket.tag);output.setProperty("proof",PhoneCrypto.mac(root,sign));
        try(OutputStream out=Files.newOutputStream(Path.of(args[1]))){output.store(out,"synthetic protocol fixture only");}

        Path directory=Path.of(args[2]);Files.createDirectories(directory);
        String id="a".repeat(32),other="b".repeat(32);NoticeLedger ledger=new NoticeLedger(directory.toFile());
        ledger.receive(id,"ciphertext-1");ledger.receive(id,"duplicate-must-not-replace");
        check(new NoticeLedger(directory.toFile()).read(id).equals("ciphertext-1"),"retry retains identical ciphertext across restart");
        ledger.markPosted(id);check(ledger.needsAck(id),"system publication retains pending receipt");
        ledger=new NoticeLedger(directory.toFile());check(ledger.posted(id)&&ledger.needsAck(id),"lost ACK survives process restart");
        ledger.markAcked(id,"displayed");check(!ledger.needsAck(id),"confirmed publication stops retrying receipt");
        ledger.markOpened(id);check(ledger.needsAck(id),"opening creates a distinct receipt");
        ledger.markAcked(id,"opened");new NoticeLedger(directory.toFile()).markAcked(id,"displayed");
        check(!ledger.needsAck(id),"racing publication ACK cannot downgrade opened ACK");
        ledger.receive(other,"ciphertext-2");ledger.markOpened(other);check(ledger.posted(other),"fast notification click also confirms publication");
        final NoticeLedger stable=ledger;
        rejects(()->stable.receive("../outside","bad"),"reject path traversal in message IDs");
        rejects(()->stable.markPosted("c".repeat(32)),"cannot confirm a missing message");
        ledger.discardExpired(id);check(!ledger.ids().contains(id)&&!ledger.posted(id),"expired packet cleanup removes receipt markers");
        for(String invalid:new String[]{"http://public.example","http://10.evil.example","https://user:pass@example.com","https://example.com?token=secret"})rejects(()->PhoneEndpoint.normalize(invalid),"reject unsafe endpoint "+invalid);
        check(PhoneEndpoint.normalize("http://192.168.1.2:7788/").equals("http://192.168.1.2:7788"),"allow LAN development address");
        check(PhoneEndpoint.normalize("https://phone.example/").equals("https://phone.example"),"normalize HTTPS root");
        System.out.println("Android phone push: "+checks+" checks passed (Node interoperability, tampering, durable receipts, duplicate delivery, endpoint policy).");
    }
}
