package com.jws.collector.core;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

/** Ciphertext inbox and durable receipt markers. A missing ACK never loses a message. */
public final class NoticeLedger {
    private final File root;
    public NoticeLedger(File directory) throws IOException { root=directory;if(!root.isDirectory()&&!root.mkdirs())throw new IOException("提醒存储不可用"); }
    private File file(String id,String suffix) { if(!id.matches("[a-f0-9]{32}"))throw new IllegalArgumentException("提醒编号无效");return new File(root,id+suffix); }
    private void write(File target,String value) throws IOException { File temp=File.createTempFile(target.getName()+"-",".tmp",root);byte[] bytes=value.getBytes(StandardCharsets.UTF_8);try{try(FileOutputStream out=new FileOutputStream(temp)){out.write(bytes);out.getFD().sync();}try{Files.move(temp.toPath(),target.toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);}catch(AtomicMoveNotSupportedException e){Files.move(temp.toPath(),target.toPath(),StandardCopyOption.REPLACE_EXISTING);}}finally{Files.deleteIfExists(temp.toPath());} }
    public synchronized void receive(String id,String envelope) throws IOException {if(envelope.length()>40000)throw new IOException("提醒过大");File target=file(id,".json");if(target.exists())return;String[] records=root.list((dir,name)->name.matches("[a-f0-9]{32}\\.json"));if(records!=null&&records.length>=1000)throw new IOException("手机提醒记录已满，请先清理已归档记录");write(target,envelope);}
    public synchronized String read(String id) throws IOException { File f=file(id,".json");if(f.length()>40000)throw new IOException("提醒记录无效");return new String(Files.readAllBytes(f.toPath()),StandardCharsets.UTF_8); }
    public synchronized boolean posted(String id) { return file(id,".posted").isFile(); }
    public synchronized boolean opened(String id) { return file(id,".opened").isFile(); }
    public synchronized void markPosted(String id) throws IOException {if(!file(id,".json").isFile())throw new IOException("提醒原件不存在");write(file(id,".posted"),Long.toString(System.currentTimeMillis()));}
    public synchronized void markOpened(String id) throws IOException {if(!file(id,".json").isFile())throw new IOException("提醒原件不存在");if(!posted(id))markPosted(id);write(file(id,".opened"),Long.toString(System.currentTimeMillis()));}
    public synchronized void markAcked(String id,String status) throws IOException {if(!status.equals("displayed")&&!status.equals("opened"))throw new IOException("回执无效");synchronized(NoticeLedger.class){File f=file(id,".acked");if(f.isFile()&&new String(Files.readAllBytes(f.toPath()),StandardCharsets.UTF_8).equals("opened"))return;write(f,status);}}
    public synchronized boolean needsAck(String id) throws IOException {File f=file(id,".acked");String status=f.isFile()?new String(Files.readAllBytes(f.toPath()),StandardCharsets.UTF_8):"";return opened(id)?!status.equals("opened"):posted(id)&&status.isEmpty();}
    public synchronized List<String> ids() {String[] names=root.list((dir,name)->name.matches("[a-f0-9]{32}\\.json"));List<String> ids=new ArrayList<>();if(names!=null){Arrays.sort(names);for(String n:names)ids.add(n.substring(0,32));}return ids;}
    public synchronized void discardExpired(String id) throws IOException {for(String suffix:new String[]{".json",".posted",".opened",".acked"})Files.deleteIfExists(file(id,suffix).toPath());}
}
