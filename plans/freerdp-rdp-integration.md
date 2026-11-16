# FreeRDP 嵌入式 RDP 插件方案

> **实施进展（2026-08-25）**：Linux 侧已全部跑通并通过端到端验证：
> - `native/freerdp`：N-API addon（node-addon-api + FreeRDP 底层 API + 工作线程 +
>   ThreadSafeFunction）。连接（`connecting→connected`）、状态、错误处理正常；
>   帧链路用 **primary_buffer 整帧对比找脏区 bounding box + 30ms 节流**（因
>   `gdi->hdc->hwnd` 为 NULL，无法用 `hwnd->invalid`），8 秒数据量从整帧 2GB 降至
>   22MB；输入接口 `sendMouse/sendKey/sendUnicode` 就绪。
> - 真实服务器（10.10.186.32）验证：连接稳定、脏区增量帧输出。
> - Electron ABI 重编（node-gyp --target 43.4.1）后 addon 可在 Electron 主进程加载。
> - 主进程 `RDPSession2`（`src/main/connections/rdp2.ts`）替代 guacd，经 IPC
>   `rdp:frame`/`rdp:input`/`rdp:resize` 与渲染进程通信；preload 已加桥；
>   renderer 新增 `RDPView2`（canvas 脏区渲染 + 键盘/鼠标注入）。
> - **E2E 通过**（`scripts/test-rdp-e2e.cjs`）：双击 RDP → 真实 addon 连服务器 →
>   主进程广播帧 → renderer canvas 1280x720 渲染出画面（230258 非黑采样点）。
> - 打包：`rebuild-native.cjs` 扩展重建 freerdp addon；`extraResources` 分发
>   `resources/freerdp`（Windows dll）+ 编译的 freerdp.node；node-rdpjs 残留已清理。
> - **Windows 排障进展（2026-08-26）**：
>   - addon 隔离到 utility process（`src/main/rdp-worker.cjs` + `RDPSession2` fork）：
>     FreeRDP 崩溃只终止 worker，主程序/UI 稳定
>   - Windows 版 **freerdp 3.23.0 在 `freerdp_connect` 内崩溃**（0xc0000005，日志确认停在
>     connecting 后）→ **升级 workflow `FREERDP_VERSION` 到 3.30.0**（与 Linux 一致，已修崩溃）
>   - 强制 TLS（规避 3.23 崩溃的临时措施）会导致部分服务器 `transport layer failed`，
>     已**移除强制 TLS 恢复默认协商**
> - **ERRBASE_UNKNOWN 根因与解决（最终）**：FreeRDP WLog 定位到 **OpenSSL 3 LEGACY
>     provider 未加载**（`md4`/`rc4` 缺失）→ NTLM 认证不可用 + RDP licensing RC4 失败。
>     解决：`RDPSession2` fork worker 时通过 **env 传入 `OPENSSL_MODULES`（指向含
>     legacy.dll 的目录）+ `OPENSSL_CONF`（临时 openssl.cnf 启用 default+legacy）**，
>     worker 进程启动即生效 → **Windows 版 RDP 连接成功、画面正常显示**。
>   - **最终方案**：utility process 隔离 + FreeRDP 3.30.0 + 默认安全层协商 +
>     OpenSSL legacy provider（fork env 配置）。Windows/Linux 均验证通过。
> - **「The specified module could not be found」根因（2026-10-15 定位并修复）**：
>   不是 `freerdp.node` 缺失，而是 Windows 错误码 **126（ERROR_MOD_NOT_FOUND）
>   = 依赖 DLL 找不到**。用 `objdump -p` 查 PE 导入表：
>   `freerdp.node → KERNEL32/freerdp3.dll`；而 `freerdp3.dll`、`winpr3.dll`、
>   `libcrypto-3-x64.dll`、`libssl-3-x64.dll`、`z.dll`、`libusb-1.0.dll`
>   **全部动态链接 `VCRUNTIME140.dll`**——MSVC 运行库，**不属于 Windows 组件**，
>   只在装了「VC++ 2015-2022 Redistributable (x64)」的机器上存在。
>   用户机 `C:\Windows\System32\vcruntime140.dll` 缺失（仅 SysWOW64 有 32 位版）
>   → 加载 addon 失败。反证：`@serialport/bindings-cpp` 的 win32-x64 预编译
>   只引用系统 DLL（静态链接 CRT），故串口正常、仅 RDP 报错。
>   注意：vcpkg 的 app-local 部署**只会复制依赖包 DLL，不含编译器运行库**，
>   所以此前的「收集 build + vcpkg bin 的 *.dll」拿不到 `vcruntime140.dll`。
>   - 修复：两个 Windows workflow 增加 “Bundle MSVC runtime (app-local)”，把
>     `VCToolsRedistDir\x64\Microsoft.VC*.CRT\*.dll` 复制到 addon 同目录，并加
>     打包前硬校验（缺 `vcruntime140.dll`/`freerdp3.dll`/`winpr3.dll`/`freerdp.node` 直接失败）。
>   - `rdp-worker.cjs` 增强诊断：加载失败时打印目录清单 + 缺失项 + 可操作提示。
> - **待办（Windows 侧）**：确认 ERRBASE_UNKNOWN 根因后修复；重跑 workflow 获得 3.30.0
>   开发包（include+lib）后配置 `native/freerdp/third_party`，Windows 编译 addon 并验证打包。

