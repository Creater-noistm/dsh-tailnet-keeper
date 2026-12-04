# dsh-tailnet-keeper

在 DSH 里守护一条 Tailscale 通路：装包、起进程、掉线自愈、可视化登录与设备管理，并给模型一个 `tailnet` 工具当 CLI 用。

为零权限环境准备——容器、proot、免 root 的 Android、没有 `/dev/net/tun` 或没有 `CAP_NET_ADMIN` 的机器：插件自动探测能力，落回 `--tun=userspace-networking`，再给一个 SOCKS5 桥让 `ssh` 也能借道。

## 它解决什么

| 常见麻烦 | 这里的做法 |
| --- | --- |
| 机器上没有 tailscale，手动下载解包 | 首次启动按 CPU 架构拉官方静态包（`pkgs.tailscale.com`），解到插件自己的 `.runtime` |
| 没有 root / 没有 TUN，`tailscaled` 起不来 | 读 `CapEff` 与 `/dev/net/tun`，自动选 `userspace-networking` |
| 重启、休眠、进程被回收后掉线 | 45 秒看门狗：进程没了就重起，进程在但不通就 `tailscale up` |
| 每次都要敲一长串 `tailscale` 命令 | 13+ 条固定命令，既是手机面板也是模型工具 |
| 容器里想 ssh 到 tailnet 里的机器 | 自带 `ts-nc`，经 SOCKS5 建隧道，给 `ssh ProxyCommand` 用 |
| 换一台机器就得改路径 | 全部路径、端口、版本都可配，代码不含任何个人标识 |

## 安装

一条命令（不需要先克隆仓库）：

```sh
curl -fL -o /tmp/dsh-tailnet-keeper.tgz \
  https://github.com/Creater-noistm/dsh-tailnet-keeper/releases/latest/download/dsh-tailnet-keeper.tgz
dsh plugin --profile web add /tmp/dsh-tailnet-keeper.tgz
```

装了 GitHub CLI 的话等价于：

```sh
gh release download --repo Creater-noistm/dsh-tailnet-keeper --pattern 'dsh-tailnet-keeper.tgz' --dir /tmp
dsh plugin --profile web add /tmp/dsh-tailnet-keeper.tgz
```

从 npm（发布后）：

```sh
dsh plugin --profile web add dsh-tailnet-keeper
```

本地目录开发：

```sh
dsh plugin --profile web add /path/to/dsh-tailnet-keeper
```

装完重启引擎，宿主半区（守护循环 + `tailnet` 工具）才会加载。

## 配置

写进 profile 的 `cordis.patch.yml`，全部可省略：

```yaml
- id: tailnet-keeper
  name: dsh-tailnet-keeper
  config:
    version: latest          # 或固定 1.106.3
    mode: auto               # auto | userspace | tun
    socksPort: 1055          # userspace 模式的 SOCKS5 端口
    httpPort: 1080           # userspace 模式的 HTTP 代理端口
    hostname: ""             # 留空用系统主机名
    autoInstall: true        # 缺二进制时自动下载
    runtimeDir: ""           # 默认 <插件目录>/.runtime
    stateDir: ""             # 默认 <runtimeDir>/state
    socketPath: ""           # 默认 /var/run/tailscale/tailscaled.sock（留空则不传 --socket）
    tailscaleBin: ""         # 指定现成的 tailscale
    tailscaledBin: ""
```

`mode: auto` 的判定：`CapEff` 无 `CAP_NET_ADMIN`，或 `/dev/net/tun` 打不开，就走用户态。

## 命令

面板、状态条、模型工具共用同一张表：

```
tailnet status              概览：登录态、地址、账号、密钥、对端、自愈
tailnet peers               设备列表，在线优先
tailnet ping dsh-server     延迟与路径
tailnet serve               Serve / Funnel 配置
tailnet serve-on 8080       本机端口 → tailnet HTTPS
tailnet serve-off           关 Serve
tailnet funnel 8080         暴露公网（必须 confirm: true）
tailnet up / down           上线 / 断隧道
tailnet login / logout      一次性登录链接 / 登出（后者要 confirm）
tailnet repair              体检并补连
tailnet install             重新下载并安装
tailnet version             版本、架构、模式、目录
tailnet logs                进程日志尾部
tailnet deploy              能力探测与部署详情
tailnet help                全部命令
```

模型侧是一个 dsh 工具：

```json
{ "cmd": "peers" }
{ "cmd": "ping", "host": "dsh-server" }
{ "cmd": "funnel", "port": 8080, "confirm": true }
```

## 手机原生界面

- 输入框上方状态条：在线显示 `Tailnet 在线 · 100.x.y.z`，未装显示「点此安装」
- **Tailnet** 面板：登录态、地址、账号、密钥有效期、对端在线数、部署信息、立即重连
- **登录与控制**：上线 / 下线 / 生成登录链接 / 安装重装 / 复制日志
- **设备列表**：点任意设备测延迟
- **服务入口**：开 443→本机端口、关 Serve、Funnel（二次确认）
- 加号面板两项：**诊断**（体检并复制结果）、**修连接**（强制补连）

## 无 TUN 时怎么 ssh

`userspace-networking` 起好后，本机 `127.0.0.1:1055` 就是一个 SOCKS5：

```sh
ssh -o ProxyCommand='node /path/to/dsh-tailnet-keeper/scripts/ts-nc.mjs %h %p' ubuntu@dsh-server
```

`ts-nc` 也随包安装为 bin，可全局调用；端口用 `TS_SOCKS_PORT` 覆盖。

`~/.ssh/config`：

```
Host dsh-server
  HostName 100.x.y.z          # 这台机器在 tailnet 里的地址
  User ubuntu
  ProxyCommand node /path/to/dsh-tailnet-keeper/scripts/ts-nc.mjs %h %p
  ServerAliveInterval 30
```

## 安全边界

- 命令是白名单，客户端无法传任意命令；`funnel` 与 `logout` 强制 `confirm: true`
- 只执行插件自己下载或配置里指定的二进制
- 不读取、不上传任何账号凭据；登录走 `tailscale` 官方一次性链接
- 状态数据全部来自本机 `tailscale status --json`

## 已知限制

- 用户态 netstack 只有本进程组可进 tailnet；手机其它 App 不受益
- 没有 systemd 的环境靠插件自己的看门狗保活，引擎停则停
- 静态包约 40 MB，首次安装需要联网

MIT License © YG
