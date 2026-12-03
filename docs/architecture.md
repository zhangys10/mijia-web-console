# 米家 Web 控制台架构

设备页的 3D 空间布局由控制台 Route Handler 独立管理，不进入模型消息或 Python Assistant。源户型图、生成的 GLB 与版本化元数据存入专用 Blob namespace；对象按哈希 home ID 隔离，每次操作重新验证 Xiaomi 家庭成员关系。详细契约见 [`spatial-layout.md`](spatial-layout.md)。

## 运行时与职责

- `app/` 提供页面与 Next.js Route Handlers；浏览器只调用同源 API。
- `lib/` 持有小米登录、会话加密、云请求、设备、场景、自动化和 AI 工具实现。
- `mijia-agent` 独立部署，持有模型访问、对话编排及 Makers adapter。控制台不持有模型密钥，也不调用模型供应商。
- 本地开发和测试使用 Vinext/Vite。EdgeOne 和 Vercel 分别通过 `edgeone.json`、`vercel.json` 执行原生 Next.js 构建。没有 Cloudflare Worker 入口。

```mermaid
flowchart LR
  Browser[浏览器] --> Routes[Next.js Route Handlers]
  Routes --> Xiaomi[小米云]
  Routes --> Agent[独立 Makers Agent]
  Agent --> Python[Python 助手]
  Python --> Gateway[Makers AI Gateway]
  Python --> Tools[控制台只读工具 API]
  Tools --> Xiaomi
```

## 信任边界

二维码登录后的米家会话仅在服务端解密。`XIAOMI_SESSION_SECRET` 不进入
Python、模型消息或浏览器响应。控制台从认证会话派生 principal，确认家庭归属，
签发短期 Automation Token。Agent 通过 `AI_AGENT_INTERNAL_SECRET` 接收请求，
再用 `AI_TOOLS_INTERNAL_SECRET` 向控制台验证 token 和家庭权限。Python 使用
`AI_PYTHON_INTERNAL_SECRET` 接受 adapter 转发的回合；仅将 opaque token
送往控制台工具 API。所有服务 Secret 在部署环境中独立配置。

模型只得到用户文本、受限历史与已脱敏的工具描述。真实场景 ID、DID、会话、
内部 Secret、principal/home ID 不进入模型消息。家居读取在模型选择能力后才执行；
返回结构化卡片数据，不回填模型历史。远程物理执行保持关闭，直到 agent
`../mijia-agent/docs/TODO.md` 与操作运行手册中的持久化执行器门禁完成。

物理操作采用两阶段流程：模型只从脱敏目录提出不透明场景或设备属性提案；控制台
重新验证当前家庭授权、能力版本、值和执行门控后，向 Python 返回短时密封操作令牌。
Python 随即通过现有终态写入工具提交，写入前再次校验并持久化认领；令牌不进入模型。
聊天入口不再依赖静态自然语言匹配器预先授予写入 scope。

## 当前 API

| 路径 | 用途 |
| --- | --- |
| `/api/xiaomi/**` | 登录、家庭/设备同步、控制、场景和自动化 |
| `/api/ai/chat` | Cookie 鉴权、家庭校验、短期 token、Agent 对话 |
| `/api/ai/conversations` | 当前用户/家庭的对话句柄 |
| `/api/ai/automation-token` | 签发直连 Agent 的短期 token |
| `/api/ai/exposure` | 当前家庭的 AI 读取和场景授权配置 |
| `/api/ai/tools` | Agent 回调时验证 token 并调用服务端工具 |
| `/api/internal/assistant/v1/**` | Python 助手的受控能力调用 |

预览模式由 `AI_ENVIRONMENT=preview` 触发，返回固定 mock
文本，不调用模型或物理设备。本地 `AI_ENVIRONMENT=development` 使用文件式家庭授权
存储；其他运行时使用 EdgeOne Blob，缺失时失败关闭。Automation Token 的 AAD
realm 固定为 `production`；各部署环境用不同的 token Secret 隔离。

设备和场景领域细节见 [设备管理设计](device-management-design.md)。本地跨仓库
联调见 [联调指南](local-integration-test.md)。

## Adaptive climate profiles (Phase 1)

An EdgeOne cloud task samples daily at 02:00 Asia/Shanghai. `/api/ai/climate/v1/*` authorizes
the selected home, resolves configured MIoT properties server-side, and stores private
bindings and 90-day history in `mijia-ai-climate-memory-v2`. Browser responses contain at
most 20 recent manual observations, one latest sample per room/controller (maximum 40),
evidence counts, and the current/reviewed profiles; raw history and revision archives never
leave the server. A separate Blob namespace holds a seven-day,
AES-GCM-sealed Xiaomi session binding keyed by a user hash. Agent requests contain only
bounded, aggregated evidence cells; raw history remains in the Console store. Browser
payloads contain only opaque references. Stable external changes need two samples; Console changes need a
successful write and matching readback. The Console sends bounded identifier-free
observations to the Agent for deterministic derivation. These routes have no device-write,
scene, automation, or executor dependency; the settings UI is review-only.

Each profiled room has one explicitly selected ambient sensor and one or more climate
controllers. Controllers are selected from the whole home, not restricted to the sensor's
room, and the same controller may be reused by several rooms. Sampling, stabilization and
derived cells are keyed by the opaque room/controller pair, so a shared boiler does not
collapse local thermostat evidence.
Controllers with a writable target-temperature but no enumerated mode are supported as
setpoint-only devices; mode remains null and is never inferred.
Setpoint, mode and on/off are selected from the same MIoT climate service. A boiler is
eligible only when it exposes an explicit thermostat or room-heating service. Its setpoint,
mode and on/off must all come from that service; domestic-hot-water, water-heater and
boiler-controller fallbacks are forbidden.
On/off is retained as observation context and history, but is not a learned output.
The capability revision includes the selection-policy version. When a configured
controller's revision changes, Console removes that room/controller pair's samples,
manual observations and derived cells before sampling again; values captured from an old
MIoT meaning must never remain visible as thermostat history.

Configuration, the latest status, profile matrices and a bounded recent manual-change
review live on the Environment page rather than AI settings. The browser performs no
climate sampling. Daily points are sent to
deterministic derivation and may produce a low-confidence provisional target/mode
suggestion; confirmed manual changes remain the higher-weight evidence required for a
cell to become learned.

Deployment switches the default namespace from `mijia-ai-climate-memory-v1` to
`mijia-ai-climate-memory-v2`. On first access to a home, or during the next daily task, the
server copies configuration only, discards all legacy samples, observations, profiles and
runtime state, then deletes the legacy v1 object. Source and destination namespace names
must differ; the migration fails closed rather than deleting the active namespace.
The Environment page combines the general sensor snapshot/trend surface with climate
history and recommendations. There is no separate Climate navigation tab.
For each room/controller pair, Climate shows recent periodic history and a single
"recommended now" result selected from the Agent-derived cell matching the current local
time window and latest ambient-temperature band. Explicit reviewed preferences override
the derived value for display. For mode-capable ACs, the recommendation includes the
observed mode as well as target temperature. Raw MIoT enum values remain stable evidence,
while sanitized capability choice labels are stored with the controller and used on every
UI surface; numeric AC modes are never presented when a published label exists. Missing
evidence produces no recommendation, and the result never grants execution authority.
