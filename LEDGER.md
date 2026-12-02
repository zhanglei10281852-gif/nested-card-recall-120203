# 纸卡层级台账（nested-card-recall）

把南库旧读头（`south-boxes`，object wire，命令 `split`）与北库交件柜/单格暂存柜
（`north-returns`，lines wire，命令 `hold/receive/release`）的来件，落成实际的
**拆盒、借取、暂存、认领、归还、部分结清、批次停用/取回与重新发借**。

全部代码只使用 Node.js 22 内置模块，无第三方依赖。

## 1. 快速开始

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund   # 本项目无运行时依赖
npm test                                                  # 既有 4 个 + 台账 12 个，共 16 个测试
npm run demo                                              # 全自动 canonical 演练（自带两台模拟器，56 项不变量检查）
```

`npm run demo` 会在临时目录启动两台 `field-sim.mjs`，按 `inputs/case.json` 的营业分钟
驱动完整剧情，中途重启北库、重启台账进程、重启南库进程并重放来件，最后打印
`PASS/FAIL` 清单与终态；全部通过时退出码为 0。加 `--keep` 保留状态目录，
`--temp <dir>` 指定目录。

启动带柜台页面的工作台（先按 README 启动两台模拟器，或让演练者自行启动）：

```sh
node field-sim.mjs inputs/station-a.json /tmp/south.json 0   # 打印 {"url":"http://127.0.0.1:...."}
node field-sim.mjs inputs/station-b.json /tmp/north.json 0
node server.mjs --port 8787 --state /tmp/ledger.json \
  --south http://127.0.0.1:<A端口> --north http://127.0.0.1:<B端口>
