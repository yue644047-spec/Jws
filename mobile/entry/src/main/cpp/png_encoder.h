#pragma once
#include <algorithm>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <vector>
#include <zlib.h>

namespace jws {
inline void AppendU32(std::vector<uint8_t> &out, uint32_t value)
{
    out.push_back(static_cast<uint8_t>(value >> 24));
    out.push_back(static_cast<uint8_t>(value >> 16));
    out.push_back(static_cast<uint8_t>(value >> 8));
    out.push_back(static_cast<uint8_t>(value));
}
inline void Chunk(std::vector<uint8_t> &out, const char *type, const std::vector<uint8_t> &data)
{
    AppendU32(out, static_cast<uint32_t>(data.size()));
    const auto start = out.size();
    out.insert(out.end(), type, type + 4);
    out.insert(out.end(), data.begin(), data.end());
    const auto checksum = crc32(0, out.data() + start, static_cast<uInt>(data.size() + 4));
    AppendU32(out, static_cast<uint32_t>(checksum));
}
inline std::vector<uint8_t> EncodePng(const std::vector<uint8_t> &rgb, int width, int height)
{
    if (width <= 0 || height <= 0 || width > 4096 || height > 4096 ||
        rgb.size() != static_cast<size_t>(width) * height * 3) {
        throw std::runtime_error("Invalid image dimensions");
    }
    const size_t rowSize = static_cast<size_t>(width) * 3;
    std::vector<uint8_t> scanlines((rowSize + 1) * height);
    for (int y = 0; y < height; ++y) {
        const auto src = rgb.data() + y * rowSize;
        auto dst = scanlines.data() + y * (rowSize + 1);
        dst[0] = 1; // PNG Sub filter improves text and flat background compression.
        for (size_t x = 0; x < rowSize; ++x) dst[x + 1] = src[x] - (x >= 3 ? src[x - 3] : 0);
    }
    uLongf size = compressBound(static_cast<uLong>(scanlines.size()));
    std::vector<uint8_t> compressed(size);
    if (compress2(compressed.data(), &size, scanlines.data(), static_cast<uLong>(scanlines.size()), 3) != Z_OK) {
        throw std::runtime_error("PNG compression failed");
    }
    compressed.resize(size);
    std::vector<uint8_t> result = {137, 80, 78, 71, 13, 10, 26, 10};
    std::vector<uint8_t> header;
    AppendU32(header, static_cast<uint32_t>(width));
    AppendU32(header, static_cast<uint32_t>(height));
    header.insert(header.end(), {8, 2, 0, 0, 0}); // 8-bit RGB, no interlacing.
    Chunk(result, "IHDR", header);
    Chunk(result, "IDAT", compressed);
    Chunk(result, "IEND", {});
    return result;
}
} // namespace jws
