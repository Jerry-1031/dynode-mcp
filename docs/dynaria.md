# 用 MCP 连接 DyNode 和 Dynaria

先按[启动说明](../README.md)配置 MCP，使用支持音频分析的 Windows 版 DyNode。重新构建服务后需重新连接客户端。连接窗口、直接替换音符、查看谱面和统计上下文都可以单独使用。Dynaria 分析和自动生成需要在 DyNode 启动页的「Dynaria 设置」中配置本机环境，详见配套 DyNode 仓库的 `docs/dynaria.md`。

## 选择目标窗口

默认沿用独立模式，首次访问工程时按 `DYNODE_EXECUTABLE` 启动一个窗口。要改动谱师已经打开的工程，按以下步骤操作。

1. 谱师在目标工程里输入 `.mcp start`，得到 20 位会话 ID。等待连接的有效期为 5 分钟，可用 `.mcp status` 查询。
2. Agent 调用 `dynode_list_sessions({})`，核对返回的 `sessions` 中的工程标题、`sessionId` 和 `busy`。多个窗口同名时请谱师指明 ID。此工具不会启动新编辑器。
3. 调用 `dynode_attach`，传入 `{"sessionId":"这里填实际ID"}`。先确认返回的 `chart.projectPath`、音频和 Timing，再调用编辑工具。当前 MCP 会话的后续操作都指向这个工程。共享期间禁止用 `dynode_open_chart` 或 `dynode_create_chart` 替换工程。
4. 谱师输入 `.mcp stop`，或 Agent 调用 `dynode_detach({})`。双方都可以结束共享，窗口保持打开。需要再次连接时重新发起邀请。

每份邀请只接受首个客户端。邀请通过同一 Windows 账户的 `%LOCALAPPDATA%/DyNode-MCP` 发现。只在信任本机客户端及有权访问 HTTP 服务的调用方时开启共享。会话 ID 用来选窗，本身不提供身份认证。HTTP 连接仍须携带服务端令牌。没有新增监听端口。

关闭或切换工程会撤销共享。客户端消失后编辑器在约 45 秒未收到心跳时回收连接。旧连接报错时，先检查目标工程及最近一次操作结果，避免盲目重试。调用 `dynode_detach` 才能回到独立模式，之前的独立窗口仍可继续使用。共享窗口保留原自动保存行为，断开不会撤销已完成的编辑，也不会主动保存文件。

## 先了解谱面和音乐

以下工具均使用活动工程。用 `{"from":17,"to":25}` 查询第 17 至 24 小节，也可用 `{"fromMs":22000,"toMs":33000}` 指定音频毫秒。两种范围都是左闭右开，不能混用。小节坐标使用一基数字，可带小数。原有 `dynode_list_notes` 和 `dynode_preview_chart` 仍使用对象形式的小节坐标。

| 工具 | 示例参数 | 返回结果 |
| --- | --- | --- |
| `dynode_get_context` | `{"from":17,"to":25,"surroundingBars":4}` | 工程、Timing、选段和前后段统计、各小节密度、工作进程状态 |
| `dynode_dynaria_environment` | `{}` | Dynaria 版本（如提供）、BPM 折算支持、Python、PyTorch、显卡、设备设置、缺失权重、缓存写权限和模型驻留状态 |
| `dynode_dynaria_cache_info` | `{}` | 当前音频的歌曲标识、分轨文件列表、特征和 MIDI 是否可用 |
| `dynode_dynaria_prepare_audio` | `{"enable_midi":true}` | 异步准备四轨、MERT 和可选 Basic Pitch 转录，复用已有的有效缓存 |
| `dynode_dynaria_estimate_timing` | `{"bpmOnly":false}` | 异步估算全曲速度和拍网格相位，返回首个工程 Timing 供比较 |
| `dynode_dynaria_preview_stem` | `{"stem":"drums","from":17,"to":25}` | 指定分轨的 WAV 音频块，最长 60 秒，需要 FFmpeg 和支持音频的客户端 |
| `dynode_dynaria_get_midi` | `{"track":"other","from":17,"to":25,"limit":50}` | 自动转录事件，绝对起止毫秒、音高、振幅、总数和下一页偏移量 |
| `dynode_dynaria_release` | `{}` | 释放空闲的 Python 工作进程和模型，保留磁盘缓存 |

准备音频和估算 Timing 共用生成任务的 `jobId`、`dynode_dynaria_status` 与 `dynode_dynaria_cancel`。完成后读 `analysis` 字段。每个编辑器一次运行一个任务，开始下一个任务前请取走上一个结果。短查询不会覆盖上一次任务。若正忙，请等任务结束后再读取缓存或释放进程。分析不会写入音符或 Timing。

**统计口径**　省略范围时汇总全谱。选段前后默认各取 4 小节，可用 `surroundingBars` 调成 0 到 32。所有音符按键头计数，Hold 的尾键不计。跨界 Hold 单独计数，右端恰好结束的 Hold 不算跨界。相对每组第一个键头差距不超过 1 ms 的音符视为同一组，同时按下三键以上也计入双键以上组数。峰值为滚动一秒内最多的键头数。每小节统计会按实际 Timing 截断，最多返回 128 小节，超出时标记 `barsTruncated`，总体统计仍覆盖整个范围。若有 `dynaria.lastCacheCheck`，它是最近一次检查或准备时的结果，需要实时状态请用缓存查询工具。