> 已确认信息（2026-08-25）：
> - **FreeRDP 3.23.0**（workflow `FREERDP_VERSION: "3.23.0"`，`WITH_CLIENT=ON`）
> - 产物位于 `resources/freerdp/`：`freerdp3.dll`、`freerdp-client3.dll`、`wfreerdp-client3.dll`、
>   `wfreerdp.exe`、`winpr3.dll`、`winpr-tools3.dll`、`legacy.dll` + OpenSSL/zlib/libusb dll
> - **符号验证（objdump 静态分析）**：
>   - `freerdp3.dll` 导出：`freerdp_connect` / `freerdp_context_new` / `freerdp_check_fds` /
>     `freerdp_input_send_*`（键盘/鼠标/unicode 全套）、`gdi_*` 解码函数
>   - `freerdp-client3.dll` 导出：`freerdp_client_context_new` / `freerdp_client_start` /
>     `freerdp_client_stop`（高级客户端 API）
>   - **`freerdp_get_gdi` / `freerdp_get_update_rect` 均未导出**（所有 dll 中均无）→
>     取帧需直接访问 `rdpContext` 内部结构（gdi 字段 + update 回调），**依赖与 3.23.0
>     完全匹配的头文件**；运行时也可尝试 GetProcAddress 兜底
> - 头文件：`resources/freerdp` 无 .h，且 FreeRDP 3 头文件含 **CMake 生成内容**
>   （`freerdp_settings_keys.h` 等），无法从源码直接复制 → 已修改
>   `build-windows-freerdp.yml` 额外打包 `freerdp-src/include` + `build/include`（生成头）
>   与 `*.lib`（import lib）到 `package/freerdp/{include,lib}`，重跑 workflow 即可获得
>   与 3.23.0 匹配的完整开发包
> - Linux 开发：Ubuntu 26.04 可用 `freerdp3-dev`（apt）直接编译链接系统 FreeRDP 3 验证

## 1. 背景与目标

ZYXterm 需要 RDP 连接能力。当前实现依赖 Apache Guacamole 的 `guacd`（C 守护进程），
Windows 下编译困难，导致 Windows 打包版 RDP 不可用。用户已通过 ChatGPT 获得 FreeRDP
的 Windows 二进制（`wfreerdp.exe` + 若干 dll）。

**目标**：放弃 guacd，改用 **FreeRDP 库**在主进程内嵌一个 headless RDP 客户端，
把远程桌面绘制进应用内的 canvas，并支持键盘/鼠标交互。要求跨平台
（开发环境 Linux/WSL2，正式打包 Windows）。

## 2. 已调研并被否定的路线

| 路线 | 结论 | 原因 |
|---|---|---|
| guacamole-lite | ❌ 不能替代 guacd | 它是 Guacamole 协议的 WebSocket↔guacd 代理，Quick Start 中 `guacdOptions.port=4822`，底层仍依赖 C 的 guacd |
| node-rdpjs | ❌ 不适合正式采用 | 纯 JS 但只支持 SSL 安全层（不支持 NLA）；2016 年老库（lodash3/starttls）；**AGPL-3 许可**与项目 MIT/闭源分发冲突 |
| wfreerdp.exe 窗口嵌入 | ❌ 不可行 | 独立 GUI 程序；SetParent/截屏方案在 Chromium 合成器下不稳定，焦点/DPI/消息循环全是坑 |

## 3. 总体架构

