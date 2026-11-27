package com.jws.collector.core;

import java.net.URI;

public final class Endpoint {
    private Endpoint() {}

    public static String normalize(String value) {
        String endpoint = value.trim().replaceAll("/+$", "");
        try {
            URI uri = new URI(endpoint);
            if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) ||
                    uri.getHost() == null || uri.getRawUserInfo() != null ||
                    uri.getRawQuery() != null || uri.getRawFragment() != null ||
                    uri.getPort() < -1 || uri.getPort() == 0 || uri.getPort() > 65535) {
                throw new IllegalArgumentException();
            }
            return endpoint;
        } catch (Exception error) {
            throw new IllegalArgumentException("请填写有效的 HTTP/HTTPS 接收根地址，不附加 API 路径、账号或查询参数");
        }
    }

    public static String token(String value) {
        String token = value.trim();
        if (token.length() < 16 || token.length() > 512 || token.matches("(?s).*\\s.*") || token.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("接收密钥需为 16–512 个字符，不能包含空白");
        }
        return token;
    }

    public static int interval(String value) {
        try {
            int seconds = Integer.parseInt(value.trim());
            if (seconds >= 5 && seconds <= 3600) return seconds;
        } catch (NumberFormatException ignored) { }
        throw new IllegalArgumentException("采集间隔需在 5–3600 秒之间");
    }
}
