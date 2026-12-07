<?php
// 内置服务器路由：拦截数据库、data/ 与点文件；静态文件放行；其它交给 index.php
declare(strict_types=1);

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';

$blocked = ($path !== '/' && (
       preg_match('#^/\.#', $path)                       // 点文件
    || preg_match('#^/data(/|$)#i', $path)               // data 目录
    || preg_match('#\.db(-wal|-shm)?$#i', $path)         // 数据库及其 WAL
    || stripos($path, 'qzw.db') !== false                // 明确点名
));

if ($blocked) {
    http_response_code(404);
    echo '404 Not Found';
    return true;
}

$real = realpath(__DIR__ . $path);
if ($path !== '/' && $real !== false && is_file($real)
    && str_starts_with($real, __DIR__) && !str_ends_with($real, '.php')) {
    return false;   // 静态文件交给内置服务器
}

require __DIR__ . '/index.php';
return true;
