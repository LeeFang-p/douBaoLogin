# 豆包（Doubao）视频生成与对话链路签名架构说明

> 本文档整理当前系统中所有涉及签名、风控参数与设备指纹隔离的技术实现，可直接用于技术评审与交接。

---

## 一、全链路签名矩阵（谁要签、用什么签、谁不能签）

| 业务链路 | 核心接口 | 签名方式 | 过风控的核心依据 |
| :--- | :--- | :--- | :--- |
| **1. 画布提交生视频** | `POST /creativity/canvas_workspace/tool/exec` | **`X-Bogus`（强制）** | 官方 `webmssdk` 离线计算 `X-Bogus` + 单号独立硬件画像 + `device_id` + Chrome 146 TLS |
| **2. 画布建表 / 动作 / 轮询** | `doc/create`、`doc/actions`、`doc/get` | 无风控签名 | Cookie + 单号 `device_id` / `web_id` / `fp` + Chrome 146 TLS |
| **3. 参考图 / 参考视频上传** | 火山 TOS `/top/v1` + `/upload/v1/{uri}` | **`AWS4-HMAC-SHA256`** | 服务端下发的临时 STS 凭证做对象存储标准鉴权（非风控签名） |
| **4. 养号闲聊 / 对话生视频** | `/samantha/chat/completion`、`/chat/completion` | **免签名（严禁加 `X-Bogus`）** | 真实 `s_v_web_id`（与 URL `fp` 一致）+ 同批次轮换 `msToken`/`ttwid` + Chrome 146 TLS |
| **5. 登录 / 补采 / 去水印 / 巡检** | Passport / 会员 / 设置接口 | 无风控签名 | 登录走真实 Chrome + 动态代理；其余走 `curl_cffi` Chrome 146 TLS |

**核心结论**：全系统里，**只有画布提交生成 `tool/exec` 这 1 个接口走 `X-Bogus` 风控签名**。

---

## 二、画布 `X-Bogus` 签名实现原理

### 1. 整体调用链

每台节点机器本机常驻一个本地回环签名微服务 `http://127.0.0.1:3009`（不暴露公网），单次出签耗时约 **1 ms**：

```text
业务层 video-generator.js
  │  传入账号 Cookie + 注册期归档的硬件画像文件（--fp-file <phone>.fingerprint.json）
  ▼
画布执行器 canvas_video_cli.py
  │  ① 建画布 / 传素材 / 建视频节点（不签名）
  │  ② 组装 tool/exec 完整请求 URL（含该号专属 device_id / web_id / fp / 随机 web_tab_id）
  │  ③ POST http://127.0.0.1:3009/sign
  │     Body: { url: 完整URL, ua: Chrome146 UA, profile: 单号硬件画像 }
  ▼
常驻签名微服务 sign-server.mjs（127.0.0.1:3009）
  ▼
JSDOM 沙箱池 doubao-signer.mjs（LRU 上限 16 个沙箱）
  │  ① 按 cacheKey = `${ua}|${screenWidth}x${screenHeight}|${dpr}|${hw}|${mem}` 命中或新建沙箱
  │  ② 在沙箱 window 上注入该账号独立的屏幕尺寸、DPR、CPU 核数、内存等属性
  │  ③ 执行官方脚本 webmssdk.es5.js（v1.0.0.43），挂载 window.byted_acrawler
  │  ④ 调用 byted_acrawler.frontierSign({ url }) → 返回 16 位 X-Bogus
  ▼
拼回 URL 参数 ?...&X-Bogus=xxx，通过 curl_cffi（Chrome 146 TLS）提交豆包
```

### 2. JSDOM 沙箱注入的硬件与浏览器环境

为了避免多账号共用同一套死板默认硬件环境（如全部 `1920x1080 / 8核 / 8G`），每个账号的沙箱都会通过 `Object.defineProperty` 注入独立画像：

- `navigator.userAgent`：Chrome 146 Web UA
- `navigator.hardwareConcurrency`：单号 CPU 核数（如 4 / 6 / 8 / 12 / 16）
- `navigator.deviceMemory`：单号内存（如 4 / 8 / 16）
- `navigator.languages` / `platform` / `vendor` / `maxTouchPoints` / `webdriver = false`
- `window.screen`：`width` / `height` / `availWidth` / `availHeight` / `colorDepth=24` / `pixelDepth=24`
- `window.innerWidth` / `innerHeight` / `outerWidth` / `outerHeight` / `devicePixelRatio`

