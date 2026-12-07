<?php
declare(strict_types=1);
require __DIR__ . '/lib.php';

/* ---------- 安全响应头 ---------- */
$nonce = base64_encode(random_bytes(16));
header("Content-Security-Policy: default-src 'none'; style-src 'self'; script-src 'nonce-$nonce'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

/* ---------- 会话（仅用于闪存，匿名） ---------- */
session_set_cookie_params(['httponly' => true, 'samesite' => 'Lax']);
session_start();

$isPost = ($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'POST';
$error = null;
$code = null;      // 生成结果
$content = null;   // 取回结果
$input = '';

/* ---------- POST：处理后重定向（PRG），避免刷新重复提交 ---------- */
if ($isPost) {
    $action = (string)($_POST['action'] ?? '');
    $input  = (string)($_POST['input'] ?? '');

    try {
        $dict = qzw_dict();

        if ($action === 'create') {
            // 判空：去掉所有空白（含全角空格 U+3000 / 不换行空格 U+00A0）
            if (preg_replace('/[\s\x{3000}\x{00A0}]+/u', '', $input) === '') {
                $error = '请输入内容';
            } else {
                $len = mb_strlen($input, 'UTF-8');
                if ($len > CONTENT_MAX) {
                    $error = '最多 ' . CONTENT_MAX . ' 字（当前 ' . $len . ' 字）';
                } else {
                    $ip = (string)($_SERVER['REMOTE_ADDR'] ?? 'unknown');
                    $store = new Store();
                    try {
                        $attempts = 0;
                        while (true) {
                            $attempts++;
                            try {
                                do {
                                    $c = qzw_make_code($dict);
                                } while ($store->exists($c));
                                $wait = $store->tryCreate($c, $input, $ip, RATE_SECONDS);
                                if ($wait > 0) {
                                    $error = '每分钟只能生成一条，请 ' . $wait . ' 秒后再试';
                                } else {
                                    $code = $c;
                                }
                                break;
                            } catch (PDOException $e) {
                                if ($attempts < 5 && str_contains($e->getMessage(), 'UNIQUE')) {
                                    continue;
                                }
                                throw $e;
                            }
                        }
                    } finally {
                        $store->close();
                    }
                }
            }
        } elseif ($action === 'query') {
            $q = trim($input);
            if (!qzw_valid_code($q)) {
                $error = '请输入 8 位千字文码';
            } else {
                $ip = (string)($_SERVER['REMOTE_ADDR'] ?? 'unknown');
                $store = new Store();
                try {
                    $wait = $store->tryRate('query', $ip, RATE_SECONDS);   // 取回同样限速
                    if ($wait > 0) {
                        $error = '每分钟只能取回一条，请 ' . $wait . ' 秒后再试';
                    } else {
                        $content = $store->find($q);
                    }
                } finally {
                    $store->close();
                }
                if ($error === null && $content === null) {
                    $error = '未找到该码';
                }
            }
        }
    } catch (Throwable $e) {
        $error = '服务异常：' . $e->getMessage();
    }

    $_SESSION['flash'] = ['input' => $input, 'error' => $error, 'code' => $code, 'content' => $content];
    $self = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
    header('Location: ' . $self, true, 303);
    exit;
}

/* ---------- GET：取出闪存 ---------- */
$flash = $_SESSION['flash'] ?? null;
unset($_SESSION['flash']);
if (is_array($flash)) {
    $input   = (string)($flash['input'] ?? '');
    $error   = $flash['error'] ?? null;
    $code    = $flash['code'] ?? null;
    $content = $flash['content'] ?? null;
}

function h(?string $s): string
{
    return htmlspecialchars((string)$s, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
}
?>
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>千字文短码</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<main>
  <h1>千字文短码</h1>

  <form method="post" autocomplete="off">
    <textarea name="input" placeholder="输入内容，或粘贴 8 位短码"><?= h($input) ?></textarea>
    <div class="btns">
      <button type="submit" name="action" value="create">生成</button>
      <button type="submit" name="action" value="query" class="ghost">取回</button>
    </div>
  </form>

  <?php if ($error !== null): ?>
    <p class="err"><?= h($error) ?></p>
  <?php elseif ($code !== null): ?>
    <p class="out code" title="点击复制"><?= h($code) ?></p>
  <?php elseif ($content !== null): ?>
    <pre class="out content" title="点击复制"><?= h($content) ?></pre>
  <?php endif; ?>
</main>

<script nonce="<?= h($nonce) ?>">
document.querySelectorAll('.out').forEach(el => {
  el.addEventListener('click', async () => {
    const t = el.textContent;
    try { await navigator.clipboard.writeText(t); }
    catch (e) {
      const x = document.createElement('textarea');
      x.value = t; document.body.appendChild(x); x.select();
      try { document.execCommand('copy'); } catch (_) {}
      x.remove();
    }
    const old = el.textContent; el.textContent = '已复制';
    setTimeout(() => { el.textContent = old; }, 900);
  });
});
</script>
</body>
</html>
