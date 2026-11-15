cmake_minimum_required(VERSION 3.21)

cmake_policy(SET CMP0091 NEW)
project(zcode_native_ugrep LANGUAGES C CXX)

# MSVC 是上游默认路线；GNU 分支服务本机无 MSVC generator 的场景（Ninja + MinGW，见
# build-native-search-tools.mjs 的 ZCODE_WINDOWS_CXX）。两种编译器之外直接拒绝。
if(NOT MSVC AND NOT CMAKE_CXX_COMPILER_ID STREQUAL "GNU")
  message(FATAL_ERROR "ZCode Windows ugrep must be built with MSVC or GNU (MinGW)")
endif()

if(NOT MSVC)
  # ugrep.hpp 在 Windows 分支无条件内联定义 strcasecmp/strncasecmp，与 mingw-w64
  # string.h 的 __CRT_INLINE 版本冲突（redefinition）。__CRT__NO_INLINE 让 mingw CRT
  # 头文件改用宏别名/纯声明，函数体落到 msvcrt 导出符号，冲突消失。
  add_compile_definitions(__CRT__NO_INLINE)
endif()

foreach(source_name UGREP PCRE2 ZLIB BZIP2 ZSTD BROTLI)
  if(NOT DEFINED ZCODE_${source_name}_SOURCE_DIR)
    message(FATAL_ERROR "Missing ZCODE_${source_name}_SOURCE_DIR")
  endif()
endforeach()

if(NOT DEFINED ZCODE_UGREP_OUTPUT_DIR)
  message(FATAL_ERROR "Missing ZCODE_UGREP_OUTPUT_DIR")
endif()

set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)

# 随机构建目录不能进入最终 PE，否则同版本工具无法跨 CLI 复用同一份 runtime cache。
if(DEFINED ZCODE_BUILD_PATH)
  if(MSVC)
    add_compile_options("/pathmap:${ZCODE_BUILD_PATH}=zcode-native-search")
  else()
    add_compile_options("-ffile-prefix-map=${ZCODE_BUILD_PATH}=zcode-native-search")
  endif()
endif()

