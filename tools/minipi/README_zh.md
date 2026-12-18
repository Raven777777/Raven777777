# minipi

[English](README.md)

pi 的极简模式插件：只保留一个 `powershell` 工具，把系统提示词压缩到 `AGENT.md` + `TOOL.md`。

## 用法

```text
/minipi            # 切换开/关
/minipi on         # 只保留 powershell 工具，系统提示词替换为 AGENT.md + TOOL.md
/minipi off        # 恢复开启前的工具集
/minipi status     # 当前状态、使用的 shell、提示词大小、活动/已保存工具数
```

`/minipi` 的参数支持 Tab 补全。`pi --minipi` 启动时直接开启 minipi。

开启后：

- 唯一工具是 `powershell`；每轮运行前都会重新锁定工具集，防止别的扩展插回来。
- 系统提示词只包含本目录的 `AGENT.md` 和 `TOOL.md`，加一行当前工作目录和 shell。改动这两个文件后下一轮
  就生效，不用重载。
- 其他扩展注册的工具全部停用；项目上下文、技能、记忆、默认的 `tools`/`rules`/`docs` 段落以及其他扩展
  注入的提示词段落全部绕过。会话记录里存的也是同一份精简提示词，所以这些内容也不会以段落补丁的形式
  重新渗回来。
- 状态按会话分支保存；恢复会话、`/tree` 切换分支都会正确重建。在 minipi 开启期间运行过的会话，恢复时
  工具集会被记录成只剩 `powershell` —— 只要分支状态是关闭，这份记录下来的锁定就会自动解开，会话不会
  卡在 minipi 模式里。
- 开启前会检查 `pwsh`：找不到就报错并保持关闭，只有 Windows PowerShell 5.1 时会警告但仍可用。`AGENT.md`
  / `TOOL.md` 缺失或为空、或本会话里没有 `powershell` 工具（例如用了 `--tools read`）时开启同样失败并
  保持关闭。
- 开启失败绝不会把会话留在被锁定的工具集上。
- 开启后如果 `AGENT.md` 或 `TOOL.md` 变得不可读或为空，会继续使用上次成功加载的提示词。

## 安装

临时加载：

```bash
pi -e C:/Users/21248/Documents/GitHub/minipi/index.ts
```

永久安装：

```bash
pi install C:/Users/21248/Documents/GitHub/minipi
```

想要真正“只有 minipi”的运行环境（不加载任何其他扩展）：

```bash
pi -ne -e C:/Users/21248/Documents/GitHub/minipi/index.ts --minipi
```

## 工具

`powershell` 直接复用 pi 内置的 PowerShell 工具实现，因此保留原生行为：

- `command`：要执行的命令或多行脚本。
- `cwd`：本次调用的工作目录，绝对路径、相对会话目录、或 `~`。目录不存在时命令不会执行，直接报错。
- `timeout`：超时秒数，可选，无默认值，上限 2147483；超时会杀掉整个进程树。
- 输出边执行边流式显示；给模型的是尾部 2000 行 / 50KB，被截断时完整输出会存到临时文件并在结果里给出
  路径。
- 非零退出码、超时、中断都是错误结果，原因附在输出末尾。
- UTF-8 无 BOM 输出、关闭 ANSI 颜色、静默进度条，中文路径和日志不会乱码，也不浪费 token。
- 每次调用都是全新的 `pwsh -NoProfile -NonInteractive` 进程，变量不跨调用保留。
- 以 `param(...)` 或 `using namespace` 开头的命令不会被前置任何内容（包括 pi 自己的 UTF-8 前缀），因此
  这类脚本照样能解析。
- 命令里可以读到 `PI_SESSION_ID`、`PI_SESSION_FILE`、`PI_MODEL` 等环境变量。

## 要求

- Windows 上优先用 `pwsh` 7；只有 Windows PowerShell 5.1 时会警告但仍可用。非 Windows 上需要 `pwsh`
  在 `PATH` 中。
- `AGENT.md` 和 `TOOL.md` 必须存在且非空；缺失或为空时开启会失败并提示，不会影响 pi 启动。

## 限制

Pi 没有运行时卸载扩展的 API。`/minipi on` 能移除其他扩展的工具和系统提示词，但已加载扩展的事件处理器
仍然存在；如果某个扩展在 minipi 之后强制覆盖系统提示词，它仍可能生效。需要完全隔离时使用上面的 `-ne`
启动方式。