**音频与 MIDI**　先查缓存，缺失时再准备。分轨可选 `drums`、`bass`、`vocals`、`other`。MIDI 可选后三轨或 `all`，只返回起点在范围内的事件，尾点可以超出范围。默认 50 条，每页最多 200 条，使用 `nextOffset` 作为下一次的 `offset`。同一音频重新分轨或转录的事件数可能不同，请结合分轨试听、重音和谱面难度判断取舍。这里不导入外部 MIDI 文件。

**Timing 估算**　至少需要 4 秒音频。只想估速度时传 `{"bpmOnly":true}`，无需分轨或 MERT。默认完整模式在缺少缓存时会先准备音频。`phaseMs` 是下游网格的相位，`firstGridBeatMs` 是该网格在零点后的第一个非负时间。两者均不能确定音乐的首个强拍。若工程首个 BPM 在 30 至 500 之间，`projectGrid` 会按这个速度另算相位，给出最接近原偏移的网格点和偏差。

当估算 BPM 与工程首个 BPM 相差超过 0.5% 时，`tempoConflict` 为真。`relatedTempos` 只列举常见倍速关系，`possibleProjectRatio` 表示某个倍率下的结果与工程相差不超过 0.5%。例如 121.35 乘 3/2 得到 182.025，与 182 很接近。应听取鼓组并结合变速点复核，避免直接覆盖现有 Timing。此工具不自动识别完整变速表。

## 自动生成

先用 `dynode_get_chart` 检查音频、Timing、左右侧板。用 `dynode_list_notes` 获取原选段。调用 `dynode_dynaria_generate` 时使用以下参数即可重写第 17 至 24 小节。

```json
{
  "from": 17,
  "to": 25,
  "options": {
    "model": "giga",
    "difficulty": 14.5,
    "enable_midi": true,
    "side_density": 0.9,
    "triple_bias": -0.1
  }
}
```

- 两种范围都是左闭右开。小节从 1 开始，可用 `17.5` 表示第 17 小节中点。也可以改用 `fromMs` 和 `toMs` 指定绝对音频毫秒。同一请求只用一种范围。遇到非 4/4 或截断小节时，应在谱师同意用等效四拍 BPM 之后才传顶层 `confirmTiming: true`。
- `options` 可省略。默认模型为 `auto`，定数 14.5，自动 MIDI 关闭。模型可选 `base` 或 `giga`，自动模式的分界定数是 13.5。这里的定数和工程难度索引不同。高级参数及取值范围见 [dynaria.ts](../src/dynaria.ts)。
- DyNode v0.2.9 可通过 `dynode_dynaria_environment` 查询 `dynariaVersion` 和 `supportsBpmFold`。Dynaria v1.2.1 默认在等效 BPM 低于 70 或高于 280 时折算推理速度，写回时保留工程的原始 Timing。需要关闭时传 `options.auto_fold_extreme_bpm: false`。旧版编辑器请省略此参数。
- 提交后立即返回 `jobId`。每隔几秒调用 `dynode_dynaria_status`，传入 `{"jobId":"实际返回值"}`。运行期间请暂停编辑。返回 `completed` 才表示已经写入编辑器。检查 `edit`、`elapsedSeconds`、`cacheHit` 和 `modelHit`，再回读选段或调用 `dynode_preview_chart`。
- 取消时向 `dynode_dynaria_cancel` 提交同一个 `jobId`。一个编辑器只保留最近一次任务。任务失败或取消会保留原谱，已经完成的任务要用撤销来还原。共享连接断开会取消由该连接提交的未完成任务。

## 直接替换选段

Agent 自行设计音符时，调用 `dynode_replace_range`。以下示例会整体替换 2 至 4 秒内三个面的音符，使用前请先核对选段。

```json
{
  "fromMs": 2000,
  "toMs": 4000,
  "notes": [
    {"face":"front","type":"NORMAL","pos":2.5,"width":1,"time_ms":2000},
    {"face":"left","type":"HOLD","pos":2,"width":2,"time_ms":2500,"duration_ms":1500}
  ]
}
```

使用 `dynaria-dynode-v1` 的扁平音符格式。位置为中心，宽度为原生全宽，面为 `front/left/right`，类型为 `NORMAL/CHAIN/HOLD`。键头按绝对音频毫秒定位。Hold 的持续时间必须为正，尾点可以落在选段右端。其余类型时长必须为零或省略。选段也可用 `from/to` 表示，此时音符依然用绝对毫秒，推荐通过 `dynode_locate` 转换。

每批 1 到 5000 个音符。原有跨界 Hold 受保护，与其冲突的新键会跳过。完成后检查 `added`、`removed`、`protectedHolds` 和 `skipped`。一次成功的替换对应一个历史操作。确认期间没有其他编辑后，可调用 `dynode_history({"action":"undo"})`。

## 验证

```powershell
npm run build
node --test scripts/*.test.mjs
npm run smoke
npm run smoke -- --http
npm run smoke:dynaria -- "C:/charts/song.dyn" 17 25
```

最后一项会复制工程至临时目录，要求源工程使用可访问的绝对音频路径，给出的选段有可生成的音符并且已配置 MIDI 依赖。它验证环境与缓存、四轨试听、MIDI 分页、Timing 估算、分析前后谱面一致性、取消、小节和毫秒生成、模型与歌曲缓存复用、谱面预览、整段替换和逐次撤销。