```mermaid
flowchart LR
    subgraph renderer[渲染进程]
        RV[新 RDPView 组件<br/>canvas 渲染脏矩形<br/>键盘鼠标捕获]
    end
    subgraph main[主进程]
        IPC[IPC 通道<br/>rdp:frame rdp:input rdp:status]
        MGR[RDPSession2<br/>会话管理]
        ADDON[N-API addon freerdp.node<br/>RDP 连接 帧解码 输入注入]
    end
    subgraph native[原生资源]
        DLL[FreeRDP 库<br/>freerdp3.dll winpr3.dll]
    end
    DLL -->|RDP 协议| S[远程 RDP 服务器]
    RV <-->|IPC| IPC
    IPC <--> MGR
    MGR <--> ADDON
    ADDON <--> DLL
```

数据流：

```mermaid
flowchart LR
    A[FreeRDP 解码<br/>gdi primary_buffer 32bpp] --> B[EndPaint 回调<br/>取脏矩形 x y w h]
    B --> C[zlib deflate 压缩] --> D[IPC 到 renderer]
    D --> E[canvas putImageData 局部更新]
    F[canvas 键盘鼠标事件] --> G[IPC 到主进程]
    G --> H[freerdp_input_send 系列] --> A
```

## 4. 关键设计决策

### 4.1 集成方式：N-API C++ addon + 动态加载 FreeRDP

- 使用 **node-addon-api**（C++ N-API wrapper）编写 `freerdp.node`。
- **不直接链接 FreeRDP 库**，而是运行时**动态加载**：
  - Windows：`LoadLibraryW(freerdp3.dll)` + `GetProcAddress`；
  - Linux：`dlopen(libfreerdp3.so)` + `dlsym`。
  好处：避免依赖厂商提供的 `.lib`/`.dll.a` import lib；仅需与 dll 版本匹配的
  **头文件**（声明结构体与函数签名，从 FreeRDP 源码仓库对应 tag 获取）。
- 编译期只需要 node-gyp 工具链（项目已有 `@electron/rebuild` 基础设施，`postinstall`
  已重建 serialport，可扩展为同时重建 freerdp addon）。
- addon 暴露给主进程的接口（异步）：
  - `connect(cfg, cb)` / `disconnect(cb)`
  - `sendMouse(x, y, buttons, cb)` / `sendKey(scancode|unicode, pressed, cb)`
  - 事件：`onFrame(x, y, w, h, rgba)`、`onStatus(state, msg)`、`onResize(w, h)`

### 4.2 帧链路（FreeRDP → canvas）

- 连接后 `freerdp_get_gdi(context)` 拿到 `gdi->primary_buffer`（32bpp BGRA，
  stride 通常 = width×4）。
- 在 `context->update->EndPaint` 回调里用 `freerdp_get_update_rect` 取脏矩形，
  从 primary_buffer 拷贝对应区域（注意 stride 对齐），转 BGRA→RGBA。
- 主进程用 Node 内置 `zlib.deflate` 压缩后经 IPC 发 renderer；
  renderer 用 `pako`/Node `zlib`（浏览器端 pako）解压后 `putImageData` 到 canvas。
- 全屏 1280×720×4 ≈ 3.7MB，增量脏矩形通常远小于全屏；局域网内可接受。
  后续可评估 JPEG 编码（sharp）降带宽。
- 初始连接后整屏必有一帧全量刷新，用于建立初始画面。

### 4.3 输入链路（canvas → FreeRDP）

- 鼠标：`freerdp_input_send_mouse_event(context, flags, x, y)`；
  flags 用 `PTR_FLAGS_MOVE / PTR_FLAGS_DOWN / PTR_FLAGS_BUTTON1/2/3` 组合，
  x/y 为 canvas 内像素坐标（FreeRDP 桌面坐标）。
- 鼠标侧键（后退/前进）：RDP 基础鼠标事件只有三键，侧键必须走
  `freerdp_input_send_extended_mouse_event(context, flags, x, y)`，
  flags 用 `PTR_XFLAGS_DOWN | PTR_XFLAGS_BUTTON1/2`（浏览器 `MouseEvent.button`
  3=后退、4=前进）；否则会被服务器当成左/右/中键点击。
- 键盘：优先 `freerdp_input_send_keyboard_event_ex`（scancode，需前端维护
  DOM key → RDP scancode 映射表）；文本输入用 `freerdp_input_send_unicode_keyboard_event`。
- renderer 捕获 canvas 的 `keydown/keyup/mousedown/mousemove/mouseup/wheel`，
  经 IPC 批量发送，避免高频抖动。

### 4.4 会话生命周期与状态

- 状态机：`connecting → connected → disconnecting → disconnected / error`，
  与现有 `BaseSession`/`ConnectionStatus` 对齐，复用 `connection:status` 广播。
