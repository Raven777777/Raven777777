#!/usr/bin/env python3
"""
Simple HTTP/HTTPS proxy server.

Usage:
    python3 proxy.py [listen_host] [listen_port]
    # 默认 127.0.0.1:4443

Test:
    curl -x http://127.0.0.1:4443 http://example.com
    curl -x http://127.0.0.1:4443 https://example.com
"""
import socket
import socketserver
import threading
import sys
import traceback

LISTEN_HOST = '127.0.0.1'
LISTEN_PORT = 4443
MAX_HEADER = 65536
BUFSIZE = 65536
TIMEOUT = 30


class ProxyHandler(socketserver.StreamRequestHandler):
    # ---- 入口：捕获所有异常，避免连接被"静默"关闭 ----
    def handle(self):
        try:
            self._proxy()
        except Exception:
            traceback.print_exc()

    def _proxy(self):
        # 1. 请求行
        raw = self.rfile.readline(MAX_HEADER)
        if not raw:
            return
        try:
            request_line = raw.decode('latin-1').rstrip('\r\n')
        except Exception:
            self._send_error(400, 'Bad Request')
            return

        parts = request_line.split()
        if len(parts) != 3:
            self._send_error(400, 'Bad Request')
            return
        method, target, version = parts

        # 2. 请求头
        headers = []
        while True:
            line = self.rfile.readline(MAX_HEADER)
            if not line:
                return
            line = line.decode('latin-1').rstrip('\r\n')
            if line == '':
                break
            headers.append(line)

        # 3. 分发
        if method.upper() == 'CONNECT':
            self._handle_connect(target)
        else:
            self._handle_http(method, target, headers)

    # ------------------------------------------------------------------
    # CONNECT: HTTPS 隧道
    # ------------------------------------------------------------------
    def _handle_connect(self, target):
        host, _, port_s = target.partition(':')
        port = int(port_s) if port_s else 443
        if not host:
            self._send_error(400, 'Bad CONNECT target')
            return

        try:
            upstream = socket.create_connection((host, port), timeout=TIMEOUT)
        except Exception as e:
            self._send_error(502, f'Bad Gateway: {e}')
            return

        try:
            # 必须先回 200 再开始转发 TLS 数据
            self.wfile.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
            self.wfile.flush()
            self._tunnel(upstream)
        finally:
            try:
                upstream.close()
            except Exception:
                pass

    def _tunnel(self, upstream):
        """客户端 <-> 上游 双向转发"""
        def up_to_client():
            try:
                while True:
                    data = upstream.recv(BUFSIZE)
                    if not data:
                        break
                    self.connection.sendall(data)
            except Exception:
                pass
            finally:
                try:
                    self.connection.shutdown(socket.SHUT_WR)
                except Exception:
                    pass

        def client_to_up():
            try:
                while True:
                    # 用 rfile.read1 避免阻塞等填满 buffer，并保留已预读数据
                    data = self.rfile.read1(BUFSIZE)
                    if not data:
                        break
                    upstream.sendall(data)
            except Exception:
                pass
            finally:
                try:
                    upstream.shutdown(socket.SHUT_WR)
                except Exception:
                    pass

        t1 = threading.Thread(target=up_to_client, daemon=True)
        t2 = threading.Thread(target=client_to_up, daemon=True)
        t1.start(); t2.start()
        t1.join();  t2.join()

    # ------------------------------------------------------------------
    # 普通 HTTP 请求（绝对 URI 形式）
    # ------------------------------------------------------------------
    def _handle_http(self, method, target, headers):
        # 3.1 解析目标
        if target.startswith('http://'):
            rest = target[7:]
            host_port, _, path = rest.partition('/')
            path = '/' + path
        elif target.lower().startswith('https://'):
            # 走代理的 HTTPS 一定用 CONNECT，这里只能告诉客户端
            self._send_error(400, 'HTTPS via proxy requires CONNECT')
            return
        else:
            # origin-form: GET /path —— 用 Host 头补齐
            path = target
            host_port = None
            for h in headers:
                if h.lower().startswith('host:'):
                    host_port = h.split(':', 1)[1].strip()
                    break
            if not host_port:
                self._send_error(400, 'Missing Host header')
                return

        host, _, port_s = host_port.partition(':')
        port = int(port_s) if port_s else 80
        if not host:
            self._send_error(400, 'Bad host')
            return

        # 3.2 连接上游
        try:
            upstream = socket.create_connection((host, port), timeout=TIMEOUT)
        except Exception as e:
            self._send_error(502, f'Bad Gateway: {e}')
            return

        try:
            # 3.3 组装上游请求头：剥离 hop-by-hop，重建 Host
            out_headers = []
            for h in headers:
                low = h.lower()
                if low.startswith(('proxy-connection:', 'connection:', 'host:')):
                    continue
                out_headers.append(h)

            # 3.4 Content-Length（有 body 才转）
            content_length = 0
            for h in headers:
                if h.lower().startswith('content-length:'):
                    try:
                        content_length = int(h.split(':', 1)[1].strip())
                    except ValueError:
                        content_length = 0
                    break

            req = f'{method} {path} HTTP/1.1\r\nHost: {host_port}\r\n'
            for h in out_headers:
                req += h + '\r\n'
            req += 'Connection: close\r\n\r\n'
            upstream.sendall(req.encode('latin-1'))

            # 3.5 转发请求体
            remaining = content_length
            while remaining > 0:
                chunk = self.rfile.read(min(BUFSIZE, remaining))
                if not chunk:
                    break
                upstream.sendall(chunk)
                remaining -= len(chunk)

            # 3.6 转发上游响应（不解析，保证不会因为写一半而出现空回复）
            while True:
                data = upstream.recv(BUFSIZE)
                if not data:
                    break
                self.wfile.write(data)
                self.wfile.flush()
        finally:
            try:
                upstream.close()
            except Exception:
                pass

    # ------------------------------------------------------------------
    # 兜底错误响应
    # ------------------------------------------------------------------
    def _send_error(self, code, message):
        reason = {
            400: 'Bad Request',
            501: 'Not Implemented',
            502: 'Bad Gateway',
        }.get(code, 'Error')
        try:
            body = f'{code} {message}\n'.encode('utf-8')
            resp = (
                f'HTTP/1.1 {code} {reason}\r\n'
                f'Content-Type: text/plain; charset=utf-8\r\n'
                f'Content-Length: {len(body)}\r\n'
                f'Connection: close\r\n\r\n'
            ).encode('latin-1') + body
            self.wfile.write(resp)
            self.wfile.flush()
        except Exception:
            traceback.print_exc()


class ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    host = sys.argv[1] if len(sys.argv) > 1 else LISTEN_HOST
    port = int(sys.argv[2]) if len(sys.argv) > 2 else LISTEN_PORT
    with ThreadingTCPServer((host, port), ProxyHandler) as server:
        print(f'Proxy listening on {host}:{port}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print('\nShutting down')


if __name__ == '__main__':
    main()