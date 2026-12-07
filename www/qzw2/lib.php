<?php
declare(strict_types=1);

/**
 * 千字文短码 · 数据层
 * - 直接使用站点同目录的 SQLite 文件 qzw.db（不加密）
 * - 每客户端每 RATE_SECONDS 秒最多新增 1 条
 */

const CONTENT_MAX  = 1024;   // 内容上限：1024 个字符（中英文等按字数）
const CODE_LEN     = 8;      // 千字文码长度
const RATE_SECONDS = 60;     // 每客户端添加间隔（秒）

/** 数据库文件：站点同目录 qzw.db */
function qzw_db_path(): string
{
    return __DIR__ . DIRECTORY_SEPARATOR . 'qzw.db';
}

/** 千字文字典（1000 个互异字） */
function qzw_dict(): array
{
    static $dict = null;
    if ($dict === null) {
        $s = trim((string)file_get_contents(__DIR__ . DIRECTORY_SEPARATOR . 'dict.txt'));
        $dict = preg_split('//u', $s, -1, PREG_SPLIT_NO_EMPTY) ?: [];
        if (count($dict) !== 1000) {
            throw new RuntimeException('字典文件异常，应为 1000 字');
        }
    }
    return $dict;
}

/** 生成 8 位互不重复的千字文码 */
function qzw_make_code(array $dict): string
{
    $n = count($dict);
    $picked = [];
    for ($i = 0; $i < CODE_LEN; $i++) {
        $j = random_int($i, $n - 1);          // 部分 Fisher–Yates：保证不重复
        $t = $dict[$i]; $dict[$i] = $dict[$j]; $dict[$j] = $t;
        $picked[] = $dict[$i];
    }
    return implode('', $picked);
}

/** 校验是否为合法的 8 位千字文码 */
function qzw_valid_code(string $code): bool
{
    $chars = preg_split('//u', $code, -1, PREG_SPLIT_NO_EMPTY) ?: [];
    if (count($chars) !== CODE_LEN) {
        return false;
    }
    $set = array_flip(qzw_dict());
    foreach ($chars as $c) {
        if (!isset($set[$c])) {
            return false;
        }
    }
    return true;
}

/** SQLite 访问 + 限流 */
final class Store
{
    private ?PDO $pdo;

    public function __construct()
    {
        $fresh = !is_file(qzw_db_path());
        $this->pdo = new PDO('sqlite:' . qzw_db_path(), null, null, [
            PDO::ATTR_ERRMODE  => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_TIMEOUT  => 5,
        ]);
        $this->pdo->exec('PRAGMA busy_timeout = 5000');
        $this->pdo->exec('PRAGMA journal_mode = WAL');
        $this->pdo->exec('PRAGMA synchronous = NORMAL');
        $this->pdo->exec(
            'CREATE TABLE IF NOT EXISTS notes (
                code       TEXT PRIMARY KEY,
                content    TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )'
        );
        $this->pdo->exec(
            'CREATE TABLE IF NOT EXISTS rate_limit (
                ip      TEXT    NOT NULL,
                kind    TEXT    NOT NULL,
                last_at INTEGER NOT NULL,
                PRIMARY KEY (ip, kind)
            )'
        );
        // 旧版表结构（无 kind 列）自动迁移
        $cols = $this->pdo->query('PRAGMA table_info(rate_limit)')->fetchAll(PDO::FETCH_ASSOC);
        $hasKind = false;
        foreach ($cols as $c) {
            if (($c['name'] ?? '') === 'kind') { $hasKind = true; break; }
        }
        if (!$hasKind) {
            $this->pdo->exec('DROP TABLE rate_limit');
            $this->pdo->exec(
                'CREATE TABLE rate_limit (
                    ip      TEXT    NOT NULL,
                    kind    TEXT    NOT NULL,
                    last_at INTEGER NOT NULL,
                    PRIMARY KEY (ip, kind)
                )'
            );
        }
        if ($fresh) {
            @chmod(qzw_db_path(), 0640);
        }

        // 清理超过 1 天的限流记录（表很小，每次都做）
        $this->pdo->exec('DELETE FROM rate_limit WHERE last_at < ' . (time() - 86400));
    }

    public function exists(string $code): bool
    {
        $st = $this->pdo->prepare('SELECT 1 FROM notes WHERE code = ? LIMIT 1');
        $st->execute([$code]);
        return $st->fetchColumn() !== false;
    }

    public function find(string $code): ?string
    {
        $st = $this->pdo->prepare('SELECT content FROM notes WHERE code = ? LIMIT 1');
        $st->execute([$code]);
        $v = $st->fetchColumn();
        return $v === false ? null : (string)$v;
    }

    public function count(): int
    {
        return (int)$this->pdo->query('SELECT COUNT(*) FROM notes')->fetchColumn();
    }

    /**
     * 限流 + 写入，原子完成（生成）。
     * @return int 0 表示成功；>0 表示还需等待的秒数
     */
    public function tryCreate(string $code, string $content, string $ip, int $cooldown): int
    {
        return $this->rate('create', $ip, $cooldown, function (int $now) use ($code, $content): void {
            $st = $this->pdo->prepare('INSERT INTO notes(code, content, created_at) VALUES(?, ?, ?)');
            $st->execute([$code, $content, $now]);
        });
    }

    /**
     * 仅限流，不写入（取回）。
     * @return int 0 表示允许；>0 表示还需等待的秒数
     */
    public function tryRate(string $kind, string $ip, int $cooldown): int
    {
        return $this->rate($kind, $ip, $cooldown, null);
    }

    /** 限流核心：同一 (ip, kind) 在 cooldown 秒内只允许一次 */
    private function rate(string $kind, string $ip, int $cooldown, ?callable $write): int
    {
        $this->pdo->exec('BEGIN IMMEDIATE');
        try {
            $st = $this->pdo->prepare('SELECT last_at FROM rate_limit WHERE ip = ? AND kind = ?');
            $st->execute([$ip, $kind]);
            $last = (int)($st->fetchColumn() ?: 0);
            $now  = time();

            if ($last > 0 && ($now - $last) < $cooldown) {
                $this->pdo->exec('ROLLBACK');
                return $cooldown - ($now - $last);
            }

            if ($write !== null) {
                $write($now);
            }

            $st = $this->pdo->prepare(
                'INSERT INTO rate_limit(ip, kind, last_at) VALUES(?, ?, ?)
                 ON CONFLICT(ip, kind) DO UPDATE SET last_at = excluded.last_at'
            );
            $st->execute([$ip, $kind, $now]);

            $this->pdo->exec('COMMIT');
            return 0;
        } catch (Throwable $e) {
            try { $this->pdo->exec('ROLLBACK'); } catch (Throwable $_) {}
            throw $e;
        }
    }

    public function close(): void
    {
        $this->pdo = null;
    }
}
