# 千字文短码 · web2

匿名文本寄存：**输入内容 → 得到 8 位千字文码 → 凭码取回内容**。
纯 PHP + SQLite，无框架、无依赖、无需注册，**不做加密**。

```
录入：你好，世界 hello world
      ↓
短码：理后谷伊妇隐笙妙
      ↓
查询：还回原内容
```

---

## 特性

- **匿名**：无账号、无登录（仅用会话 Cookie 保存一次性结果）。
- **短码**：8 个千字文（字典 1000 个互异字，码内**不重复**）。
- **容量**：每条内容最多 **1024 个字符**（按 Unicode 字数，中英文一致）。
- **限流**：**每客户端生成、取回各每分钟 1 次**（两个独立桶，互不影响）。
- **刷新安全**：POST 后重定向（PRG），刷新页面不会重复提交。
- **查询**：输入 8 位千字文码即取回内容。
- **不加密**：数据库为明文 SQLite（`qzw.db`）。
- 单页、居中、极简 UI。

---

## 环境

- PHP **8.5**（已用 `D:\marss-main\php-8.5.10` 验证）
- 扩展：`pdo_sqlite`、`sqlite3`、`mbstring`（该 PHP 版本默认已带）

---

## 运行

```bash
# 在 D:\marss-main 下，用自带 PHP 起内置服务器
php-8.5.10\php.exe -S 127.0.0.1:8087 -t web2 web2\router.php

# 浏览器打开
http://127.0.0.1:8087/
```

生产环境把 **`web2/` 作为站点根目录**即可。

---

## 文件

| 文件 | 说明 |
|---|---|
| `index.php` | 单页应用：录入 / 查询 / 结果展示 |
| `lib.php` | 数据层：字典、短码生成、SQLite 访问、限流 |
| `dict.txt` | 1000 个互异千字文 |
| `style.css` | 极简样式 |
| `router.php` | 内置服务器路由（拦截 `qzw.db`、`data/`、点文件） |
| `.htaccess` | Apache：禁止下载数据库 |
| `qzw.db` | SQLite 数据库（**运行时自动创建**，与网站同目录） |
| `README.md` | 本文件 |

> 数据库及 WAL（`qzw.db-wal` / `qzw.db-shm`）会在运行时出现在 `web2/` 目录中。

---

## 数据库

```sql
CREATE TABLE notes (
    code       TEXT PRIMARY KEY,   -- 8 位千字文码
    content    TEXT NOT NULL,      -- 原文（明文）
    created_at INTEGER NOT NULL
);

CREATE TABLE rate_limit (
    ip      TEXT    NOT NULL,      -- 客户端 IP
    kind    TEXT    NOT NULL,      -- create / query
    last_at INTEGER NOT NULL,      -- 上次操作时间戳
    PRIMARY KEY (ip, kind)
);
```

- `journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=5000`。
- 首次运行自动建表并 `chmod 0640`。

---

## 短码

- 从 1000 个千字文中**随机取 8 个不重复字**（部分 Fisher–Yates）。
- 码空间：`P(1000,8) = 972,320,046,755,881,062,960,000 ≈ 9.72×10²³`（≈79.7 bit）。
- 冲突概率可忽略；写入前仍检测主键并重试。
- 非 8 字 / 含非字典字 → 判为非法。

---

## 限流

- 按 `REMOTE_ADDR` 识别客户端；**生成与取回各每分钟 1 次**，用 `kind`（`create` / `query`）分成**两个独立桶**，互不影响。
- 不足 60 秒则拒绝，并提示还需等待的秒数。
- 检查与写入在 `BEGIN IMMEDIATE` 事务中原子完成，避免并发绕过。
- 取回同样限速，同时**防止暴力猜码**（码空间 ≈79.7 bit，配合 1 次/分钟实际不可枚举）。
- 格式非法的取回（非 8 位 / 含非字典字）不消耗限额。
- 超过 1 天的限流记录自动清理（每次打开数据库时）。

> 反向代理后请正确设置真实 IP（否则所有人共用代理 IP）。
> 若信任 `X-Forwarded-For`，请在 `index.php` 中自行替换 `$clientIp` 来源。

---

## 安全须知（重要）

- **数据库明文**：`qzw.db` 里就是原始内容。
- **必须阻止其被 Web 下载**：
  - 内置服务器：`router.php` 已拦截（返回 404）。
  - Apache：`.htaccess` 已拦截 `*.db` / `qzw.db`。
  - Nginx 需自行添加：
    ```nginx
    location ~* /qzw\.db(-wal|-shm)?$ { deny all; return 404; }
    ```
- 短码即凭证：任何人拿到 8 位码即可读取内容（安全性来自 79.7 bit 码空间，不可枚举）。
- 输出均经 `htmlspecialchars(ENT_QUOTES|ENT_SUBSTITUTE)`，SQL 全部预处理语句（无注入）。
- **CSP + 安全响应头**：
  ```
  Content-Security-Policy: default-src 'none'; style-src 'self';
      script-src 'nonce-…'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  ```
  内联脚本用一次性 nonce（每次响应不同）。
- **会话 Cookie**：仅用于结果的一次性闪存，`HttpOnly; SameSite=Lax`。
- **刷新安全（PRG）**：POST 后 303 重定向，刷新不会重复提交。
- 无 CSRF 校验（匿名、无凭据）；公网部署建议在反代层再加全局限流。

---

## 限制

- 单条内容 ≤ **1024 字符**。
- 生成、取回各每分钟 1 次。
- 不做内容编辑/删除；数据库文件可自行备份。
