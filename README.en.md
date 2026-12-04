# dsh-tailnet-keeper

Keeps a Tailscale path alive inside DSH: installs the binary, runs the daemon, heals drops, and exposes sign-in, devices and Serve/Funnel — plus a `tailnet` tool the model can call like a CLI.

Built for zero-privilege hosts — containers, proot, unrooted Android, machines without `/dev/net/tun` or `CAP_NET_ADMIN`. The plugin probes capabilities, falls back to `--tun=userspace-networking`, and ships a SOCKS5 bridge so `ssh` can ride along.

## What it fixes

| Usual pain | What happens here |
| --- | --- |
| No tailscale installed | First start downloads the official static tarball for your CPU arch into the plugin's own `.runtime` |
| No root / no TUN | Reads `CapEff` and `/dev/net/tun`, picks userspace networking automatically |
| Drops after reboot or idle | 45 s watchdog: respawns a dead daemon, runs `tailscale up` when the process lives but the tunnel does not |
| Long CLI incantations | 13+ fixed commands, shared by panels, the status strip and the model tool |
| ssh into tailnet from a container | Bundled `ts-nc` tunnels through the local SOCKS5 for `ssh ProxyCommand` |
| Paths differ per machine | Everything configurable; no personal identifiers in code |

## Install

```sh
dsh plugin --profile web add dsh-tailnet-keeper
```

Restart the engine afterwards so the host half (watchdog + `tailnet` tool) loads.

## Config

In the profile's `cordis.patch.yml`, all optional:

```yaml
- id: tailnet-keeper
  name: dsh-tailnet-keeper
  config:
    version: latest          # or pin 1.106.3
    mode: auto               # auto | userspace | tun
    socksPort: 1055
    httpPort: 1080
    hostname: ""
    autoInstall: true
    runtimeDir: ""           # default <plugin>/.runtime
    stateDir: ""             # default <runtimeDir>/state
    socketPath: ""           # default <stateDir>/tailscaled.sock
    tailscaleBin: ""
    tailscaledBin: ""
```

`auto` means: no `CAP_NET_ADMIN`, or `/dev/net/tun` unopenable → userspace.

## Commands

```
tailnet status | peers | ping <host> | serve | serve-on [port] | serve-off
tailnet funnel [port] (confirm: true) | up | down | login | logout (confirm: true)
tailnet repair | install | version | logs | deploy | help
```

## Native UI

Status strip above the composer, four panels (Tailnet, Sign-in & control, Devices, Serve), and two composer tools (Diagnose, Reconnect).

## ssh without TUN

```sh
ssh -o ProxyCommand='node /path/to/dsh-tailnet-keeper/scripts/ts-nc.mjs %h %p' ubuntu@dsh-server
```

## Security

Whitelisted commands only; `funnel` and `logout` require `confirm: true`; the plugin only execs binaries it downloaded or that config points at; credentials never leave the host (sign-in uses the official one-time link); all state comes from `tailscale status --json`.

## Limits

- Userspace netstack is reachable only from processes inside the same namespace — other phone apps do not benefit
- Without systemd, keep-alive is the plugin's watchdog; stop the engine and it stops
- The static tarball is ~40 MB; first install needs network

MIT License © YG
