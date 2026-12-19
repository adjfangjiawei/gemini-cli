我不会启动任何进程。下面是目前改造版 Gemini CLI 的使用方法。

## 一、恢复之前的 AetherDB 测试

打开 PowerShell，直接执行：

```powershell
Set-Location F:\SoftwareDevelop\aetherdb

node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider openai --model gpt-6.3-astra --reasoning-effort persistent --resume-pipeline --yolo --skip-trust
```

它会自动读取之前的断点，跳过已完成的里程碑，继续开发。

上次确认已完成 M29，正在准备 M30。

**保持这个 PowerShell 窗口开启，可以最小化。**

## 二、启动一个新的自主开发任务

进入你需要开发的项目目录，然后执行：

```powershell
node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider openai --model gpt-6.3-astra --reasoning-effort persistent --autonomous --yolo --skip-trust -p "你的完整开发需求"
```

## 三、普通交互式使用

```powershell
node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider openai --model gpt-6.3-astra --reasoning-effort persistent
```

## 四、切换回 Gemini

等 Gemini API 密钥恢复正常后使用：

```powershell
node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider gemini --model gemini-4-carbon
```

## 五、查看测试进度

另开一个 PowerShell 窗口执行：

```powershell
Get-Content F:\SoftwareDevelop\aetherdb\.gemini\LIVE_STATUS.md
```

实时查看 API 调用记录：

```powershell
Get-Content "F:\SoftwareDevelop\aetherdb\.gemini\pipeline\2026-12-17T13-52-59-805Z\pipeline_trace.jsonl" -Tail 10 -Wait
```

查看运行进程：

```powershell
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
Where-Object { $_.CommandLine -like '*gemini.js*' } |
Select-Object ProcessId,ParentProcessId,CommandLine
```

## 六、主要参数

| 参数 | 作用 |
|---|---|
| `--provider openai` | 使用 GPT |
| `--provider gemini` | 使用 Gemini |
| `--reasoning-effort persistent` | 使用指定的持续执行模式 |
| `--autonomous` | 启用完整自主开发流水线 |
| `--resume-pipeline` | 恢复之前的自主开发任务 |
| `--simple` | 普通模式 |
| `--yolo` | 自动批准工具执行，具有修改文件和执行命令的权限 |
| `--skip-trust` | 跳过工作区信任确认 |

GPT 密钥和网关已经配置到 Windows 用户环境变量，无需重新填写。

如果 PowerShell 提示找不到 `node`，可以使用之前验证过的 Node 路径：

```powershell
$node = "C:\Program Files\WindowsApps\OpenAI.CodexPrimaryRuntime.v26-1216-1161-0_26.1216.11921_x64__3k8sg7r9htsxt\dependencies\node\bin\node.exe"
```

**恢复之前的测试只需要执行第一节的命令即可。** 启动前建议先用第五节的进程查询命令确认没有重复运行。