set(BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_8 ON CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_16 OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2_32 OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_PCRE2GREP OFF CACHE BOOL "" FORCE)
set(PCRE2_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(PCRE2_SHOW_REPORT OFF CACHE BOOL "" FORCE)
set(PCRE2_STATIC_RUNTIME ON CACHE BOOL "" FORCE)
set(PCRE2_SUPPORT_JIT ON CACHE BOOL "" FORCE)
add_subdirectory("${ZCODE_PCRE2_SOURCE_DIR}" pcre2 EXCLUDE_FROM_ALL)

set(SKIP_INSTALL_ALL ON CACHE BOOL "" FORCE)
add_subdirectory("${ZCODE_ZLIB_SOURCE_DIR}" zlib EXCLUDE_FROM_ALL)

add_library(zcode_bzip2 STATIC
  "${ZCODE_BZIP2_SOURCE_DIR}/blocksort.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/huffman.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/crctable.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/randtable.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/compress.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/decompress.c"
  "${ZCODE_BZIP2_SOURCE_DIR}/bzlib.c"
)
target_compile_definitions(zcode_bzip2 PRIVATE _CRT_SECURE_NO_WARNINGS)
target_include_directories(zcode_bzip2 PUBLIC "${ZCODE_BZIP2_SOURCE_DIR}")

set(ZSTD_BUILD_CONTRIB OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_PROGRAMS OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_SHARED OFF CACHE BOOL "" FORCE)
set(ZSTD_BUILD_STATIC ON CACHE BOOL "" FORCE)
set(ZSTD_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(ZSTD_USE_STATIC_RUNTIME ON CACHE BOOL "" FORCE)
add_subdirectory("${ZCODE_ZSTD_SOURCE_DIR}/build/cmake" zstd EXCLUDE_FROM_ALL)

set(BROTLI_BUNDLED_MODE ON CACHE BOOL "" FORCE)
add_subdirectory("${ZCODE_BROTLI_SOURCE_DIR}" brotli EXCLUDE_FROM_ALL)

set(ZCODE_VIIZ_SOURCE_DIR "${ZCODE_UGREP_SOURCE_DIR}/lzma/C")
add_library(zcode_viiz STATIC
  "${ZCODE_VIIZ_SOURCE_DIR}/viizip.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zAlloc.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zArcIn.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zBuf.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zBuf2.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zCrc.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zCrcOpt.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zDec.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zFile.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/7zStream.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Bcj2.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Bra.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Bra86.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/BraIA64.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/CpuArch.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Delta.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Lzma2Dec.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/LzmaDec.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Ppmd7.c"
  "${ZCODE_VIIZ_SOURCE_DIR}/Ppmd7Dec.c"
)
target_compile_definitions(zcode_viiz PRIVATE
  Z7_PPMD_SUPPORT
  Z7_EXTRACT_ONLY
  NDEBUG
  _CRT_SECURE_NO_WARNINGS
)
target_include_directories(zcode_viiz PUBLIC "${ZCODE_VIIZ_SOURCE_DIR}")

set(ZCODE_REFLEX_SOURCES
  "${ZCODE_UGREP_SOURCE_DIR}/lib/block_scripts.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/composer.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/convert.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/debug.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/error.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/input.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/language_scripts.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/letter_case.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/letter_scripts.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/matcher.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/pattern.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/posix.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/simd.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/unicode.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/lib/utf8.cpp"
)

add_library(zcode_reflex STATIC ${ZCODE_REFLEX_SOURCES})
target_compile_definitions(zcode_reflex PRIVATE WITH_NO_CODEGEN)

add_executable(ugrep
  "${ZCODE_UGREP_SOURCE_DIR}/src/ugrep.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/cnf.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/glob.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/output.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/query.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/screen.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/stats.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/vkey.cpp"
  "${ZCODE_UGREP_SOURCE_DIR}/src/zopen.c"
)

add_library(zcode_ugrep_contract INTERFACE)
target_compile_definitions(zcode_ugrep_contract INTERFACE
  HAVE_LIBBROTLI
  HAVE_LIBBZ2
  HAVE_LIBZ
  HAVE_LIBZSTD
  HAVE_PCRE2
  NDEBUG
  PCRE2_STATIC
  WITH_COLOR
  WITH_NO_INDENT
  _CONSOLE
  _CRT_NONSTDC_NO_WARNINGS
  _CRT_SECURE_NO_WARNINGS
)
# Ninja 没有 CMAKE_GENERATOR_PLATFORM，由 build-native-search-tools.mjs 显式传 ZCODE_TARGET_ARCH
if(CMAKE_GENERATOR_PLATFORM STREQUAL "ARM64" OR ZCODE_TARGET_ARCH STREQUAL "arm64")
  target_compile_definitions(zcode_ugrep_contract INTERFACE HAVE_NEON)
else()
  target_compile_definitions(zcode_ugrep_contract INTERFACE HAVE_SSE2)
endif()
target_compile_features(zcode_ugrep_contract INTERFACE cxx_std_17)
# ugrep 固定源码是无 BOM UTF-8；中文 Windows 按 CP936 解析时会触发 C4819/C1070，并改写 UTF-8 字符串字面量。
# GNU 输入字符集与异常处理默认即符合契约（UTF-8、异常开启），无需额外选项。
if(MSVC)
  target_compile_options(zcode_ugrep_contract INTERFACE
    /utf-8
    $<$<COMPILE_LANGUAGE:CXX>:/EHsc>
  )
endif()
target_include_directories(zcode_ugrep_contract INTERFACE
  "${ZCODE_UGREP_SOURCE_DIR}/include"
  "${ZCODE_UGREP_SOURCE_DIR}/src"
  "${ZCODE_VIIZ_SOURCE_DIR}"
)

target_link_libraries(zcode_reflex PRIVATE zcode_ugrep_contract pcre2-8-static)
target_link_libraries(ugrep PRIVATE
  zcode_ugrep_contract
  zcode_reflex
  zcode_viiz
  pcre2-8-static
  zlibstatic
  zcode_bzip2
  libzstd_static
  brotlienc
  brotlidec
  brotlicommon
)
# /Brepro 与 -static/-Wl 组合是同一契约的两条编译器路线：可复现链接、无动态 CRT
# （MinGW ucrt 工具链的 ucrtbase.dll 由系统自带，verifier 放行，见 native-search-tools-windows-pe.mjs）。
if(MSVC)
  target_link_options(ugrep PRIVATE /Brepro)
else()
  target_link_options(ugrep PRIVATE -static -Wl,--build-id=none -Wl,--no-insert-timestamp)
  # ugrep.cpp 的 WSAStartup/gethostname 分支由 OS_WIN_MINGW 守卫（上游 configure.ac 同样
  # 只在 MinGW 下 AC_CHECK_LIB ws2_32），MSVC 路径不触达。
  target_link_libraries(ugrep PRIVATE ws2_32)
endif()
set_target_properties(ugrep PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${ZCODE_UGREP_OUTPUT_DIR}"
  RUNTIME_OUTPUT_DIRECTORY_RELEASE "${ZCODE_UGREP_OUTPUT_DIR}"
)
