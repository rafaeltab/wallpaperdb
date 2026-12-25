#!/bin/sh
# Builds the pinned, statically linked HDR tools from the checksummed archives in /src.
set -eu

# The compiler and build tools come from the pinned base image's package index, which moves.
# These packages decide the generated code. Another version of one makes another build than the
# qualified one, which the service would refuse to open.
apk info -v | sort > /tmp/build-packages
grep -E '^(binutils|gcc|g\+\+|libstdc\+\+-dev|linux-headers|musl|musl-dev|nasm)-[0-9]' \
    /tmp/build-packages > /tmp/code-generators
if ! diff -U0 /src/code-generators /tmp/code-generators > /tmp/changed; then
    {
        echo "Alpine changed packages that generate the HDR tools' code (- qualified, + installed):"
        grep '^[+-][^+-]' /tmp/changed
        echo "This build would not be the qualified one, and the image would run without HDR."
        echo "To requalify: copy the installed versions into apps/asset/hdr-toolchain/code-generators,"
        echo "raise apps/asset/hdr-toolchain/revision, run 'make hdr-toolchain', record the new revision"
        echo "and .hdr-toolchain/inputs.sha256 in apps/asset/src/adapters/native/tools.ts, and run"
        echo "make test-focused PACKAGE=asset ARGS='hdr-' against the new bundle."
    } >&2
    exit 1
fi

prefix=/opt/hdr
jobs="$(nproc)"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig"
# musl gives new threads the stack size of the program header, 128 KiB unless set here, which
# codec and filter threads overflow.
static="-static -Wl,-z,stack-size=8388608"
mkdir -p /build "$prefix"
cd /build

unpack() {
    mkdir -p "$2"
    tar -xf "/src/$1" --strip-components=1 -C "$2"
}

unpack zlib.tar.gz zlib
(cd zlib && ./configure --prefix="$prefix" --static && make -j"$jobs" install)

unpack libpng.tar.gz libpng
cmake -S libpng -B libpng-build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_PREFIX_PATH="$prefix" -DPNG_SHARED=OFF -DPNG_STATIC=ON \
    -DPNG_TESTS=OFF -DPNG_TOOLS=OFF
cmake --build libpng-build --parallel "$jobs"
cmake --install libpng-build

unpack libjpeg-turbo.tar.gz libjpeg-turbo
cmake -S libjpeg-turbo -B libjpeg-turbo-build -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DENABLE_SHARED=OFF \
    -DENABLE_STATIC=ON
cmake --build libjpeg-turbo-build --parallel "$jobs"
cmake --install libjpeg-turbo-build

unpack aom.tar.gz aom
cmake -S aom -B aom-build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF -DCONFIG_AV1_DECODER=0 -DENABLE_DOCS=OFF \
    -DENABLE_EXAMPLES=OFF -DENABLE_TESTS=OFF -DENABLE_TOOLS=OFF
cmake --build aom-build --parallel "$jobs"
cmake --install aom-build

unpack dav1d.tar.xz dav1d
meson setup dav1d-build dav1d --buildtype=release --default-library=static --prefix="$prefix" \
    --libdir=lib -Denable_tools=false -Denable_tests=false
ninja -C dav1d-build install

unpack zimg.tar.gz zimg
(cd zimg && ./autogen.sh && ./configure --prefix="$prefix" --enable-static --disable-shared \
    && make -j"$jobs" install)

unpack libavif.tar.gz libavif
# Animated light levels and orientation: sequence properties must reach the actual output stream.
patch -d libavif -p1 < /src/libavif-sequence-transform.patch
# avifdec exits with 3 when the file is at fault, so callers need not read its messages.
patch -d libavif -p1 < /src/libavif-avifdec-exit.patch
unpack argparse.tar.gz libavif/ext/libargparse
cmake -S libavif -B libavif-build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
    -DCMAKE_PREFIX_PATH="$prefix" -DCMAKE_EXE_LINKER_FLAGS="$static" \
    -DCMAKE_FIND_LIBRARY_SUFFIXES=.a -DAVIF_BUILD_APPS=ON -DAVIF_CODEC_AOM=SYSTEM \
    -DAVIF_CODEC_AOM_DECODE=OFF -DAVIF_CODEC_DAV1D=SYSTEM -DAVIF_LIBYUV=OFF \
    -DAVIF_LIBSHARPYUV=OFF -DAVIF_LIBXML2=OFF -DAVIF_ZLIBPNG=SYSTEM -DAVIF_JPEG=SYSTEM \
    -DPNG_LIBRARY="$prefix/lib/libpng.a" -DZLIB_LIBRARY="$prefix/lib/libz.a" \
    -DJPEG_LIBRARY="$prefix/lib/libjpeg.a"
cmake --build libavif-build --target avifenc avifdec --parallel "$jobs"

unpack ffmpeg.tar.xz ffmpeg
# Only the components the HDR paths use: PNG and raw transport, zimg color and geometry.
(cd ffmpeg && ./configure --prefix="$prefix" --pkg-config-flags=--static \
    --extra-ldflags="$static" --extra-libs=-lstdc++ --disable-everything --disable-autodetect \
    --disable-doc --disable-network --disable-debug --disable-ffprobe --disable-ffplay \
    --disable-shared --enable-static --enable-zlib --enable-libzimg \
    --enable-decoder=png,rawvideo --enable-encoder=png,rawvideo \
    --enable-demuxer=image2,image2pipe,png_pipe,rawvideo --enable-muxer=image2,rawvideo \
    --enable-parser=png --enable-protocol=file,pipe \
    --enable-filter=format,pad,setparams,zscale,premultiply,unpremultiply,split,geq,crop,blend,scale,transpose,tonemap,colorchannelmixer,alphaextract,null \
    && make -j"$jobs" ffmpeg)

mkdir -p /bundle/bin
cp libavif-build/avifenc libavif-build/avifdec ffmpeg/ffmpeg /bundle/bin/
strip /bundle/bin/*
for tool in /bundle/bin/*; do
    # A dynamic interpreter would tie the bundle to this image's libc.
    if readelf -l "$tool" | grep -q INTERP; then
        echo "$tool is not statically linked" >&2
        exit 1
    fi
done
(cd /bundle/bin && sha256sum avifdec avifenc ffmpeg > ../binaries.sha256)
(cd /src && sha256sum zlib.tar.gz libpng.tar.gz libjpeg-turbo.tar.gz aom.tar.gz dav1d.tar.xz \
    zimg.tar.gz libavif.tar.gz argparse.tar.gz ffmpeg.tar.xz libavif-sequence-transform.patch \
    libavif-avifdec-exit.patch build.sh > /bundle/sources.sha256)
cp /tmp/build-packages /tmp/code-generators /bundle/
# The service opens a bundle only when its sources and code generators are the measured ones.
cat /bundle/sources.sha256 /bundle/code-generators | sha256sum | cut -d' ' -f1 > /bundle/inputs.sha256
cp /src/revision /bundle/revision
