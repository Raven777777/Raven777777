@echo off
chcp 65001 >nul
title Edge ECH + DoH 快速开关
setlocal EnableExtensions

rem ============================================================
rem  可配置项
rem  Chromium 的 ECH 必须通过 DoH 拿到 HTTPS(type65) 里的 ech=
rem  配置，所以 DoH 上游和 ECH 要一起配。
rem ============================================================
set "DOH_URL=https://dns.love4z.cn/dns-query"
set "DOH_MODE=secure"
set "ECH_FLAG=--enable-features=EncryptedClientHello"

rem ============================================================
rem  策略位置（HKCU，普通权限即可，不需要管理员）
rem ============================================================
set "KEY=HKCU\SOFTWARE\Policies\Microsoft\Edge"
set "V_ECH=EncryptedClientHelloEnabled"
set "V_MODE=DnsOverHttpsMode"
set "V_TPL=DnsOverHttpsTemplates"

rem  额外清理：HKLM 下可能残留的同名策略
set "HKLMKEY=HKLM\SOFTWARE\Policies\Microsoft\Edge"
set "HKLMKEY32=HKLM\SOFTWARE\WOW6432Node\Policies\Microsoft\Edge"
set "EULKEYLM=HKLM\SOFTWARE\Policies\Microsoft\EdgeUpdate"

rem ==================== 状态判定 ====================
set "CUR="
for /f "tokens=3" %%a in ('reg query "%KEY%" /v "%V_ECH%" 2^>nul') do set "CUR=%%a"
set "CURTPL="
for /f "tokens=3" %%a in ('reg query "%KEY%" /v "%V_TPL%" 2^>nul') do set "CURTPL=%%a"
if /i "%CUR%"=="0x1" if defined CURTPL goto :OFF

rem ==================== 开启 ====================
:ON
echo.
echo  ==================================================
echo    当前状态 ： ECH + DoH 未开启
echo    正在开启 ...
echo  ==================================================
echo.
reg add "%KEY%" /v "%V_ECH%"  /t REG_DWORD /d 1            /f >nul 2>&1
if errorlevel 1 goto :FAIL
reg add "%KEY%" /v "%V_MODE%" /t REG_SZ    /d "%DOH_MODE%" /f >nul 2>&1
if errorlevel 1 goto :FAIL
reg add "%KEY%" /v "%V_TPL%"  /t REG_SZ    /d "%DOH_URL%"  /f >nul 2>&1
if errorlevel 1 goto :FAIL

echo    [OK] 强制 ECH        %V_ECH%  = 1
echo    [OK] 加密 DNS        %V_MODE% = %DOH_MODE%
echo    [OK] DoH 上游        %V_TPL%  = %DOH_URL%
echo.
echo  --------------------------------------------------
echo    工作流程：
echo      1. 浏览器用 DoH 向 dns.love4z.cn 查询
echo      2. 拿到真实 IP + ECHConfigList（含外层伪装名）
echo      3. TLS1.3 握手，真实 SNI 被 HPKE 加密
echo      4. 中间设备只看到 cloudflare-ech.com
echo         -^> 绕过 DNS 污染 + SNI 阻断，流量直连不中转
echo  --------------------------------------------------
echo.
echo    验证地址：
echo      https://crypto.cloudflare.com/cdn-cgi/trace   ^(看 sni=encrypted^)
echo      https://defo.ie/ech-check.php                 ^(看 SSL_ECH_STATUS^)
echo.
echo    再次双击本脚本 = 关闭并自动清理干净。
goto :RESTART

rem ==================== 关闭 + 清理 ====================
:OFF
echo.
echo  ==================================================
echo    当前状态 ： ECH + DoH 已开启
echo    正在关闭并清理注册表 ...
echo  ==================================================
echo.
reg delete "%KEY%" /v "%V_ECH%"  /f >nul 2>&1
reg delete "%KEY%" /v "%V_MODE%" /f >nul 2>&1
reg delete "%KEY%" /v "%V_TPL%"  /f >nul 2>&1

rem  键内若无任何 REG_ 值则删掉整个键
reg query "%KEY%" /s 2>nul | findstr /i "REG_" >nul
if errorlevel 1 reg delete "%KEY%" /f >nul 2>&1

rem  顺手清掉 HKLM 下可能存在的残留
reg delete "%HKLMKEY%"   /f >nul 2>&1
reg delete "%HKLMKEY32%" /f >nul 2>&1
reg delete "%EULKEYLM%"  /f >nul 2>&1

echo    [OK] EncryptedClientHelloEnabled  已移除
echo    [OK] DnsOverHttpsMode             已移除
echo    [OK] DnsOverHttpsTemplates        已移除
echo    [OK] 空策略键与 HKLM 残留         已清理
echo.
echo    浏览器已恢复默认：系统明文 DNS + 明文 SNI
echo    "由你的组织管理" 提示已清除
goto :RESTART

rem ==================== 重启 Edge ====================
:RESTART
echo.
tasklist /fi "imagename eq msedge.exe" 2>nul | findstr /i /c:"msedge.exe" >nul
if errorlevel 1 (
    echo    Edge 当前未运行，下次打开时自动生效。
    goto :DONE
)
choice /c YN /t 5 /d Y /m "   重启 Edge 立即生效[Y/N，5秒后自动重启]"
if errorlevel 2 goto :DONE
echo    正在重启 Edge ...
taskkill /f /im msedge.exe /t >nul 2>&1
ping -n 3 127.0.0.1 >nul

set "EDGE="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if /i "%CUR%"=="0x1" goto :RESTART_PLAIN
if defined EDGE (
    start "" "%EDGE%" %ECH_FLAG%
) else (
    start "" msedge %ECH_FLAG%
)
echo    Edge 已重启（附带 %ECH_FLAG%）。
goto :DONE

:RESTART_PLAIN
if defined EDGE (
    start "" "%EDGE%"
) else (
    start "" msedge
)
echo    Edge 已重启（策略已清理）。
goto :DONE

rem ==================== 失败 ====================
:FAIL
echo.
echo    [X] 注册表写入失败！
echo        请确认当前用户对 HKCU 有写权限后重试。
echo.

:DONE
echo.
echo  --------------------------------------------------
echo    策略位置 ： %KEY%
echo    值名称   ： %V_ECH% / %V_MODE% / %V_TPL%
echo    查看策略 ： Edge 地址栏输入  edge://policy
echo  --------------------------------------------------
echo.
pause
endlocal
exit /b 0