- `DesktopResize` 回调 → 通知 renderer 调整 canvas 尺寸与像素比。
- 断线/错误 → 状态上报 + 资源清理（销毁 context、关闭 dll handle）。
- 连接参数：host/port/username/password/domain/resolution，忽略证书校验
  （`ignore-certificate: true`）、安全层 `any`（兼容 NLA 与非 NLA）。

### 4.5 FreeRDP 版本兼容（freerdp2 vs freerdp3）

- **freerdp3** 提供高级客户端 API：`freerdp_client_context_new` +
  `freerdp_client_start/stop`（内部起线程跑连接与消息循环，最省事）。
- **freerdp2** 需要手动 `freerdp_connect` + `freerdp_get_fds`/`freerdp_check_fds`
  轮询，需把 fd 接入 Node 事件循环（`net.Socket._handle` 或独立线程）。
- 方案以 **freerdp3 API 为主**，预留 freerdp2 条件编译（`#if FREERDP_VERSION_MAJOR`）。
  **需用户确认 dll 是 freerdp2 还是 freerdp3**（见第 5 节）。

## 5. 前置条件（需要用户提供/确认）

1. **FreeRDP 版本**：dll 文件名清单（例如 `freerdp3.dll`/`winpr3.dll` 还是
   `freerdp2.dll`/`winpr2.dll`），以及大致版本号（从 dll 属性或 ChatGPT 告知）。
2. **头文件**：addon 编译需要与 dll 匹配的 FreeRDP 头文件（`.h`）。若 ChatGPT
   交付物不含头文件，从 FreeRDP 源码仓库（Apache-2.0）下载**对应版本 tag** 的头文件
   即可，无需重新编译 FreeRDP。
3. **测试 RDP 服务器**：实施 Phase 2 后需要一台可连的 RDP 服务器验证画面。

## 6. 分阶段实施计划

### Phase 1 — addon 骨架 + 连接
- 搭建 `native/freerdp/`（binding.gyp + src），引入 node-addon-api。
- 动态加载 freerdp3.dll（或 freerdp2），创建 headless RDP 会话。
- 输出 connect/error/close 状态事件；用测试服务器验证握手成功。

### Phase 2 — 画面输出
- 注册 EndPaint 回调，取 primary_buffer 脏矩形 → zlib → IPC → renderer canvas。
- 新增 `RDPView2`（canvas 渲染组件），替代现有 guacd 版 RDPView 的接入方式。
- 验证：能显示远端桌面静态/动态画面。

### Phase 3 — 交互
- 键盘 scancode 映射 + unicode 输入；鼠标事件注入。
- 窗口 resize 同步（DesktopResize → canvas 缩放）。
- 断线重连与状态展示。

### Phase 4 — 生产化与打包
- 接入现有 `ConnectionManager`/`BaseSession`，多标签/多窗口支持。
- electron-builder：`extraResources` 分发 FreeRDP dll；`asarUnpack` 已含 `**/*.node`；
  Windows 下 dll 目录加入 DLL 搜索路径。
- `rebuild-native.cjs` 扩展为同时重建 freerdp addon；Linux 用系统
  `libfreerdp-dev` 或内置 so。
- 回归测试 + 同步 `sync-to-server.sh`。

## 7. 风险与缓解

| 风险 | 缓解 |
|---|---|
| dll 无头文件/版本不匹配 | 从 FreeRDP GitHub 对应 tag 获取头文件；addon 编译期做结构体字段断言 |
| 主进程线程/事件循环集成复杂 | 优先 freerdp3 `freerdp_client_start`（自带线程）；若 freerdp2 则用独立工作线程 + fd 轮询 |
| 帧传输带宽 | 脏矩形增量 + zlib；必要时升级 JPEG 编码 |
| 键盘 scancode 映射不全 | 覆盖常用键 + unicode 兜底 |
| NLA 兼容 | 连接参数 `security=any`、`ignore-certificate=true` |
| addon 跨平台编译 | Linux（开发）优先跑通；Windows 用 electron-rebuild + MSVC/LLVM 工具链，Docker 镜像可离线编译 |

## 8. 备选方案

若 N-API addon 因工具链/时间受阻，可用 **koffi**（FFI，预编译二进制、无需 C++ 编译）
在主进程调用同样的 FreeRDP 函数，接口层保持一致，便于切换。

## 9. 已修复：RDP 修饰键卡住（Win+1 打开 Server Manager）

**现象**：连接 RDP 后按 `1` 打开 Server Manager、按 `2` 打开 PowerShell；远程账号
登出再登录后恢复正常。

**根因**：远端表现等同于收到 `Win+1` / `Win+2`，即 **Win 键在远端被一直认为按住**。

