# 云端控制台访问（迁云 M3）

2026-09-27。云端 Brain 的控制台只监听在它自己的私有网络命名空间里（`PrivateNetwork=yes`），
连主机的回环地址都访问不到。M3 用两段连接把它接到 Mac 上，公网不新增任何入口：

```text
Mac 浏览器 http://localhost:43127
  └─ SSH 本地转发 [::1]:43127 → 主机 127.0.0.1:43127   （专用钥匙，只能转发这一个端口）
       └─ osborn-brain-console.socket（主机回环）
            └─ osborn-brain-console.service：systemd-socket-proxyd，加入 Brain 的网络命名空间
                 └─ Brain 控制台 127.0.0.1:43127
```

## 为什么这样设计

- **不开公网端口。** 桥只监听主机回环，SSH 用的是本来就开放的 22 端口（只接受公钥登录）。
- **连接不会拉起 Brain。** 代理用 `Requisite=` 而不是 `Requires=`：Brain 停着的时候（包括被阈值检查停掉），
  连接直接失败；`PartOf=` 让 Brain 停止或重启时代理也跟着停。
- **钥匙只能做一件事。** 主机上的授权行（`ops/cloud/console-tunnel.authorized_keys.in`）是
  `restrict,port-forwarding,permitopen="127.0.0.1:43127",command="/usr/sbin/nologin"`：
  不能开 shell、不能转发其他地址、不能用 agent/X11/pty。私钥只在 owner 的 Mac 上。
- **不和本机 Brain 冲突。** 控制台只接受 Host 为 `127.0.0.1:43127` 或 `localhost:43127` 的请求；
  本机 Brain 占用 IPv4 的 `127.0.0.1:43127`，隧道监听 IPv6 的 `[::1]:43127`，浏览器用
  `http://localhost:43127` 访问云端，`http://127.0.0.1:43127` 仍是本机。
- **主机指纹固定。** Mac 的 `known_hosts` 写入经 TAT 从主机读出的 ed25519 主机公钥，不走首次连接信任。

## 使用

```sh
scripts/cloud-console-tunnel.sh      # 保持运行；Ctrl-C 关闭
open http://localhost:43127/
```

控制台里的暂停、恢复、停止领取、预算对账都是对云端生产的真实操作。

## 本机私有配置（不入库）

`~/.ssh/config`：

```text
Host daoplatform-console
    HostName <Daoplatform 公网 IP>
    User ubuntu
    IdentityFile ~/.ssh/osborn_brain_console_ed25519
    IdentitiesOnly yes
    StrictHostKeyChecking yes
    ClearAllForwardings no
```

## 撤销

- 删除主机 `/home/ubuntu/.ssh/authorized_keys` 中注释为 `osborn-brain-console-tunnel` 的那一行，钥匙即失效。
- `systemctl disable --now osborn-brain-console.socket` 并删除两个单元，桥即移除；Brain 本身不受影响。
