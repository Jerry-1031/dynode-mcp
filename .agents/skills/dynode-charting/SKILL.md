---
name: dynode-charting
description: 用 DyNode MCP 从本地音频创作 Dynamix 或 Dynamite 谱面，或打开、检查、修改已有 DYN、XML、DY 谱面。在用户要求制谱、排键、改键、看频谱、导入 osu! Timing 或导出实机谱时使用。
---

# 用 DyNode MCP 制谱

使用当前会话发现的 `dynode_*` 工具。文件参数用 DyNode 所在机器的绝对路径。安装配置与完整命令说明见 [dynode-mcp 使用指南](../../../README.md)。

在目标工程内用 `dynode_get_context` 比较当前选段、前后段的密度、分面、同时押和跨界 Hold。需要音乐证据时，先查 `dynode_dynaria_cache_info`。缺少分轨或 MIDI 时，用 `dynode_dynaria_prepare_audio` 准备缓存，按需设置 `enable_midi`。用 `dynode_dynaria_preview_stem` 分别试听鼓、Bass 与旋律轨，用 `dynode_dynaria_get_midi` 分页辅助判断旋律和音长，避免直接照搬转录事件。未知 BPM 可用 `dynode_dynaria_estimate_timing`，只估速度时指定 `bpmOnly: true`。准备与估算都返回任务 ID，用 `dynode_dynaria_status` 等待完成后查看 `analysis`。检查倍速关系和变速点，拍网格相位不能代替首个强拍，避免直接改写工程 Timing。缺少 Dynaria 时可继续使用原始音频、频谱和手工编辑工具。

如果谱师要操作已打开的工程，先读[连接现有窗口与 Dynaria 选段生成](../../../docs/dynaria.md)。用 `dynode_list_sessions` 查找谱师通过 `.mcp start` 开放的窗口，按会话 ID 调用 `dynode_attach`，核对返回的工程、音频和 Timing。此时跳过下面第 1 步。没有匹配窗口或存在歧义时请谱师确认，避免另开副本或猜测目标。断线后先核对改动，主动 `dynode_detach` 后才回到独立模式。

需要用 Dynaria 时，先确定选段、难度和采音目标。调用 `dynode_dynaria_generate`，例如 `{"from":17,"to":25,"options":{"difficulty":14.5,"model":"giga","enable_midi":true}}`。每隔几秒用 `dynode_dynaria_status` 查询返回的 `jobId`，需要中止时用 `dynode_dynaria_cancel`。等待期间不要编辑、保存或断开。完成后回读音符和预览，检查跨界 Hold、跳过数量、密度和手序。若只需修改个别音符，优先按 ID 精修。需要整体重写时可用 `dynode_replace_range` 一次替换选段的三个面，使用绝对音频毫秒。每次成功的整段改写可单独撤销。

1. 只有音频时调用 `dynode_create_chart`，例如 `{"title":"曲名","audioPath":"C:/charts/song.ogg","bpm":150}`。已有谱面时调用 `dynode_open_chart` 并传 `path`。`.dyn` 直接打开，`.xml` 和 `.dy` 导入为可编辑项目。可用 `audioPath` 指定参考音频。
2. 调用 `dynode_get_chart` 核对音频、Timing 和分区。未知 BPM 时先确认节拍与首拍；120 BPM、4/4、0 ms 是新建默认值。可用 `dynode_edit_timing` 指定 BPM、拍号和音频偏移。有与音频匹配的 osu! 谱面时，传 `{"path":"C:/charts/reference.osu"}` 给 `dynode_import_osu`。默认只导入 Timing，采音时可参考原谱物件。需要将物件也追加到当前谱面时才传 `importHitObjects: true`。拿到 `.osz` 时先解压，并按所选 `.osu` 的 `AudioFilename` 找音频。
3. 创作前可用 `dynode_preview_audio` 听参考音频。支持音频内容的 MCP 客户端和模型会收到可播放音频块；传 `startMs` / `endMs`，或 `from` / `to` 小节位置，可听最多 60 秒的 WAV 片段。若客户端不支持音频块，用 `dynode_spectrogram` 观察频谱，例如 `{"startMs":60000,"endMs":63000,"lowHz":30,"highHz":700,"resolution":"frequency"}` 查看 1:00–1:03 的低频细节，再用 `dynode_locate` 对照节拍网格。
4. 调用 `dynode_add_notes` 分段批量写键。修改已有段落时，先用 `dynode_list_notes` 限定面和 `[from, to)`。存在 `nextOffset` 时传作下页的 `offset`。把当前谱面的 ID 传给 `dynode_update_notes`、`dynode_delete_notes` 或 `dynode_run_command`。重开后重新查询 ID。
5. 回读修改过的段落，核对面、落点和长条结束位置。可用 `dynode_preview_chart` 查看整体或选定小节 / 音频时间范围的 DynaChartView 图片。用 `dynode_save_chart` 保存可继续编辑的工程，例如 `{"path":"C:/charts/song-edited.dyn"}`。编辑用户提供的谱面时，优先另存为新文件。需要实机谱时再用 `dynode_export_chart` 写入 `.xml`。

`dynode_preview_chart` 内部使用 F6 Dynamaker XML 保留变速以供渲染。`dynode_export_chart` 写出的 F5 XML 才是 Dynamite 实机格式，采用首个 BPM 并用小数拍表示后续 Timing。

## 写键示例

把下面参数传给 `dynode_add_notes`。

```json
{
  "notes": [
    {"at":{"bar":12,"fraction":"3/8"},"position":2},
    {"face":"left","type":"hold","at":{"bar":12,"fraction":"1/2"},"until":{"bar":13},"position":3.5}
  ]
}
```

- 小节从 1 开始。分数是**整小节**的进度，省略时取小节起点。在 4/4 中 `"1/4"` 是第 2 拍，`"3/8"` 是第 2 拍后半拍。写键头尾均用小节和分拍。Hold 必须有 `until`，尾点可以等于头点。
- 默认面和键型是 `front` 和 `tap`。左右面在 PAD 区使用 Tap 或 Hold，在 MIXER 区使用 Chain，在 MULTI 区可混用。给已有音符换面时，可以用 `side` 命令的 `keepVisualWidth: true` 保持视觉宽度。
- `position` 是中心。支持 `[-1.0, 6.0]`，推荐 `[0.0, 5.0]`，优先 `[0.5, 4.5]`。新写音符按 0.1 分度选值。DyNode 自动换算实机 XML 的左边缘坐标。
- `width` 是各面的原生全宽。支持 `[0.05, 10.00]`，推荐 `[0.50, 6.00]`，分度 0.05。侧面用正面两倍的 `width` 得到相同视觉和游玩宽度。省略时正面用 1.00，侧面用 2.00。
- 五档经验值以正面为基准，写到侧面时乘以 2。米粒 0.40、0.50，小键 0.75、0.80、0.90，正常 1.00、1.20，宽键 1.50、1.60、2.00，超宽 3.00、4.00、5.00。