# 浏览器打开 http://127.0.0.1:8787
```

也可以不带 `--south/--north` 启动，然后在页面“现场设备”卡片里填入设备回环地址
调用 `POST /api/devices/attach`。环境变量 `PORT / HOST / SOUTH_URL / NORTH_URL /
LEDGER_STATE / SYNC_INTERVAL` 与命令行参数等价；`SYNC_INTERVAL=0` 关闭自动轮询。

CLI 同样可用：

```sh
node ledger.mjs demo
node ledger.mjs serve --port 8787 --south $A --north $B
node ledger.mjs status --state /tmp/ledger.json
node ledger.mjs recall --lot X --source quality-desk
node ledger.mjs claim return-1 --order L1
node ledger.mjs reissue --card C --borrower Shen
node ledger.mjs readback --state /tmp/ledger.json
```

## 2. 文件地图

| 文件 | 职责 |
| --- | --- |
| `ledger.mjs` | 台账核心：状态模型、归属推断、全部业务流转、原子 JSON 持久化、CLI。导出 `Ledger`、`LedgerError`、`createInitialState`、`matchReturnCandidates`、`evaluateCard`、`readJson` |
| `field-client.mjs` | 模拟器 HTTP 客户端（`/device`、`/events` 两种 wire、`/commands`、面板 `/panel/report`、`/panel/reboot`）与 `startSimulator` 子进程助手 |
| `bridge.mjs` | 双设备同步桥：独立游标/boot 代次、409 换代自愈、分页、命令幂等派发与阶段对账、定时轮询 |
| `workbench.mjs` | 零依赖 HTTP 工作台与 REST API；`createWorkbench()` 可供测试嵌入；`main()` 为命令行入口 |
| `server.mjs` | 常规启动入口（`npm start` → `node server.mjs`），转发到 `workbench.mjs` |
| `scenario.mjs` | canonical 端到端演练与 56 项不变量核对；导出 `runCanonicalScenario()` |
| `public/` | 柜台工作台页面（`index.html` + `app.js` + `style.css`，原生 JS） |
| `ledger.test.mjs` | 领域规则单测（推断/撤回/幂等/持久化/部分结清/旧字段查询） |
| `workbench.test.mjs` | HTTP API + 两台真实模拟器的端到端测试（含重启自愈、409/422 映射、页面） |
| `scenario.test.mjs` | 把 canonical 演练纳入 `npm test` |
| `field-sim.mjs` / `field-sim.test.mjs` / `inspect-inputs.*` | 题目给定的现场模拟器与资料检查（未改动协议） |

## 3. 业务规则（实现与测试共同锁定的语义）

### 3.1 标识复用与归属推断

- 盒外标 `short`（`K`、`J`）与卡面短码（`c7`、`c8`）都会被新盒/新卡重用；
  **标签名不是来源**。
- 盒实例 `boxes.<id>.valid = [起,止]` 是该盒实例标签关系的在位区间（闭区间，
  共享端点两侧都保留候选）。归还来件只带标签级线索时，
  `matchReturnCandidates` 用「卡面短码 → 卡 → 借单」与「盒外标 + 营业分钟 →
  在位盒实例 → 借单」求并集，给出全部候选并标注每笔 `rangeInScope`。
- 本资料的关键歧义：
  - `c7 + K @16` → 候选 `L1`（E1，valid `[0,10]`，已过在位区间，借方 W/卡 A）
    与 `L2`（E2，`[10,80]`，当前在位，V/B）；可读纸单 `paper-L1` 权威指向 **L1**。
  - `c8 + J @17` → 候选 `L3`（legacy-short-J，`[0,11]`，范围外，Jia/C）与
    `L4`（new-short-J，`[11,80]`，当前在位，Yi/D）；南库回网后的
    `loanIdentity`（报告 `c8-paper`，分钟 22）证明 **return-2 = L3**。
- 证据优先级：显式借单/身份来件与可核对纸单 ＞ 设备实收事件中的卡/单字段 ＞
  短码+在位区间推断。推断歧义绝不自动归单，进入暂存/候选，由柜台认领。
- `scan` 只证明显示，不改变任何归属或位置。

### 3.2 批次撤回（停用）与取回

- 南库 `lotRecall {lot:"X"}` 来件（或 `POST /api/recalls`）生成生效停用通知，
  `lots.X.status=suspended`。
- 逐卡计算撤回范围：
  - `resolvedLot` 命中停用批 → `confirmed`；
  - 未确认且 `candidateLots` 与停用批相交 → `possible`（可能在范围）；
  - 否则 `clear`。
- 凡 confirmed/possible 的卡：**只可收回/隔离，不可重新发借**（`evaluateCard`
  给出 `lendable=false` 与原因码）。同时生成取回请求：
  - 仍在外借的借单 → `holder-return`（向借方取回，如 L4/D）；
  - 对应南库盒/卡 → `box-split`，登记确定性设备命令 `split-<card>`
    （本例 `split-A`），由桥 `POST /commands` 发出；南库 `removedFromBox`
    回证后该取回单 `done`。
- 晚到拆盒数据只改变当前可核对归属：显式 `lot` 强确认；`excludeLots/ruledOut`
  只收窄候选，候选收敛到一个才归一为 `resolvedLot`；被排除出撤回范围后解除
  待核标记并恢复可借判断。已结清事实不被晚到数据改写，只追加证据。

### 3.3 归还、单格暂存与凭条

- 北库 `returnPresented`（`front`/`dock2`）落成收件记录 `return-n`，保存候选与
  纸单证据；此时尚未接卡，不发凭条。
- 柜台 `acceptIntake`（`POST /api/intakes`）= 接卡进入**容量 1** 的暂存位：
  - 占用者未释放时再收不同收件号 → `409 SLOT_BUSY`；
  - 立即签发**独立暂存收件凭条**（收件号即 `return-1`，`kind=intake`，
    `status=pending-match`），借方凭此号可继续办理；
  - 登记并派发北库 `hold-<id>` 命令；面板回证 `temporaryAcceptance`
    （如 `r-16`/`held16`）后收件状态 `held`、槽位占用者确认。
- `claimIntake`（`POST /api/intakes/:id/claim`）凭 `loanId/order`、纸单
  `receipt/paper`、或已到达的身份证据把暂存卡归到原借单；短码与借单卡不一致
  报 `422 CARD_SHORT_MISMATCH`；多候选无权威证据报 `409 AMBIGUOUS_MATCH`。
- `registerReceipt` / `receivedForLoan` 回证 = **登记实收**：卡线置 returned，
  借单全部卡线归还 → `settled`（全额结清），否则 `partial`（部分结清）。
  签发按**原单号**的归还凭条（本例号 `receipt-L1`，与设备回证 `proof` 一致），
  读回字段严格为 `{loan,borrower,short,receipt}`（见 `inputs/consumer.json`）。
- 归单后同一实物归还可从两个入口定位：暂存号 `return-1` ↔ 借单/凭条
  `L1`/`receipt-L1`（回执双向链接 `intakeId` 与 `receiptId`）。
- `releaseIntake` + `temporaryReleased`（`clear-1`/`exit25`）才释放唯一格；
  释放后槽位 `occupantId=null`，卡从暂存位移到回收/召回隔离位。

### 3.4 重启、重放与多库隔离

- 台账状态原子写入 JSON 文件（`.writing` + rename，写队列串行）。台账进程重启后
  `Ledger.open` 恢复全部业务事实；桥用持久化游标继续。
- 设备 `/panel/reboot` 产生新 `boot` 并清空该代 journal；桥请求旧 boot 收到
  `409 {boot}` 后自动把游标切到新代 `after=0` 追赶；设备侧
  `GET /commands` 的命令阶段/回证键跨重启保留，用于对账。
- 报告重发（面板重送同一 key，模拟器会产生新 seq 行）按
  **`设备 source + 报告 key`** 幂等入账：不重复通知/取回/结清/凭条，
  不重复占格。两台设备的 key 空间按 source 隔离（两台都有 `r-16` 也互不串）；
  南库来件永远不会在北库产生第二格或第二条暂存。
- 北库暂存确已接住（`temporaryAcceptance`）后即使北库重启、台账进程重启，
  快照仍显示卡归北库保管（`intake.status=held`、`slot.occupantId`、
  暂存凭条都在），柜台可凭旧单号 `L1` 继续认领并结清（scenario 第 6–7 步）。

### 3.5 重新发借

- `reissueCard(cardId,{borrower})` / `POST /api/cards/:id/reissue` 先过
  `evaluateCard`：无未结卡线、不在暂存格、无待核/隔离标记、批次不在停用范围，
  才建新借单（默认新号或指定 `loanId`，记录 `reissuedFrom`）。
- 本例终态：`C`（Z 批，L3 结清于分钟 22）分钟 26 重发给 Shen → `L5`；
  `A`（X 确认）拒绝 `CARD_NOT_LENDABLE`；`D`（L4 未结且候选含 X）与
  `B`（L2 未结）拒绝 `CARD_ON_LOAN`。

## 4. HTTP API

所有接口返回 JSON；业务错误形如 `{error, code, extra}`，HTTP 状态：
400 参数/JSON、404 不存在、409 冲突/歧义/占格、422 业务规则拒绝、502 设备不可达。
`GET /` 及 `/app.js`、`/style.css` 为柜台页面。

### 基础与同步

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 服务时间、各设备 source/boot/游标/最近错误、单格状态 |
| `GET /api/state` | 全量快照：devices/slot/notices/lots/retrievals/cards(含 lendability)/loans/intakes/receipts/identities/events/audit |
| `GET /api/meta` | 载入的 case/consumer/paperRegistry |
| `POST /api/sync` | 立即轮询两台设备并派发待发命令，返回 `{sync:{synced,errors},dispatch}` |
| `GET /api/devices` · `POST /api/devices/attach {name,url}` | 设备状态 / 运行中接入设备（name=`south`|`north`） |
| `GET/POST /api/commands/:device` | 直接查询/代发设备命令 `{id,verb,subject}`（透传模拟器状态码） |
| `GET /api/events?limit=&device=&kind=` | 已入账来件 |

### 撤回与取回

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/notices`（别名 `/api/recalls`） | 停用通知 |
| `POST /api/notices {lot,source,minute}` | 发出批次停用，自动建取回单并派发 split 等命令 |
| `POST /api/notices/:lot/lift` | 解除停用 |
| `GET /api/retrievals` · `POST /api/retrievals` | 取回单列表 / 手工建取回请求 |
| `POST /api/retrievals/dispatch` | 派发所有 planned/error 设备命令 |

