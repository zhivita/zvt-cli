# ZhiVita Voice Agent 本地一体 CLI（`@zhivita/cli`）

基于 Node.js 标准库实现的**零第三方依赖**跨平台 npm CLI（同时提供 `zvt` 与别名 `zhivita`），天然规避 macOS Gatekeeper / Windows SmartScreen 无证书二进制拦截问题，对接 ZhiVita Voice Agent 云端对外 `POST /mcp`（7 个工具）与 `/api/cli/*` 控制面接口。

## 安装与升级（Node.js >= 18.17）

```bash
# 全局安装（同时注册 zvt 与 zhivita 命令，国内推荐附带镜像加速）
npm install -g @zhivita/cli --registry=https://registry.npmmirror.com

# 或通过 npm 官方源安装
npm install -g @zhivita/cli

# 在线自升级
zvt upgrade
```

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `package.json` | npm 包元数据（零外部依赖 `dependencies`，双入口 `bin.zvt` / `bin.zhivita`） |
| `bin/zvt.mjs` | Node CLI 可执行入口 |
| `src/cli.mjs` | 14 条子命令路由、内置 `--wait` 轮询与确定性退出码（`0/1/2/3/4/124`） |
| `src/client.mjs` | Streamable HTTP JSON-RPC 2.0 MCP 客户端与 `zvt mcp serve` stdio 桥 |
| `src/gui_login.mjs` / `src/setup_gui.html` | `127.0.0.1` 短命图形化密钥绑定页（一次性 CSRF Token + 两步 SVG 指引） |
| `src/keyring.mjs` | OS 原生系统凭据库适配（macOS Keychain / Windows CurrentUser DPAPI / Linux Secret Service，零明文落盘） |
| `src/validator.mjs` | `agent_requirement_spec.json` v1.0 确定性校验器（与云端校验规则 1:1 对齐） |
| `src/upgrade.mjs` | 对接 `/api/cli/release/latest` 与 `npm install -g` 的版本检查与自升级 |

## 环境变量说明

- `ZVT_ENDPOINT`：默认 `https://voiceagent.zhivita.com/mcp`（可选覆盖云端接入地址）。
- `ZVT_NPM_PACKAGE` / `ZVT_NPM_REGISTRY`：可选覆盖 `zvt upgrade` 使用的 npm 包名或私有镜像源。
- `ZVT_API_KEY`：仅用于 CI / 自动化无头环境注入密钥覆盖。
