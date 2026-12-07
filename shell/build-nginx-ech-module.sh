#!/bin/bash
#
# hot-upgrade-nginx-ech.sh
# 重新编译 Nginx 核心以支持 ECH，并执行热升级，保持原配置不变
#

set -euo pipefail

# ================= 可配置变量 =================
NGINX_PREFIX="/opt/ace/server/nginx"                # Nginx 安装前缀
NGINX_SBIN="${NGINX_PREFIX}/sbin/nginx"             # Nginx 二进制路径
NGINX_PID="${NGINX_PREFIX}/logs/nginx.pid"          # PID 文件路径
OPENSSL_ECH_DIR="/opt/openssl-ech"                  # OpenSSL ECH 安装路径（已编译安装好的）
WORK_DIR="/usr/local/src/nginx-ech-hot-upgrade"     # 编译工作目录
# ==============================================

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'
log_info()  { echo -e "${GREEN}[INFO]${NC} $*"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
log_error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ---------- 1. 检查 ----------
[[ $EUID -ne 0 ]] && { log_error "请使用 root 运行。"; exit 1; }
[[ ! -f "$NGINX_SBIN" ]] && { log_error "找不到 Nginx 二进制: $NGINX_SBIN"; exit 1; }
[[ ! -f "${OPENSSL_ECH_DIR}/include/openssl/ssl.h" ]] && {
    log_error "找不到 OpenSSL ECH 头文件: ${OPENSSL_ECH_DIR}/include/openssl/ssl.h"
    log_error "请确认 OpenSSL 已编译并安装到 ${OPENSSL_ECH_DIR}"
    exit 1
}

# ---------- 2. 获取当前版本和编译参数 ----------
NGINX_VERSION=$(nginx -v 2>&1 | grep -oP 'nginx/\K[0-9.]+')
CONFIGURE_ARGS=$(nginx -V 2>&1 | sed -n 's/.*configure arguments: //p')
log_info "当前 Nginx 版本: ${NGINX_VERSION}"
log_info "原始编译参数已记录。"

# ---------- 3. 备份 ----------
BACKUP_DIR="/opt/nginx-backup-$(date +%Y%m%d%H%M%S)"
mkdir -p "$BACKUP_DIR"
cp "$NGINX_SBIN" "${BACKUP_DIR}/nginx.bak"
cp -r "${NGINX_PREFIX}/conf" "${BACKUP_DIR}/conf.bak"
log_info "备份已保存至: ${BACKUP_DIR}"

# ---------- 4. 准备源码 ----------
mkdir -p "$WORK_DIR" && cd "$WORK_DIR"
TARBALL="nginx-${NGINX_VERSION}.tar.gz"
[[ ! -f "$TARBALL" ]] && wget -q "https://nginx.org/download/${TARBALL}"
[[ ! -d "nginx-${NGINX_VERSION}" ]] && tar -xzf "$TARBALL"
cd "nginx-${NGINX_VERSION}"

# ---------- 5. 处理编译参数 ----------
log_info "处理编译参数..."

# 5.1 移除 --with-openssl 和 --with-openssl-opt（避免 Nginx 去源码目录找 ./config）
CLEAN_ARGS=$(echo "$CONFIGURE_ARGS" \
    | sed 's|--with-openssl=[^ ]*||g' \
    | sed 's|--with-openssl-opt=[^ ]*||g')

# 5.2 将 AWS-LC 的头文件和库路径替换为 OpenSSL ECH 的路径
#     同时为链接器加上 rpath，确保运行时能找到 /opt/openssl-ech/lib 下的库
CLEAN_ARGS=$(echo "$CLEAN_ARGS" \
    | sed "s|-I/opt/ace/server/nginx/src/aws-lc/install/include|-I${OPENSSL_ECH_DIR}/include|g" \
    | sed "s|-L/opt/ace/server/nginx/src/aws-lc/install/lib|-L${OPENSSL_ECH_DIR}/lib -Wl,-rpath,${OPENSSL_ECH_DIR}/lib|g")

log_info "修正后的编译参数:"
echo "$CLEAN_ARGS"

# ---------- 6. 配置编译 ----------
log_info "配置编译参数（保留原参数 + 指向 OpenSSL ECH）..."

eval "./configure \
    ${CLEAN_ARGS} \
    --with-http_ssl_module"

# ---------- 7. 编译 ----------
log_info "编译中（使用 $(nproc) 核心）..."
make -j"$(nproc)"

# ---------- 8. 检查新二进制 ----------
NEW_BIN="objs/nginx"
[[ ! -f "$NEW_BIN" ]] && { log_error "编译失败，未找到 ${NEW_BIN}"; exit 1; }

# 验证新二进制是否链接到了 OpenSSL ECH
log_info "检查新二进制的 OpenSSL 链接信息..."
"$NEW_BIN" -V 2>&1 | grep -o 'built with OpenSSL[^,]*' || true

log_info "✅ 新二进制编译成功。"

# ---------- 9. 替换并测试配置 ----------
cp -f "$NEW_BIN" "$NGINX_SBIN"
if ! "$NGINX_SBIN" -t; then
    log_error "新二进制配置检查失败，正在回滚..."
    cp "${BACKUP_DIR}/nginx.bak" "$NGINX_SBIN"
    exit 1
fi
log_info "✅ 新二进制配置检查通过。"

# ---------- 10. 热升级 ----------
OLD_PID=$(cat "$NGINX_PID" 2>/dev/null || echo "")
if [[ -z "$OLD_PID" ]]; then
    log_warn "未找到运行中的 Nginx 主进程，直接启动新版本。"
    "$NGINX_SBIN"
else
    log_info "旧主进程 PID: ${OLD_PID}，发送 USR2 启动新 master..."
    kill -USR2 "$OLD_PID"
    sleep 2

    if ! ps aux | grep -q "[n]ginx: master process"; then
        log_error "新 master 进程未启动，回滚中..."
        cp "${BACKUP_DIR}/nginx.bak" "$NGINX_SBIN"
        exit 1
    fi
    log_info "✅ 新 master 已启动，两组进程并行运行中。"

    OLD_PID_FILE="${NGINX_PID}.oldbin"
    if [[ -f "$OLD_PID_FILE" ]]; then
        OLD_MASTER_PID=$(cat "$OLD_PID_FILE")
        log_info "向旧 master (PID: ${OLD_MASTER_PID}) 发送 WINCH..."
        kill -WINCH "$OLD_MASTER_PID"
        sleep 2
        log_info "向旧 master 发送 QUIT..."
        kill -QUIT "$OLD_MASTER_PID"
        log_info "✅ 旧进程已退出。"
    fi
fi

# ---------- 11. 验证 ----------
log_info "=========================================="
log_info "✅ 热升级完成！"
log_info "当前版本:"
nginx -v 2>&1
log_info "OpenSSL 信息:"
nginx -V 2>&1 | grep -o 'built with OpenSSL[^,]*'
log_info ""
log_info "后续步骤："
log_info "1. 生成 ECH 密钥："
log_info "   ${OPENSSL_ECH_DIR}/bin/openssl ech -public_name your-cover-domain.com -out /etc/nginx/ech/your.pem.ech"
log_info ""
log_info "2. 在 server 块中添加："
log_info "   ssl_ech_file /etc/nginx/ech/your.pem.ech;"
log_info ""
log_info "3. 重新加载 Nginx："
log_info "   nginx -t && nginx -s reload"
log_info ""
log_info "如需回滚，请执行:"
log_info "  cp ${BACKUP_DIR}/nginx.bak ${NGINX_SBIN}"
log_info "=========================================="