# 云端控制台访问（迁云 M3）

2026-09-27。云端 Brain 的控制台只监听在它自己的私有网络命名空间里（`PrivateNetwork=yes`），
连主机的回环地址都访问不到。M3 用两段连接把它接到 Mac 上，公网不新增任何入口：

```text
Mac 浏览器 http://brain-cloud.localhost:43127
  └─ SSH 本地转发 [::1]:43127 → 主机 127.0.0.1:43127   （账号 brain-console，只能转发这一个端口）
       └─ osborn-brain-console.socket（主机回环）
            └─ osborn-brain-console.service：systemd-socket-proxyd，加入 Brain 的网络命名空间
                 └─ Brain 控制台 127.0.0.1:43127
```

## 为什么这样设计

- **不开公网端口。** 桥只监听主机回环，SSH 用的是本来就开放的 22 端口（只接受公钥登录）。
- **连接不会拉起 Brain。** 代理用 `Requisite=` 而不是 `Requires=`；socket 自身 `BindsTo=` 并被
  `WantedBy=osborn-brain.service`：只有 Brain 处于运行状态时主机回环上才有监听，Brain 停止、崩溃或被
  OOM 杀掉（包括被阈值检查停掉）时 socket 与代理一起退出，连接被直接拒绝；Brain 启动或重启时桥随之恢复，
  并加入 Brain 新的网络命名空间。`PartOf=` 只传递显式的停止/重启，覆盖不了崩溃。若让 socket 常驻，Brain 停着时的一次连接会使代理
  启动失败，进而把 `Accept=no` 的 socket 置为 failed，Brain 恢复后桥也不再可用（CI 已复现）。
- **钥匙只能做一件事，由服务端强制。** 专用系统账号 `brain-console`（shell 为 nologin、无密码），
  sshd 片段 `ops/cloud/sshd-osborn-brain-console.conf` 对它 `Match User`：只允许本地转发
  （`AllowTcpForwarding local`、`PermitOpen 127.0.0.1:43127`），`PermitListen none` 禁止远程转发，
  禁止 Unix socket 转发、agent、X11、pty，强制命令 nologin；片段以 `Match all` 结束，不影响其后的全局配置。
  授权行（`ops/cloud/console-tunnel.authorized_keys.in`）另加 `restrict` 等选项作为第二道限制。
  只写 authorized_keys 选项是不够的：`port-forwarding` 会同时放开远程转发，`permitopen` 只约束本地转发。
  私钥只在 owner 的 Mac 上。
- **云端与本机用不同主机名，走错即拒绝。** 云端 Brain（unix-egress 沙箱）只接受
  `brain-cloud.localhost:43127` 和 `127.0.0.1:43127`，不接受普通 `localhost`；本机 Brain 永远不接受
  `brain-cloud.localhost`。浏览器把 `*.localhost` 解析到回环地址；隧道监听 IPv6 `[::1]:43127`，
  本机 Brain 占用 IPv4 `127.0.0.1:43127`。隧道断开时若浏览器退回 IPv4，请求到达本机 Brain 会得到 403，
  不会误操作本机实例；`http://127.0.0.1:43127` 始终是本机。
- **主机指纹固定。** Mac 的 `known_hosts` 写入经 TAT 从主机读出的 ed25519 主机公钥，不走首次连接信任。

## 使用

```sh
scripts/cloud-console-tunnel.sh      # 保持运行；Ctrl-C 关闭
open http://brain-cloud.localhost:43127/
```

控制台里的暂停、恢复、停止领取、预算对账都是对云端生产的真实操作。

## 主机侧安装（root，经 TAT）

1. `useradd --system --no-create-home --shell /usr/sbin/nologin brain-console`，`usermod -p '*' brain-console`。
2. `/etc/ssh/osborn-brain-console/authorized_keys`（root，0644）写入渲染后的授权行。
3. 把 sshd 片段放到 `/etc/ssh/sshd_config.d/60-osborn-brain-console.conf`；`sshd -t` 通过、
   `sshd -T -C user=brain-console,...` 核对生效策略后再 `systemctl reload ssh`（已有会话不受影响）。
4. 安装两个桥单元，`systemctl enable --now osborn-brain-console.socket`（enable 挂在 `osborn-brain.service` 上）。

## 本机私有配置（不入库）

`~/.ssh/config`：

```text
Host daoplatform-console
    HostName <Daoplatform 公网 IP>
    User brain-console
    IdentityFile ~/.ssh/osborn_brain_console_ed25519
    IdentitiesOnly yes
    StrictHostKeyChecking yes
    ClearAllForwardings no
```

## 撤销

- 清空主机 `/etc/ssh/osborn-brain-console/authorized_keys`，钥匙即失效；
  再删除 `/etc/ssh/sshd_config.d/60-osborn-brain-console.conf`、`sshd -t` 后 reload，并删除 `brain-console` 账号。
- `systemctl disable --now osborn-brain-console.socket` 并删除两个单元，桥即移除；Brain 本身不受影响。
