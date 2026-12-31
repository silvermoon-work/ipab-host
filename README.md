# IPAB Host

IPAB L1 Host 工作区，从
[`silvermoon-work/ipab` 的 H6 提交](https://github.com/silvermoon-work/ipab/tree/a80ebf7062e349ebab7e83f00b4ecc4d69657da1)
拆出。构建顺序为 `@ipab/host-client`（零运行期依赖）→
`@ipab/host`（本机 L1 宿主、原生内核监管与 IPC）。宿主只为同一操作系统用户提供
Unix socket 或 Windows named pipe，不监听 TCP。Host 提供 `./managed-service`
子路径。Activity 仍可通过 IPC 管理，不再返回内置浏览器 URL。

## 本地验证

使用 Node.js ≥22.20.0 和 `pnpm@12.29.0`：

```sh
pnpm install --frozen-lockfile
pnpm check               # 按序构建、格式、Lint、类型、publint、单元与脚本测试
pnpm test-native         # rc.2 原生往返、本机 Trust、H6 GC 权限、H5 迁移回归
pnpm test-gc-fast        # 两个独立原生实例：手动、自动物理回收
pnpm test-package-smoke  # 在工作区外同时安装两个公开 tarball
```

快速 GC 仅在测试进程注入 12 秒暂存保护、15 秒旧 head 保护；自动用例每 5 秒扫一次。两种模式都检查保护期内留存、窗口后磁盘块删除和存活内容回读。生产 Host 的 GC 授权与默认行为不变。原 H6 长时多根/在途流压力测试可另跑
`pnpm test-gc-long`，不进入常规 CI。

CI 在 Ubuntu、macOS、Windows 上分别运行 Node
22/24。发布工作流仅支持两个公开包：手动运行仅做 dry-run；未来实际发布需匹配的公开包标签、同 SHA 的
`release/*` push CI 以及 npm Trusted Publishing。私有网关从不发布。

许可证：[MIT](LICENSE)。