1. `RDPView2` 的键盘注入是纯「keydown→按下、keyup→抬起」，无按键状态跟踪；
2. 本地按 Win（Super）时被系统抢占（弹出开始菜单/窗口失焦），Electron **收不到
   keyup** → 只发出了 Win 按下，没有抬起；
3. RDP 服务端键盘状态按**登录会话**保存：卡住的按键在断开/重连（resize 会 kill
   worker 再连）后依然存在，**只有登出/登录才重置** —— 与用户观察完全一致。

**修复（三层）**：

| 层 | 位置 | 措施 |
|---|---|---|
| 渲染进程状态跟踪 | [`RDPView2.tsx`](../src/renderer/src/components/RDPView2.tsx) `heldKeysRef` | 记录已发「按下」未发「抬起」的键；失焦 / 页面隐藏 / 画布 blur / 卸载时统一补发抬起 |
| 渲染进程自愈 | `syncModifiers()` | 每次 keydown 用 `getModifierState()` 校正：本地记着按下但实际已松开 → 补发抬起；重复 keydown 对修饰键去重 |
| 原生层兜底 | [`rdp_session.cc`](../native/freerdp/src/rdp_session.cc) `release_modifier_keys()` | 每次连接成功（`status: connected` 之前）直接注入 Ctrl/Shift/Alt/Win 全部抬起，清掉上次连接残留 |

**回归结论**：卡键不再跨连接残留，无需再靠登出/登录恢复。

## 10. 已修复：连接时 "Remote Desktop Services is currently busy"

**现象**：连接 RDP 时经常失败并提示 *Remote Desktop Services is currently busy.
Please try again in a few minutes.*，重试几次才成功；其他 RDP 客户端没有此问题。

**根因**：每次打开会话都会**连续发起两次登录**，且第一次是被粗暴掐断的半开会话。

1. [`manager.create()`](../src/main/connections/manager.ts) 构造 `RDPSession2` 后**立即**
   `connect()`，此时尺寸还是默认 `1280x720`；
2. [`RDPView2`](../src/renderer/src/components/RDPView2.tsx) 挂载后测得真实容器尺寸，
   debounce 约 300–700ms 调 `rdpSetSize`；
3. [`resize()`](../src/main/connections/rdp2.ts) 发现尺寸不同 → **直接 `kill()` worker**
   → 重新连接。

RDS 需要在会话创建/注销完成前拒绝新的登录请求。第一次登录在握手/认证途中被 TCP
掐断，会话处于"正在注销"的过渡状态，紧接着的第二次登录就返回 `currently busy`。
其他客户端只登录一次、且正常断开，所以不会触发。

**修复**：

| 措施 | 位置 | 说明 |
|---|---|---|
| 首连前等真实尺寸 | `waitInitialSize()` | 最多等 1.5s 或收到首个 `rdpSetSize`，首连直接用容器尺寸，**消除第二次登录** |
| 优雅断开 | `stopWorker()` + worker `shutdown` 命令 + addon `requestDisconnect()` | 先让 FreeRDP `freerdp_disconnect` 正常注销再退出进程，服务端看到的是正常注销而非 TCP 重置 |
| 登录最小间隔 | `waitMinConnectInterval()`（2s） | 给服务端留出清理上一条会话的时间 |
| 自动重试退避 | `maybeScheduleRetry()`（2s/5s/10s） | 仅对「服务端繁忙 / 传输层」类错误重试；认证失败、权限不足、DNS 错误不重试 |

**关键实现细节**：`requestDisconnect()` 是**非阻塞**的。若在 JS 线程调用会 join 工作线程
的 `disconnect()`，会与工作线程退出时 `emit("disconnected")` 的 `BlockingCall` 互相
等待 → **死锁**。故仅置 `running=false` + `freerdp_abort_connect_context`，由工作线程
自行收尾。

**配套改动**：addon 的 `error` 事件现在携带 FreeRDP 错误码
（`{ message, code }`），主进程据此区分可重试/不可重试错误。

## 11. 待办（供 Code 模式执行）

- [ ] 确认 dll 版本与头文件来源（用户提供）
- [ ] 搭建 native/freerdp addon 骨架（binding.gyp + node-addon-api + 动态加载）
- [ ] 实现 RDP 连接与状态回调（Phase 1）
- [ ] 实现帧链路 primary_buffer → zlib → IPC → canvas（Phase 2）
- [ ] 实现输入链路与 resize（Phase 3）
- [ ] 接入 ConnectionManager 多标签/状态/断线重连（Phase 4）
- [ ] 打包配置（extraResources dll + rebuild-native 扩展）
- [ ] typecheck + build + 端到端回归 + 同步服务器
