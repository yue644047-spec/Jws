#include "napi/native_api.h"
#include <multimedia/player_framework/native_avscreen_capture.h>
#include <multimedia/player_framework/native_avscreen_capture_base.h>
#include <multimedia/player_framework/native_avscreen_capture_errors.h>
#include <multimedia/player_framework/native_avbuffer.h>
#include <native_buffer/native_buffer.h>
#include <native_buffer/buffer_common.h>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <filesystem>
#include <fcntl.h>
#include <iomanip>
#include <mutex>
#include <random>
#include <sstream>
#include <string>
#include <unistd.h>
#include <vector>
#include "png_encoder.h"

namespace {
struct Session {
    OH_AVScreenCapture *capture = nullptr; // Accessed only on the ArkTS thread.
    std::atomic<bool> active{false};
    std::atomic<bool> frameEnabled{false};
    std::atomic<bool> requested{false};
    std::mutex frameMutex;
    std::mutex statusMutex;
    std::string root;
    std::string device;
    std::string error;
    int state = -1;
    uint64_t frames = 0;
    int64_t lastCaptureAt = 0;
    int intervalSeconds = 15;
    std::chrono::steady_clock::time_point lastSample{};
    std::vector<uint8_t> lastRgb;
};
Session session;
constexpr uintmax_t MAX_IMAGE_BYTES = 128ULL * 1024 * 1024;
constexpr size_t MAX_PENDING = 500;

int64_t Now()
{
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}
std::string Quote(const std::string &input)
{
    std::ostringstream out;
    out << '"';
    for (unsigned char c : input) {
        switch (c) {
            case '"': out << "\\\""; break;
            case '\\': out << "\\\\"; break;
            case '\n': out << "\\n"; break;
            case '\r': out << "\\r"; break;
            case '\t': out << "\\t"; break;
            default:
                if (c < 0x20) out << "\\u" << std::hex << std::setw(4) << std::setfill('0') << int(c);
                else out << c;
        }
    }
    out << '"';
    return out.str();
}
void SetError(const std::string &error)
{
    std::lock_guard<std::mutex> guard(session.statusMutex);
    session.error = error;
}
void AtomicFile(const std::string &path, const uint8_t *data, size_t size)
{
    const auto temp = path + ".part";
    int fd = open(temp.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) throw std::runtime_error("Cannot open spool file");
    bool failed = false;
    size_t done = 0;
    while (done < size) {
        ssize_t n = write(fd, data + done, size - done);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { failed = true; break; }
        done += static_cast<size_t>(n);
    }
    if (!failed && fsync(fd) != 0) failed = true;
    if (close(fd) != 0) failed = true;
    if (failed || rename(temp.c_str(), path.c_str()) != 0) {
        unlink(temp.c_str());
        throw std::runtime_error("Cannot commit spool file");
    }
    // Both the bytes and directory entry precede publication of the queue record.
    const auto parent = std::filesystem::path(path).parent_path().string();
    int directory = open(parent.c_str(), O_RDONLY | O_DIRECTORY);
    if (directory >= 0) { fsync(directory); close(directory); }
}
bool HasRoom()
{
    size_t count = 0;
    for (const auto &file : std::filesystem::directory_iterator(session.root + "/pending")) {
        if (file.path().extension() == ".json" && ++count >= MAX_PENDING) return false;
    }
    uintmax_t size = 0;
    for (const auto &file : std::filesystem::directory_iterator(session.root + "/images")) {
        std::error_code error;
        if (file.is_regular_file()) size += file.file_size(error);
        if (error || size >= MAX_IMAGE_BYTES) return false;
    }
    return true;
}
std::string Identifier(int64_t timestamp)
{
    std::random_device random;
    std::ostringstream out;
    out << "screen-" << timestamp << '-' << std::hex << std::setw(8) << std::setfill('0') << random()
        << std::setw(8) << random();
    return out.str();
}
void SaveImage(const std::vector<uint8_t> &rgb, int width, int height)
{
    if (rgb == session.lastRgb) return; // Compare actual pixels, not a lossy fingerprint.
    if (!HasRoom()) { SetError("手机待发送数据已达上限，请补发后继续"); return; }
    const auto png = jws::EncodePng(rgb, width, height);
    if (png.size() > 8 * 1024 * 1024) { SetError("画面文件过大，已暂停保存该帧"); return; }
    const int64_t timestamp = Now();
    const auto id = Identifier(timestamp);
    const auto filename = id + ".png";
    AtomicFile(session.root + "/images/" + filename, png.data(), png.size());
    std::ostringstream record;
    record << "{\"clientId\":" << Quote(id) << ",\"device\":" << Quote(session.device)
           << ",\"kind\":\"image\",\"source\":\"harmonyos-screen\",\"app\":\"\",\"title\":\"屏幕采集\","
           << "\"text\":\"\",\"url\":\"\",\"imageFile\":" << Quote(filename) << ",\"createdAt\":" << timestamp
           << ",\"attempts\":0,\"nextAttemptAt\":0,\"blocked\":false,\"lastError\":\"\"}";
    const auto json = record.str();
    // Publish only when the image is durable. ArkTS never sees a partially written descriptor.
    AtomicFile(session.root + "/pending/" + id + ".json",
        reinterpret_cast<const uint8_t *>(json.data()), json.size());
    session.lastRgb = rgb;
    std::lock_guard<std::mutex> guard(session.statusMutex);
    session.frames++;
    session.lastCaptureAt = timestamp;
    session.error.clear();
}

void OnBuffer(OH_AVScreenCapture *, OH_AVBuffer *buffer, OH_AVScreenCaptureBufferType type,
              int64_t, void *)
{
    if (type != OH_SCREEN_CAPTURE_BUFFERTYPE_VIDEO || !session.requested.load() || !session.frameEnabled.load()) return;
    std::unique_lock<std::mutex> guard(session.frameMutex, std::try_to_lock);
    if (!guard.owns_lock()) return;
    const auto now = std::chrono::steady_clock::now();
    if (session.lastSample.time_since_epoch().count() &&
        now - session.lastSample < std::chrono::seconds(session.intervalSeconds)) return;
    session.lastSample = now;
    OH_NativeBuffer *nativeBuffer = OH_AVBuffer_GetNativeBuffer(buffer);
    if (!nativeBuffer) { SetError("无法取得屏幕缓冲区"); return; }
    void *address = nullptr;
    bool mapped = false;
    try {
        OH_NativeBuffer_Config config{};
        OH_NativeBuffer_GetConfig(nativeBuffer, &config);
        bool bgra = config.format == NATIVEBUFFER_PIXEL_FMT_BGRA_8888 ||
                    config.format == NATIVEBUFFER_PIXEL_FMT_BGRX_8888;
        bool rgba = config.format == NATIVEBUFFER_PIXEL_FMT_RGBA_8888 ||
                    config.format == NATIVEBUFFER_PIXEL_FMT_RGBX_8888;
        if ((!bgra && !rgba) || config.width <= 0 || config.height <= 0 ||
            config.width > 4096 || config.height > 4096 || config.stride < config.width * 4) {
            throw std::runtime_error("Unsupported frame layout");
        }
        if (OH_NativeBuffer_Map(nativeBuffer, &address) != 0 || !address) {
            throw std::runtime_error("Frame mapping failed");
        }
        mapped = true;
        std::vector<uint8_t> rgb(static_cast<size_t>(config.width) * config.height * 3);
        for (int y = 0; y < config.height; ++y) {
            const auto row = static_cast<const uint8_t *>(address) + static_cast<size_t>(y) * config.stride;
            for (int x = 0; x < config.width; ++x) {
                auto dst = rgb.data() + (static_cast<size_t>(y) * config.width + x) * 3;
                dst[0] = row[x * 4 + (bgra ? 2 : 0)];
                dst[1] = row[x * 4 + 1];
                dst[2] = row[x * 4 + (bgra ? 0 : 2)];
            }
        }
        OH_NativeBuffer_Unmap(nativeBuffer);
        mapped = false;
        OH_NativeBuffer_Unreference(nativeBuffer);
        nativeBuffer = nullptr;
        if (session.requested.load() && session.frameEnabled.load()) SaveImage(rgb, config.width, config.height);
    } catch (...) { SetError("屏幕帧保存失败，请检查存储或设备支持情况"); }
    if (mapped) OH_NativeBuffer_Unmap(nativeBuffer);
    if (nativeBuffer) OH_NativeBuffer_Unreference(nativeBuffer);
}

void OnError(OH_AVScreenCapture *, int32_t code, void *)
{
    session.active = false;
    session.frameEnabled = false;
    SetError("系统屏幕采集错误：" + std::to_string(code));
}
void OnState(OH_AVScreenCapture *, OH_AVScreenCaptureStateCode state, void *)
{
    std::lock_guard<std::mutex> guard(session.statusMutex);
    session.state = state;
    if (!session.requested.load()) return;
    switch (state) {
        case OH_SCREEN_CAPTURE_STATE_STARTED:
        case OH_SCREEN_CAPTURE_STATE_EXIT_PRIVATE_SCENE:
            session.active = true; session.frameEnabled = true; break;
        case OH_SCREEN_CAPTURE_STATE_ENTER_PRIVATE_SCENE:
            session.frameEnabled = false; break;
        case OH_SCREEN_CAPTURE_STATE_CANCELED:
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER:
        case OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER:
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_CALL:
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER_SWITCHES:
            session.active = false; session.frameEnabled = false; break;
        default: break;
    }
}
void StopSession()
{
    session.requested = false;
    session.active = false;
    session.frameEnabled = false;
    if (session.capture) {
        OH_AVScreenCapture_StopScreenCapture(session.capture);
        OH_AVScreenCapture_Release(session.capture);
        session.capture = nullptr;
    }
    // Ensure a buffer callback cannot publish after stop() has returned.
    std::lock_guard<std::mutex> guard(session.frameMutex);
    std::lock_guard<std::mutex> status(session.statusMutex);
    session.active = false;
    session.frameEnabled = false;
    session.state = -1;
}
bool GetString(napi_env env, napi_value value, std::string &out)
{
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || length > 4096) return false;
    std::vector<char> bytes(length + 1);
    if (napi_get_value_string_utf8(env, value, bytes.data(), bytes.size(), &length) != napi_ok) return false;
    out.assign(bytes.data(), length);
    return out.find('\0') == std::string::npos;
}
napi_value Start(napi_env env, napi_callback_info info)
{
    size_t count = 5;
    napi_value args[5];
    napi_get_cb_info(env, info, &count, args, nullptr, nullptr);
    std::string root, device;
    int32_t width = 0, height = 0, interval = 0;
    if (count != 5 || !GetString(env, args[0], root) || !GetString(env, args[1], device) ||
        napi_get_value_int32(env, args[2], &width) != napi_ok ||
        napi_get_value_int32(env, args[3], &height) != napi_ok ||
        napi_get_value_int32(env, args[4], &interval) != napi_ok ||
        root.empty() || root[0] != '/' || device.empty() || device.size() > 128 ||
        width < 2 || height < 2 || width > 4096 || height > 4096 || interval < 5 || interval > 3600) {
        napi_throw_error(env, nullptr, "Invalid capture configuration");
        return nullptr;
    }
    StopSession();
    try {
        session.root = root; session.device = device; session.intervalSeconds = interval;
        std::filesystem::create_directories(root + "/pending");
        std::filesystem::create_directories(root + "/images");
        session.lastRgb.clear();
        session.lastSample = {};
        {
            std::lock_guard<std::mutex> guard(session.statusMutex);
            session.error.clear(); session.state = -2; session.frames = 0; session.lastCaptureAt = 0;
        }
        session.capture = OH_AVScreenCapture_Create();
        if (!session.capture) throw std::runtime_error("Screen capture not available");
        auto check = [](OH_AVSCREEN_CAPTURE_ErrCode code) {
            if (code != AV_SCREEN_CAPTURE_ERR_OK) throw std::runtime_error(std::to_string(code));
        };
        check(OH_AVScreenCapture_SetStateCallback(session.capture, OnState, nullptr));
        check(OH_AVScreenCapture_SetErrorCallback(session.capture, OnError, nullptr));
        check(OH_AVScreenCapture_SetDataCallback(session.capture, OnBuffer, nullptr));
        OH_AVScreenCaptureConfig config{}; // All audio parameters remain zero: video only.
        config.captureMode = OH_CAPTURE_HOME_SCREEN;
        config.dataType = OH_ORIGINAL_STREAM;
        config.videoInfo.videoCapInfo.videoFrameWidth = width;
        config.videoInfo.videoCapInfo.videoFrameHeight = height;
        config.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;
        check(OH_AVScreenCapture_Init(session.capture, config));
        check(OH_AVScreenCapture_SetMicrophoneEnabled(session.capture, false));
        session.requested = true;
        check(OH_AVScreenCapture_StartScreenCapture(session.capture));
        napi_value result;
        napi_create_int32(env, 0, &result);
        return result;
    } catch (const std::exception &error) {
        StopSession();
        SetError("屏幕采集初始化失败：" + std::string(error.what()));
        napi_value result;
        napi_create_int32(env, -1, &result);
        return result;
    }
}
napi_value Stop(napi_env env, napi_callback_info)
{
    StopSession();
    napi_value value;
    napi_get_undefined(env, &value);
    return value;
}
napi_value Status(napi_env env, napi_callback_info)
{
    std::lock_guard<std::mutex> guard(session.statusMutex);
    std::ostringstream out;
    out << "{\"active\":" << (session.active.load() ? "true" : "false") << ",\"state\":" << session.state
        << ",\"frames\":" << session.frames << ",\"lastCaptureAt\":" << session.lastCaptureAt
        << ",\"error\":" << Quote(session.error) << '}';
    const auto json = out.str();
    napi_value value;
    napi_create_string_utf8(env, json.c_str(), json.size(), &value);
    return value;
}
void Cleanup(void *) { StopSession(); }
napi_value Init(napi_env env, napi_value exports)
{
    napi_property_descriptor functions[] = {
        {"start", nullptr, Start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"status", nullptr, Status, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(functions) / sizeof(functions[0]), functions);
    napi_add_env_cleanup_hook(env, Cleanup, nullptr);
    return exports;
}
} // namespace

static napi_module module = {1, 0, nullptr, Init, "jws_capture", nullptr, {0}};
extern "C" __attribute__((constructor)) void RegisterJwsCapture()
{
    napi_module_register(&module);
}
