# DyNode MCP

DyNode MCP 让 agent 用小节和分拍直接制谱。服务器默认通过本机 stdio 接入 MCP 客户端，也支持 Streamable HTTP。默认按需启动独立的 DyNode 窗口。谱师也可以在已有工程中输入 `.mcp start`，让 Agent 按会话 ID 连接。详见[连接现有窗口与 Dynaria 制谱](docs/dynaria.md)。制谱、撤销、DYN 读写和 XML 导出由编辑器处理。本项目使用 GPT 6.2 Sol 开发。

## 启动

1. 准备带 MCP 桥接的 Windows 版 DyNode，并保留可执行文件旁的游戏数据和扩展。使用实时连接和 Dynaria 工具请更新至 [v0.2.9-beta](https://github.com/Jerry-1031/DyNode/releases/tag/v0.2.9-beta)，点 `Assets`，下载 `DyNode.zip` 并解压。
   - 下载自行构建时使用 [Jerry-1031/DyNode](https://github.com/Jerry-1031/DyNode)，本项目也是基于这个版本构建。
2. 安装 Node.js 22 或更新版本。克隆本仓库，在仓库根目录运行 `npm ci --omit=dev` 安装运行依赖。仓库已包含编译好的 `dist/index.js` 及其配套模块。
3. 将下列 TOML 加入 MCP 配置，填写本机绝对路径（下载解压好的 Release 中的 `DyNode.exe`）并重新连接。

```toml
[mcp_servers.dynode]
command = "node"
args = ["C:/path/to/dynode-mcp/dist/index.js"]

[mcp_servers.dynode.env]
DYNODE_EXECUTABLE = "C:/path/to/built/DyNode.exe"
```

### 用 .env 保存启动配置（可选）

在仓库根目录运行 `Copy-Item .env.example .env`，编辑 `.env` 并重启服务。stdio 和 HTTP 都会自动读取与 `package.json` 同目录的 `.env`，启动时的工作目录不影响读取。系统、终端或 MCP 客户端已经设置的环境变量优先。没有 `.env` 时仍可按原方式启动。

```dotenv
DYNODE_EXECUTABLE="D:/DyNode_MCP/DyNode.exe"
DYNODE_HTTP_TOKEN=
DYNODE_HTTP_HOST=127.0.0.1
DYNODE_HTTP_PORT=8787
```

- **stdio** 只需填写 `DYNODE_EXECUTABLE`，可以省略上面 TOML 中的 `[mcp_servers.dynode.env]` 配置段。
- **HTTP** 运行 `node -p "require('node:crypto').randomBytes(32).toString('hex')"`，把生成的令牌填到 `DYNODE_HTTP_TOKEN=` 后，再运行 `node dist/index.js --http`。客户端需单独配置同一个令牌。使用 Docker 时按下文调整监听地址，客户端 URL 中的端口也要与配置一致。

Git 已忽略 `.env`，请勿分享此文件或将真实令牌写入 `.env.example`。

## Agent 的写谱流程

1. **建谱或开谱**。只有音频时，用 `dynode_create_chart`，例如 `{"title":"曲名","audioPath":"C:/charts/song.ogg","bpm":150}`。已有谱面时，用 `dynode_open_chart` 传 `path`，供编辑的原生工程是 `.dyn`，实机 `.xml` 或旧版 `.dy` 会导入为工程。音频缺失或指向错误时可同时传 `audioPath`。
2. **先核对 Timing**。用 `dynode_get_chart` 查拍号、BPM、首拍偏移和每个 Timing 点对应的小节。新建的 120 BPM、4/4、首拍 0 ms 是默认值，按音频核对后再写键。用 `dynode_import_osu` 导入匹配的 Timing，或用 `dynode_edit_timing` 逐点设定。用 `dynode_spectrogram` 查看音频片段后，可以把毫秒时间传给 `dynode_locate`，例如 `{"points":[{"timeMs":62000}]}`，再把它返回的 `at` 用来查谱或写键。
3. **批量写音符**。用 `dynode_add_notes` 传下面这样的参数。默认面和键型为正面和 Tap。省略宽度时，正面用 1.00，左右面用 2.00。
4. **复查并保存**。用 `dynode_list_notes` 按面和小节范围查询。下页将返回的 `nextOffset` 传作 `offset`。用当前打开谱面的 ID 调用 `dynode_update_notes`、`dynode_delete_notes` 或 `dynode_run_command`。用 `dynode_save_chart` 保存可继续编辑的工程，例如 `{"path":"C:/charts/song-edited.dyn"}`。需要实机谱时，再用 `dynode_export_chart` 向另一个 `.xml` 路径导出。

查看整体排布时调用 `dynode_preview_chart` 返回 DynaChartView PNG。提供 `from` / `to` 小节坐标，或 `startMs` / `endMs` 音频毫秒区间，查看局部；省略范围时预览开头最多 8 小节。模型可听音频时调用 `dynode_preview_audio`，无范围则返回原始音频，有范围则通过 FFmpeg 返回不超过 60 秒的 WAV。音频区间也可用小节坐标；若模型或 MCP 客户端不支持音频内容块，请使用频谱图辅助采音。

用户如果同时给了参考音频和 osu! / osu!mania 谱面，先用参考音频建谱，再用 `dynode_import_osu` 导入 Timing，采音时可以参考原谱物件。创作时可用谱面预览查看排键，用音频预览或频谱图核对采音。

```json
{
  "notes": [
    { "at": { "bar": 12, "fraction": "3/8" }, "face": "front", "position": 2 },
    {
      "type": "hold", "face": "left", "position": 3.5,
      "at": { "bar": 12, "fraction": "1/2" },
      "until": { "bar": 13 }
    }
  ]
}
```

`bar` 从 1 开始。`fraction` 是整小节内的相对位置，可以写成 `"2/4"` 或 `0.5`，省略表示小节起点。在 4/4 中，`"1/4"` 对应第 2 拍，在 3/4 中，第 2 拍写成 `"1/3"`。跨拍号和 BPM 的换算跟随 DyNode Timing。Timing 点可以提前启一个小节，写入时跳过被截短的区段。Hold 用 `until` 明确尾点，内部尾键由 DyNode 管理。读取结果还提供 `timeMs` 和 `endMs` 来和音频对齐。修改 Timing 时，已有音符的音频时间保持原值。

## 音符与文件格式

- MCP 和 `.dyn` 的 `position` 都是中心点，`width` 是完整宽度。Dynamix / Dynamaker 的 XML `m_position` 是左边缘。导出时 DyNode 写入 `m_position = position - width / 2`，导入时加回半宽。例如中心 2.5、宽度 1 的键在 XML 中是 2.0。
- 侧面的 Region 分开设置。PAD 对应 Tap/Hold，MIXER 对应 Chain，MULTI 允许三种音符。
- `at` 和 `until` 相同时是零时长 Hold。MCP 列表中的 Hold 算一个事件，XML 则以同面的 `HOLD` 和 `SUB` 两条资产表示。
- 小节坐标按编辑器 Timing 计算。导出实机 XML 时，DyNode 把音频时间映射到固定 base BPM 的时间坐标。

### 位置与键宽

| 参数 | MCP 支持范围 | 推荐范围 | 新写音符的分度 |
| --- | --- | --- | --- |
| `position` 中心 | `[-1.0, 6.0]` | `[0.0, 5.0]`，优先用 `[0.5, 4.5]` | 0.1 |
| `width` 全宽 | `[0.05, 10.00]` | `[0.50, 6.00]` | 0.05 |

同样的视觉宽度与游玩宽度，左右面使用正面两倍的 `width`（编辑器命令中的 `wid`）。标准键在正面是 1.00，在侧面是 2.00。表中范围适用于各面的原生数值。下表以正面的视觉宽度为基准，写入侧面时乘以 2。读取原谱和原生导入保留原有精度。

| 键宽 | 正面参考值 |
| --- | --- |
| 米粒 | 0.40、0.50 |
| 小键 | 0.75、0.80、0.90 |
| 正常 | 1.00（标准）、1.20（略宽） |
| 宽键 | 1.50、1.60、2.00 |
| 超宽 | 3.00、4.00、5.00 |

### osu! 导入

`dynode_import_osu` 只要 `path` 就能把 `.osu` 的非继承 Timing 点导入当前项目。默认替换 Timing，已有音符保留原音频时间。传 `replaceTiming: false` 可以合并 Timing，重复偏移保留项目里的点。传 `importHitObjects: true` 还会追加由 DyNode 转换的正面物件，包括 osu!mania 的 Hold。绿色继承点的滑条速度变化不会写成 BPM 变化。 [osu! 文件格式](https://osu.ppy.sh/wiki/zh/Client/File_formats/osu_%28file_format%29)

拿到 `.osz` 时先解压，选择所需难度的 `.osu`，并使用该文件 `AudioFilename` 指向的参考音频。

## 常用命令

给 `dynode_run_command` 传一个 `command` 对象，例如 `{"command":{"name":"snap","target":"all","mode":"nearest"}}`。

| 命令 | 目标与参数 |
| --- | --- |
| `width`、`position`、`side`、`time`、`center` | 用 `ids` 指定目标。设置时间时传小节坐标 `at`。用 `side` 改面时可传 `keepVisualWidth: true`，保持跨面的视觉宽度。 |
| `snap`、`deduplicate`、`expr` | `target` 可以是 ID 列表或 `"all"`。表达式使用 DyNode 的 `pos`、`wid`、`bar`、`abar` 等变量。 |
| `duplicate` | 使用 `ids` 与可选的 `count`，沿当前节拍网格复制。 |
| `linear`、`cosine`、`cubic`、`catrom` | 用 `ids` 选择同面、时间各异的锚点，可选 `type`、`division`、`every`。 |
| `fix`、`randomize`、`purge` | 作用于整张谱面。 |

用 `dynode_history` 执行 `undo` 或 `redo`。重开谱面后重新查询 ID。命令行为和表达式语法见 [DyNode Wiki](https://dyn.iorinn.moe/guide/advanced-edit.html#%E5%91%BD%E4%BB%A4)。

## 频谱细看

下面的参数将图放大到音频 1:00–1:03 的 30–700 Hz。省略 `audioPath` 时使用当前谱面的音频。每张图最多 60 秒。

```json
{
  "startMs": 60000,
  "endMs": 63000,
  "lowHz": 30,
  "highHz": 700,
  "resolution": "frequency"
}
```

横轴是音频的绝对秒数，纵轴是对数频率，颜色对应 dBFS。看鼓点或短促起音时用 `transients`，它使用约 43 ms 的窗。看靠得很近的频带时用 `frequency`，它使用约 341 ms 的窗。默认的 `balanced` 使用约 85 ms 的窗。缩小时间和频率范围后，图的绘制区域保持同样的尺寸。

## 使用 HTTP 连接

若 Agent 运行在 Docker 中，让 DyNode 和 MCP 服务都在 Windows 宿主机上运行。可以使用上面的 `.env` 配置，也可以在仓库根目录用 PowerShell 临时设置环境变量。启动前将同一个 `DYNODE_HTTP_TOKEN` 传给可信的 agent 容器（例如在设置了环境变量的终端用 `docker run -e DYNODE_HTTP_TOKEN ...` 启动容器）。

```powershell
$env:DYNODE_EXECUTABLE = "C:/path/to/built/DyNode.exe"
$env:DYNODE_HTTP_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('hex')"
# 在这里将令牌传入容器。使用已有密钥时可跳过上面的随机生成步骤。
$env:DYNODE_HTTP_HOST = "0.0.0.0"
node dist/index.js --http
```

默认监听 `127.0.0.1:8787`，端口可用 `DYNODE_HTTP_PORT` 修改。`0.0.0.0` 会监听所有 IPv4 网卡，请用防火墙限制访问范围，或指定仅容器可达的宿主机地址。HTTP 明文传输，令牌持有者能通过工具读写宿主机文件。仅在可信网络内使用，不要将端口暴露到公网。HTTP 模式要求至少 32 字符的随机令牌，拒绝带 Origin 的浏览器请求。

使用 [Docker Desktop 的宿主机地址](https://docs.docker.com/desktop/features/networking/networking-how-tos/) 时，容器内的 [Codex 配置](https://developers.openai.com/codex/mcp/) 使用下面这段替换原来的 stdio 配置。

```toml
[mcp_servers.dynode]
url = "http://host.docker.internal:8787/mcp"
bearer_token_env_var = "DYNODE_HTTP_TOKEN"
```

其他客户端使用 Streamable HTTP，随每次请求发送 `Authorization: Bearer <令牌>`，初始化后沿用服务端返回的 `Mcp-Session-Id`。每个会话独立维护谱面，发送 DELETE 或约一小时无请求后会话结束，请及时保存。

工具参数使用 **Windows 宿主机绝对路径**。例如把 `C:/charts` 挂载到容器的 `/charts` 后，给工具传 `C:/charts/song.ogg`。仅存在于容器内的文件需要先放到共享目录。

## 开发备注

对本项目，如果源码包没有 `dist/`，Windows 用户可运行根目录的 `build.bat`，它会按锁定版本安装依赖、从 `src/` 编译，并清理开发依赖、保留 MCP 运行所需的依赖。其他系统先运行 `npm ci`、`npm run build`，然后运行 `npm prune --omit=dev`。

开发时可以把 `DYNODE_EXECUTABLE` 指向与项目匹配的 GameMaker `Runner.exe`，并在同一配置项下设置 `DYNODE_GAME_DATA = "C:/path/to/build/DyNode.win"`。普通打包版只需设置可执行文件。

频谱和音频属性工具另需 FFmpeg 与 FFprobe。可把它们加到 PATH，或分别设置 `DYNODE_FFMPEG` 和 `DYNODE_FFPROBE`。传入音频文件路径时，这两个工具可以独立于编辑器运行。

仓库自带 DynaChartView v1.3.1 的 Windows x64 静态版，位于 `vendor/DynaChartView/windows-x64-static/`。Windows 上默认直接使用它，无需另行下载或配置。其他平台可在 PATH 中安装 DynaChartView，或设置 `DYNACHARTVIEW_EXECUTABLE` 为适合本机的可执行文件路径。此环境变量也可用于覆盖 Windows 自带版本。预览会从 DyNode 导出 F6 Dynamaker 格式 XML，再按选区裁切到 MCP 临时目录中渲染，不改动当前谱面或已保存文件。第三方程序按其随附的 MIT 许可证分发。

DyNode 的 F5 XML 仅包含首个 BPM，后续 Timing 通过小数拍坐标表达，适用于 Dynamite 实机。F6 XML 保留多段 BPM 与原生 Timing，仅供 Dynamaker-modified 读取。MCP 的 `dynode_export_chart` 对应 F5 实机谱导出；预览内部使用 F6，不要将预览的临时 XML 当作实机谱发布。

独立模式下每个 MCP 连接有自己的编辑器窗口，同一连接的工具操作该窗口中的活跃项目。切换项目时，`replaceCurrent: true` 表示允许替换当前项目。会话中的谱面改动要显式保存。保存到已有文件需要 `overwrite: true`，此时 DyNode 仍会使用原生备份机制。MCP 保存的项目引用本地媒体路径，移动工程时请一并处理媒体路径。结束会话前先保存。

在 Codex 中打开本仓库即可载入制谱 Skill。也可以把整个 `.agents/skills/dynode-charting` 目录复制到制谱工作区的 `.agents/skills/`，或放到用户目录的 `.agents/skills/` 供多个工作区使用。[制谱 Skill](.agents/skills/dynode-charting/SKILL.md)

## 开发验证

- 在仓库根目录运行 `npm ci` 安装开发依赖。修改 `src/` 后运行 `npm run build`，将更新的 `dist/` 与对应源码一起提交。
- `npm run smoke -- --audio-only` 使用已知 440 Hz 的测试音验证协议、PNG 和峰值频率。
- `npm run smoke -- --http --audio-only` 在随机本机端口验证 HTTP 鉴权、会话创建与删除、工具发现和音频。去掉 `--audio-only` 可通过 HTTP 运行完整编辑器测试。
- 设置编辑器启动变量后运行 `npm run smoke`，会另外检查建谱、Timing、批量改键、命令、撤销、原生保存和 XML 回读。Windows 会自动用仓库自带 DynaChartView 验证选段预览图、变速对齐和跨范围 Hold。其他平台设置 `DYNACHARTVIEW_EXECUTABLE` 后也会执行这项检查。输出文件位于脚本打印的临时目录。
- [evaluation.xml](evaluation.xml) 可用于检查 agent 在打开冒烟测试生成的 `评估谱面.dyn` 后，能否单靠 MCP 的只读工具回答谱面和音频问题。

## 待协商的创作指南

- **正面排键**。确认常见落点、键距、宽度与手势，以及不同难度的密度和移动幅度。选几段典型谱例，说明哪些写法读起来顺、哪些容易误读。
- **三面协调**。确认什么声部适合分给侧面、三面同时落键时如何分配手位，以及 PAD 和 MIXER 的衔接与可读性。
- **零时长 Hold**。确认适合使用的场景、与 Tap 的视觉或手感差异，以及目标版本中的判定和计数表现。
- **参考 osu! / osu!mania**。确认从参考谱提取哪些 Timing、采音和段落信息，以及如何把参考物件重排成三面手势。给出一段原谱与改写谱的对照。
- **采音与取舍**。确认如何挑主节奏、旋律和背景层，什么时候值得做分轨，以及如何用原音和谱例复核听感。