### 借单与卡片

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/loans` | 全部借单（含卡短码、盒资料、关联暂存/凭条、可借性） |
| `GET /api/loans/lookup?loan=L1` 或 `?receipt=paper-L1` 或 `?short=c8&borrower=Jia&minute=17` | 原字段查询；多候选返回 `{ambiguous:true,candidates}` |
| `GET /api/loans/:id` | 单笔借单详情 |
| `POST /api/loans {loanId?,cardId,holder,boxId?,minute?}` | 借取登记 |
| `POST /api/loans/:id/returns {intakeId?,cardId?,proof?,minute?}` | 登记实收（单卡线；幂等） |
| `POST /api/loans/:id/partial-settle {cardIds:[...],proof?}` | 部分结清（多卡线借单只结指定卡线） |
| `POST /api/loans/:id/re-lend {borrower,loanId?}` | 用该单已还卡重新发借 |
| `GET /api/cards` · `GET /api/cards/:id` | 卡片台账与 `lendability` |
| `POST /api/cards/:id/reissue {borrower,loanId?,minute?}` | 重新发借（规则拒绝返回 422） |

### 暂存与凭条

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/intakes` | 全部收件与槽位 |
| `POST /api/intakes {id?,short,boxShort?,paper?,minute?}` | 接卡入格 + 独立收件凭条 + `hold` 命令；占格冲突 409 |
| `GET /api/intakes/:id` | 收件详情与收件凭条 |
| `POST /api/intakes/:id/claim {loanId?|order?,paper?,cardId?,evidenceKey?,minute?}` | 认领暂存卡到原借单 |
| `POST /api/intakes/:id/receive {loanId,proof?,minute?}` | 认领 + 登记实收 + 结清（组合流程） |
| `POST /api/intakes/:id/release {proof?,minute?}` | 请求现场退出释放（发 `release` 命令） |
| `GET /api/receipts` · `GET /api/receipts/:id` | 全部凭条（暂存条与归还条） |
| `GET /api/consumer/readback` | 下游契约读回 `[{loan,borrower,short,receipt,intakeId,paper}]` |
| `GET /api/consumer/contract` | `inputs/consumer.json` 契约 |

