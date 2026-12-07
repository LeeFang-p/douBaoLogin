# New API 对接说明（OpenAI / New API 兼容协议）

本服务已内置标准 `/v1` 兼容接口，可直接作为 **New API / One API** 的自定义渠道（Base URL 填 `http://<服务器IP>:3001` 或 `http://<服务器IP>:3001/v1`）接入。

---

## 一、鉴权与渠道配置

- **Base URL**：`http://<你的服务器IP>:3001`
- **API Key（`Authorization: Bearer <KEY>`）**：
  - 默认读取 `runtime/internal-token.txt`（内部令牌）；
  - 也可通过环境变量 `NEWAPI_KEY` 自定义覆盖。
- **支持模型（`/v1/models`）**：
  - `seedance_v2.0`（别名 `seedance-2.0-fast`，Seedance 2.0 Fast，默认）
  - `seedance_v2.0_mini`（别名 `seedance-2.0-mini`）
  - `seedance_v2.0_std`（别名 `seedance-2.0`）
  - `seedance_v2.5`（别名 `seedance-2.5`，需 2.5 会员号）

---

## 二、接口列表

### 1. 查询模型列表
```http
GET /v1/models
Authorization: Bearer <API_KEY>
```

### 2. 创建异步视频任务（推荐）
```http
POST /v1/videos
Authorization: Bearer <API_KEY>
Content-Type: application/json
```

**请求示例：**
```json
{
  "model": "seedance_v2.0",
  "prompt": "阳光明媚的客厅里一只橘猫在伸懒腰，电影感慢镜头",
  "ratio": "16:9",
  "duration": 15,
  "ref_images": [
    "https://cn-nb2.rains3.com/qora1/materials/demo.jpg"
  ],
  "ref_videos": [
    "https://cn-nb2.rains3.com/qora1/materials/ref.mp4"
  ],
  "ref_audios": [
    "https://cn-nb2.rains3.com/qora1/materials/bgm.mp3"
  ]
}
```
> 说明：参考图建议 ≤2MB，视频/音频建议 ≤5MB 且总时长 ≤15s；也支持通过 `materials: [{ "type": "image|video|audio", "url": "..." }]` 按严格顺序传参。

**响应示例：**
```json
{
  "id": "task_140",
  "task_id": 140,
  "task_key": "VT-20261207-0140",
  "object": "video",
  "model": "seedance_v2.0",
  "status": "queued",
  "progress": 0,
  "created_at": 1796612100,
  "video_url": null
}
```

### 3. 查询任务状态与成片链接
```http
GET /v1/videos/task_140
Authorization: Bearer <API_KEY>
```
*(支持传 `task_140`、`140` 或 `VT-20261207-0140`)*

**完成响应：**
```json
{
  "id": "task_140",
  "task_id": 140,
  "task_key": "VT-20261207-0140",
  "object": "video",
  "model": "seedance_v2.0",
  "status": "completed",
  "progress": 100,
  "video_url": "https://cn-nb2.rains3.com/qora1/doubao-video/...",
  "cover_url": "https://cn-nb2.rains3.com/qora1/doubao-video/...",
  "duration": 15,
  "resolution": "1280x720",
  "error": null
}
```
`status` 状态枚举：`queued`（排队中） / `in_progress`（生成中） / `completed`（已完成） / `failed`（失败）。

### 4. 对话格式直出视频（兼容 New API Chat 渠道）
```http
POST /v1/chat/completions
Authorization: Bearer <API_KEY>
Content-Type: application/json
```

**请求示例（支持 `stream: true` SSE 保活与多模态参考）：**
```json
{
  "model": "seedance_v2.0",
  "stream": true,
  "ratio": "16:9",
  "duration": 15,
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "参考图风格生成15秒电影感视频" },
        { "type": "image_url", "image_url": { "url": "https://cn-nb2.rains3.com/qora1/materials/demo.jpg" } }
      ]
    }
  ]
}
```
