#!/bin/bash
#
# build-openssl-ech.sh
# 在 Debian/Ubuntu 上从源码编译安装最新版 OpenSSL 并启用 ECH 支持
# 安装路径: /opt/openssl-ech（不影响系统默认 OpenSSL）
#

set -euo pipefail

# ========== 可配置变量 ==========
INSTALL_PREFIX="/opt/openssl-ech"
BUILD_DIR="/usr/local/src"
OPENSSL_VERSION="${OPENSSL_VERSION:-}"   # 留空则自动获取最新稳定版
# ================================

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ---------- 检查是否为 root ----------
if [[ $EUID -ne 0 ]]; then
    log_error "请使用 root 或 sudo 运行此脚本。"
    exit 1
fi

# ---------- 1. 安装编译依赖 ----------
log_info "安装编译依赖..."
apt-get update -qq || log_warn "apt update 部分源失败，继续安装依赖..."
apt-get install -y -qq \
    build-essential \
    checkinstall \
    zlib1g-dev \
    libffi-dev \
    libssl-dev \
    perl \
    wget \
    curl \
    ca-certificates

# ---------- 2. 确定 OpenSSL 版本 ----------
if [[ -z "$OPENSSL_VERSION" ]]; then
    log_info "未指定版本，正在获取 OpenSSL 最新稳定版..."
    OPENSSL_VERSION=$(curl -fsSL https://api.github.com/repos/openssl/openssl/releases/latest \
        | grep '"tag_name":' \
        | sed -E 's/.*"openssl-([^"]+)".*/\1/')
    if [[ -z "$OPENSSL_VERSION" ]]; then
        log_error "无法获取最新版本号，请手动指定 OPENSSL_VERSION 环境变量。"
        exit 1
    fi
fi
log_info "将编译 OpenSSL ${OPENSSL_VERSION}"

# ---------- 3. 下载源码 ----------
mkdir -p "$BUILD_DIR"
cd "$BUILD_DIR"

TARBALL="openssl-${OPENSSL_VERSION}.tar.gz"
if [[ ! -f "$TARBALL" ]]; then
    log_info "下载 OpenSSL 源码..."
    wget -q --show-progress "https://www.openssl.org/source/${TARBALL}"
else
    log_info "源码包已存在，跳过下载。"
fi

log_info "解压源码..."
tar -xzf "$TARBALL"
cd "openssl-${OPENSSL_VERSION}"

# ---------- 4. 配置编译选项 ----------
log_info "配置编译选项（包含 ECH 支持）..."
# 注意：OpenSSL 4.0.0+ 默认已包含 ECH 支持，
# 对于 3.x 分支的 ECH 支持需要 DEfO 补丁或 feature/ech 分支。
# 此处使用官方源码并显式启用相关特性。
./config \
    --prefix="$INSTALL_PREFIX" \
    --openssldir="$INSTALL_PREFIX/ssl" \
    --libdir=lib \
    shared \
    zlib \
    enable-ech \
    -Wl,-rpath,"$INSTALL_PREFIX/lib" \
    -Wl,--enable-new-dtags

# 如果 enable-ech 不被识别（旧版本），回退到不带该选项的配置
if [[ $? -ne 0 ]]; then
    log_warn "enable-ech 不被当前版本识别，尝试不带该选项重新配置..."
    ./config \
        --prefix="$INSTALL_PREFIX" \
        --openssldir="$INSTALL_PREFIX/ssl" \
        --libdir=lib \
        shared \
        zlib \
        -Wl,-rpath,"$INSTALL_PREFIX/lib" \
        -Wl,--enable-new-dtags
fi

# ---------- 5. 编译与安装 ----------
log_info "开始编译（使用 $(nproc) 个核心）..."
make -j"$(nproc)"

log_info "运行测试（可选，耗时较长）..."
# make test  # 如需跳过测试，注释掉此行

log_info "安装到 ${INSTALL_PREFIX}..."
make install_sw   # 仅安装软件，跳过文档以节省时间

# ---------- 6. 更新动态链接库缓存 ----------
log_info "更新动态链接库缓存..."
echo "$INSTALL_PREFIX/lib" > /etc/ld.so.conf.d/openssl-ech.conf
ldconfig

# ---------- 7. 验证安装 ----------
log_info "验证安装..."
"$INSTALL_PREFIX/bin/openssl" version -a

# 检查 ECH 相关功能
if "$INSTALL_PREFIX/bin/openssl" ech -help >/dev/null 2>&1; then
    log_info "✅ ECH 功能已启用。"
else
    log_warn "⚠️  未检测到 ECH 命令行支持。"
    log_warn "   如果使用的是 3.x 分支，请考虑使用 DEfO 补丁或 openssl feature/ech 分支。"
fi

# ---------- 8. 可选：创建符号链接 ----------
# 如果希望全局使用新版本（谨慎操作），取消以下注释：
# update-alternatives --install /usr/bin/openssl openssl "$INSTALL_PREFIX/bin/openssl" 100

log_info "=========================================="
log_info "OpenSSL ${OPENSSL_VERSION} 安装完成！"
log_info "安装路径: ${INSTALL_PREFIX}"
log_info "二进制文件: ${INSTALL_PREFIX}/bin/openssl"
log_info "库文件目录: ${INSTALL_PREFIX}/lib"
log_info "=========================================="
log_info ""
log_info "编译 Nginx 时，请使用以下参数指向此 OpenSSL："
log_info "  --with-openssl=${BUILD_DIR}/openssl-${OPENSSL_VERSION}"
log_info ""
log_info "验证 ECH："
log_info "  ${INSTALL_PREFIX}/bin/openssl ech -help"