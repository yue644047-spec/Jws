cmake_minimum_required(VERSION 3.5.0)
project(jws_capture)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_library(jws_capture SHARED capture.cpp)
target_compile_options(jws_capture PRIVATE -Wall -Wextra)
target_link_libraries(jws_capture PUBLIC
  libace_napi.z.so libnative_avscreen_capture.so libnative_buffer.so
  libnative_media_core.so libz.so)