###  curl 示例（canonical 首笔）

```sh
# 设备地址从 field-sim 启动输出获得；下面用 $A / $B
curl -s -X POST localhost:8787/api/sync
# 演练面板先送南库撤回（也可由演练者在设备面板操作）
curl -s -X POST $A/panel/report -H 'Content-Type: application/json' -d '{"key":"withdraw"}'
curl -s -X POST localhost:8787/api/sync
# 柜台把 return-1 接进北库单格
curl -s -X POST localhost:8787/api/intakes -H 'Content-Type: application/json' \
  -d '{"id":"return-1","short":"c7","boxShort":"K","paper":"paper-L1","minute":16}'
# 面板回证暂存接住（命令号由台账确定性生成 hold-return-1）
curl -s -X POST $B/panel/report -H 'Content-Type: application/json' \
  -d '{"key":"r-16","command":"hold-return-1"}'
curl -s -X POST localhost:8787/api/sync
# 重启北库后仍可凭旧单继续认领并结清
curl -s -X POST localhost:8787/api/intakes/return-1/claim -H 'Content-Type: application/json' -d '{"loanId":"L1"}'
curl -s -X POST localhost:8787/api/intakes/return-1/receive -H 'Content-Type: application/json' \
  -d '{"loanId":"L1","proof":"receipt-L1","minute":19}'
```

## 5. 作为库使用

```js
import { Ledger } from './ledger.mjs';
import { FieldBridge } from './bridge.mjs';

const ledger = await Ledger.open({ stateFile: './ledger-state.json', caseData, consumer });
const bridge = new FieldBridge(ledger, {
  south: { url: 'http://127.0.0.1:32777' },
  north: { url: 'http://127.0.0.1:41609' },
});
await bridge.syncOnce();          // 拉取并幂等入账
await bridge.dispatchPending();    // 派发 hold/receive/release/split 命令
ledger.claimIntake('return-1', { loanId: 'L1' });
ledger.registerReceipt({ loanId: 'L1', intakeId: 'return-1', cardId: 'A', proof: 'receipt-L1' });
ledger.reissueCard('C', { borrower: 'Shen' });
console.log(ledger.consumerReadback());
await ledger.flush();
```

直接喂归一化来件也可以（测试即如此）：

```js
ledger.ingestRow('north', { seq: 1, key: 'front', minute: 16, kind: 'returnPresented',
  payload: { short: 'c7', boxShort: 'K', paper: 'paper-L1' }, boot: 1 },
  { source: 'north-returns' });
```

## 6. 演练场景覆盖的关键不变量（`npm run demo` 输出 56 项）

两台设备独立启动与来源隔离；撤回停用与 A/D 可能范围判定；split 取回命令登记/派发/
南库重启续传；c7/K 与 c8/J 两组候选及在位区间标注；纸单权威归 L1、晚到身份归 L3
（范围外旧单）；单格容量与 `SLOT_BUSY`；暂存独立凭条；北库 reboot + 台账进程重启后
北库保管事实与命令阶段保留、可从 L1 继续认领；r-16 跨代重放不重复；L1/L3 全额结清、
双入口定位、consumer 读回字段；晚到拆盒确认 A=X 并隔离；南库三件报告整体重放幂等且
不增加北库格子；释放后槽位清空；C 恢复可借并重新发借 L5；A/D/B 重借被拒；
旧凭条 `paper-L1` 与订单号查询可用。
