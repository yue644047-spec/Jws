package com.jws.collector.core;
import java.net.URI;
import java.util.Locale;
public final class PhoneEndpoint {
    public static String normalize(String value) {
        try { String trimmed=value.trim(); URI u=new URI(trimmed);String scheme=u.getScheme(),host=u.getHost();if(host==null||u.getUserInfo()!=null||u.getQuery()!=null||u.getFragment()!=null||trimmed.length()>300||!("https".equals(scheme)||"http".equals(scheme)))throw new Exception();host=host.toLowerCase(Locale.ROOT);boolean local=host.equals("localhost")||host.equals("::1")||host.equals("[::1]")||privateIpv4(host)||host.endsWith(".local")||(!host.contains(".")&&!host.contains(":"));if(scheme.equals("http")&&!local)throw new Exception();return trimmed.replaceAll("/+$",""); }
        catch(Exception error) { throw new IllegalArgumentException("公网接收地址必须使用 HTTPS，请填写服务根地址"); }
    }
    private static boolean privateIpv4(String host) {
        if(!host.matches("[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+"))return false;
        String[] parts=host.split("\\.");int[] n=new int[4];
        try{for(int i=0;i<4;i++){n[i]=Integer.parseInt(parts[i]);if(n[i]>255)return false;}}catch(NumberFormatException error){return false;}
        return n[0]==127||n[0]==10||n[0]==192&&n[1]==168||n[0]==172&&n[1]>=16&&n[1]<=31;
    }
}
