# 纸卡层级标识的拆盒追溯与批次撤回

合成纸卡，无人员数据。box.serial 真实编号，short 可重用。sealed/removed 是交接实态，seen 仅读标。loan/taken 分别为申请和实领。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
