package com.jws.collector;

import com.jws.collector.core.*;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

public final class HubTransport implements DeliveryQueue.Transport {
    private final CollectorSettings settings;
    private final FileOutbox files;

    public HubTransport(CollectorSettings settings, FileOutbox files) {
        this.settings = settings;
        this.files = files;
    }

    private HttpURLConnection connect(String path) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(settings.endpoint() + path).openConnection();
        // Never forward the token to a redirect target. HTTPS uses the system trust store.
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(15000);
        connection.setRequestProperty("Authorization", "Bearer " + settings.token());
        return connection;
    }

    @Override public DeliveryQueue.Reply send(QueueRecord row) {
        DeliveryQueue.Reply reply = new DeliveryQueue.Reply();
        if (!settings.ready()) {
            reply.retryable = false;
            reply.error = "请先保存电脑接收地址和密钥";
            return reply;
        }
        HttpURLConnection connection = null;
        try {
            JSONObject data = new JSONObject().put("clientId", row.clientId).put("device", row.device)
                    .put("kind", row.kind).put("source", "android").put("text", row.text).put("createdAt", row.createdAt)
                    .put("app", row.app).put("title", row.title);
            if (!row.imageFile.isEmpty()) data.put("image", Base64.getEncoder().encodeToString(files.readImage(row.imageFile)));
            byte[] body = data.toString().getBytes(StandardCharsets.UTF_8);
            connection = connect("/api/items");
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setFixedLengthStreamingMode(body.length);
            try (OutputStream output = connection.getOutputStream()) { output.write(body); }
            int code = connection.getResponseCode();
            if (code == 200 || code == 201) {
                JSONObject ack = new JSONObject(readResponse(connection));
                reply.accepted = Boolean.TRUE.equals(ack.opt("accepted"));
                reply.id = string(ack, "id");
                reply.clientId = string(ack, "clientId");
                reply.device = string(ack, "device");
                if (!reply.accepted) reply.error = "电脑未返回有效的接收确认";
            } else {
                reply.retryable = code >= 500 || code == 408 || code == 429;
                reply.error = code == 401 ? "接收密钥不正确，请修改后补发" :
                        code == 409 ? "提交标识冲突，原记录已保留" : "电脑返回错误：" + code;
            }
        } catch (Exception error) {
            reply.error = "电脑暂不可达或接收未完成，稍后补发";
        } finally { if (connection != null) connection.disconnect(); }
        return reply;
    }

    public String check() {
        if (!settings.ready()) return "请先保存电脑接收地址和密钥";
        HttpURLConnection connection = null;
        try {
            connection = connect("/api/stats");
            int code = connection.getResponseCode();
            if (code == 200) {
                JSONObject stats = new JSONObject(readResponse(connection));
                if (stats.has("total")) return "电脑连接正常，密钥验证通过";
                return "接收地址未返回 Jws 统计，请检查服务根地址";
            }
            return code == 401 ? "接收密钥不正确" : "电脑返回错误：" + code;
        } catch (Exception error) { return "暂时无法连接电脑，已采集内容保留在手机"; }
        finally { if (connection != null) connection.disconnect(); }
    }

    private static String string(JSONObject data, String name) {
        Object value = data.opt(name);
        return value instanceof String ? (String) value : "";
    }

    private static String readResponse(HttpURLConnection connection) throws IOException {
        try (InputStream input = connection.getInputStream(); ByteArrayOutputStream result = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (result.size() + count > 65536) throw new IOException("接收确认过大");
                result.write(buffer, 0, count);
            }
            return new String(result.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
