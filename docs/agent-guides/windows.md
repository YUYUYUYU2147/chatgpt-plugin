# Windows 操作与排障

[返回仓库指南](../../AGENTS.md) · [独立工作树与测试环境](testing.md#独立工作树)

## 文件与终端

- PowerShell 下用 rg 的 -g 指定通配符，路径参数传目录。全仓搜索排除 server/static。递归检索大目录时避开打包产物和临时目录。
- 临时 Node 代码用 PowerShell 单引号 here-string 管道交给 node -，按 UTF-8 读取。复杂脚本落系统临时目录，验证后删除并确认。
- 多行替换先检查换行，按行编辑并保留原换行。新生成文件比较可用 git diff --ignore-cr-at-eol。函数体或大块替换后立即 node --check。
- 文档、注释、命令与回复用相对路径、~ 或 %LOCALAPPDATA% 代替含用户名的绝对路径。路径卫生检查见 test/pathLeak.check.mjs。

## Git 与日志

- git rev-parse --short 每次只传一个修订。跨分支检索时逐个指定 ref，git grep 不支持 --branches 或 --remotes。
- 排查旧 Git Bash 日志时注意 MSYS 对 ref:path 参数的路径转换，可能误报对象不存在。在 PowerShell 直接重查。提交钩子由 Git 自行启动。
- 先创建被忽略的 temp/，长输出重定向到该目录。立即保存原命令退出码，再读取日志。不要用筛选管道的退出码判定测试结果。

```powershell
New-Item -ItemType Directory -Force temp | Out-Null
npm.cmd run check *> temp/check.log
$checkExit = $LASTEXITCODE
Write-Output "EXIT=$checkExit"
```