### 3. 单号硬件画像来源（一账号一画像）

1. **优先读取注册期真实归档**：读取 `.doubao-devices/<phone>.fingerprint.json`（与该账号注册、补采 `s_v_web_id` 时使用的浏览器硬件画像保持 100% 一致）。
2. **存量老号确定性派生**：若历史账号无 `.fingerprint.json`，则以该账号的 `device_id` / `sessionid` 为种子确定性派生一套固定硬件画像，确保同一账号跨次请求画像恒定、不同账号互不雷同。

---

## 三、对话链路为什么采用「免签名」？

对 `/samantha/chat/completion` 和 `/chat/completion` 做过多次实测对照，结论明确：

1. **加 `X-Bogus` 反而必触发风控**：网关会将带 `X-Bogus` 的对话请求直接判定为异常/机器人流量，稳定弹出 `710022004`（`shark_admin` 人机验证）。
2. **离线补环境算 `a_bogus` 同样高危**：`a_bogus` 绑定了完整的浏览器运行时状态（页面生命周期、鼠标/交互事件、`bdms` 采集上报配对）；在纯 HTTP 客户端里拼接离线 `a_bogus`，只要环境上下文或上报链路出现微小破绽，反而更容易直接触发 `710022004`。
3. **当前最稳的过检方式（四件套一致性）**：
   - URL 参数 `fp` 与真实浏览器签发的 Cookie `s_v_web_id` 严格一致（绝不使用假数字占位 `fp`）；
   - 使用同批次共生 Cookie（`sessionid` + `ttwid` + 真实 `msToken`），每次响应自动吸收 `Set-Cookie` 轮换落盘；
   - 每个账号独立的 19 位 `device_id` / `web_id`；
   - 全程使用 `curl_cffi` 模拟真实 Chrome 146 的 TLS/HTTP2 指纹与 Web 请求头。

---

## 四、`X-Bogus` vs `a_bogus` 技术对比与演进预案

| 对比维度 | `X-Bogus`（当前画布方案） | `a_bogus`（浏览器网页端默认方案） |
| :--- | :--- | :--- |
| **底层 SDK** | `webmssdk.es5.js` (`byted_acrawler.frontierSign`) | 新版 `bdms` (`bdms.js`) |
| **参与运算特征** | URL、UA、基础硬件画像（屏幕/DPR/CPU/内存） | URL、UA、POST Body 摘要、时间戳、深层浏览器/交互特征 |
| **资源占用** | 极低（常驻 JSDOM ~1ms，2C2G 可稳跑 8 并发） | 较高（需更重补环境或无头浏览器） |
| **当前豆包兼容性** | 画布 `tool/exec` 实测等价放行，0 风控 | 浏览器原生发出；纯 HTTP 离线伪造易暴露环境破绽 |

**演进预案**：
- **现阶段**：画布继续走本机常驻 `X-Bogus`（低开销 + 高稳定），对话继续走免签 + 四件套一致性。
- **未来若豆包画布停用 `X-Bogus`**：只需升级本机 `3009` 签名服务（`sign-server.mjs`）接入新版 `bdms` 出签 `a_bogus`，上层调度与业务代码几乎无需改动。

---

## 五、签名容灾与防误伤机制

1. **两级降级**：优先调用常驻 `http://127.0.0.1:3009/sign`（~1ms）；若 3009 服务未响应或超时，自动降级为一次性子进程 `node sign_xbogus.js`（~1~2s）。
2. **错误码严格隔离**：若本地签名脚本/进程本身故障，抛出独立错误码 `sign_error`，**绝不伪报为 `risk`**，避免本地进程异常误给健康账号挂风控冷却或误触发整台服务器的 IP 熔断。
3. **关键源码索引**：
   - `doubao-web-mcp/canvas-sign/sign-server.mjs`：3009 常驻 HTTP 签名服务
   - `doubao-web-mcp/canvas-sign/doubao-signer.mjs`：JSDOM 硬件画像沙箱池 + `webmssdk` 封装
   - `doubao-web-mcp/canvas_video_cli.py`：画布链路 `tool/exec` 签名调用与降级逻辑
   - `doubao-web-mcp/browser_persona.py`：单号硬件画像读取与派生
   - `doubao-web-mcp/doubao_client.py`：对话链路免签与四件套参数拼装
