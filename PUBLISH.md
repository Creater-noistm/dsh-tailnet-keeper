# 发布清单 · dsh-tailnet-keeper 0.4.1

包已打好：`/sdcard/Download/DSH-Go/dsh-tailnet-keeper-0.4.1.tgz`（19 KB，9 个文件）。

```
0.4.1  daemon.js 新增 migrateLegacyState()：目标 state 不存在时，按 TS_STATE_DIR → ~/.tailscale/ts.state
       → /root/.tailscale/ts.state → /var/lib/tailscale/tailscaled.state 顺序复制一份旧身份，
       只复制不移动；deploy 里多一行「状态来源」。修 0.4.0 升级后换新 state 导致"被登出"的问题。
0.4.0  通用化：自动下载静态包、能力探测、用户态 netstack、独立 socket、ts-nc SOCKS5 桥、install/version/logs/deploy 命令。
```
npm 上 `dsh-tailnet-keeper` 目前**未被占用**（registry 返回 404），可以直接用。

## 0. 前置

1. 新建 GitHub 仓库 `dsh-tailnet-keeper`（public）。
2. 把 `package.json` 里的占位改掉：
   ```json
   "author": "你的名字",
   "repository": { "type": "git", "url": "https://github.com/<你>/dsh-tailnet-keeper" },
   "homepage": "https://github.com/<你>/dsh-tailnet-keeper#readme"
   ```
3. npm 账号：`npm login`（发布必须走官方 registry，不要用 npmmirror）。

## 1. 推仓库

```sh
cd /root/.dsh/dsh-go/plugins/local-tailnet-keep
git init && git add -A
git commit -m "feat: 0.4.0 通用化，自动装包 / 用户态 netstack / SOCKS5 桥"
git branch -M main
git remote add origin git@github.com:<你>/dsh-tailnet-keeper.git
git push -u origin main
```

## 2. 先干跑

```sh
npm publish --dry-run
```

确认清单里只有 lib / scripts / 两个 README / LICENSE / package.json / cordis.patch.yml，没有 `.runtime`、没有 `node_modules`。

## 3. 正式发布

```sh
npm publish
```

包名不带 scope，`publishConfig.access = public` 已写好。

## 4. 验证别人能装

```sh
dsh plugin --profile web add dsh-tailnet-keeper
```

装完重启引擎，输入框上方应出现状态条；面板里 `tailnet deploy` 能看到 CapEff、TUN、推荐模式。

## 5. 提交市场

市场列表来自 curated 仓库 **awesome-dsh-plugin**，不是 dsh-market 仓库。

1. Fork `https://github.com/awesome-dsh-plugin/awesome-dsh-plugin`
2. 编辑 `README.md`（英文）与 `README.zh.md`（中文），在 **Remote Access / Networking** 分类下加一行（没有该分类就放 **Developer Tools**）：

```md
- [<你>/dsh-tailnet-keeper](https://github.com/<你>/dsh-tailnet-keeper) - Keeps Tailscale alive inside DSH without root: downloads the official static build for the host's CPU arch, falls back to `--tun=userspace-networking` when there is no `CAP_NET_ADMIN` or TUN, heals drops with a 45-second watchdog, exposes sign-in, devices and Serve/Funnel as a `tailnet` agent tool plus four native panels, and ships a SOCKS5 bridge (`ts-nc`) for `ssh ProxyCommand` in containers. Configurable paths, ports and version; no personal identifiers in code.
```

3. PR 标题：`Add dsh-tailnet-keeper (0.4.1)`
4. 合并后站点与市场一般 1 天内自动抓取；市场索引另有一份 format-1 index 由 CI 生成，不需要自己维护。

## 6. 之后的版本

- 小修：`0.4.1`，`npm publish` 后市场按 npm 版本提示更新
- 破坏性改动：`0.5.0`，同时在 README 的配置表里标注迁移

## 本机验收记录

- `check.mjs --load`：状态条 1 · 面板 4 · 加号工具 2 · 宿主半侧 7 项可用 · 注册工具 `tailnet` · 12 个视图组合全部通过
- 端到端（干净环境，/tmp，无 /opt/tailscale、无 dsh-ts-up）：6.0 秒下载 36.6 MB → 解包 → userspace 启动 → 独立 socket `/tmp/tskeeper-test/state/tailscaled.sock` → `status` 可达 → 干净停止
- `dsh --profile web --dump-config`：`dsh-tailnet-keeper` 与 `dsh-tailscale-console` 两条都在
