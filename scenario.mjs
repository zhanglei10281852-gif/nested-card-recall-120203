// scenario.mjs ——  canonical 演练：启动两台独立模拟器，按 inputs/case.json 的工作日
// 时间线驱动“撤回停用 → 来件拆分/归还 → 单格暂存 → 重启续认领 → 归单结清 →
// 南库晚到更正 → 释放格子 → 重新发借 → 重放幂等”的完整流程，并逐项核对不变量。
//
// 用法：node scenario.mjs [--temp <dir>] [--keep]
// 退出码 0 表示全部检查通过。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, LedgerError, readJson } from './ledger.mjs';
import { FieldBridge } from './bridge.mjs';
import { FieldDeviceClient, startSimulator } from './field-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SIM_ENTRY = join(HERE, 'field-sim.mjs');
const CASE_FILE = join(HERE, 'inputs', 'case.json');
const CONSUMER_FILE = join(HERE, 'inputs', 'consumer.json');
const STATION_A = join(HERE, 'inputs', 'station-a.json'); // 南库旧读头 south-boxes
const STATION_B = join(HERE, 'inputs', 'station-b.json'); // 北库暂存柜 north-returns

function assertThrows(code, fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof LedgerError ? error.code : `NON_LEDGER:${error.message}`;
  }
}

export async function runCanonicalScenario(options = {}) {
  const keep = options.keep ?? false;
  const tempDir = options.tempDir ?? await mkdtemp(join(tmpdir(), 'ledger-scenario-'));
  const stateFile = join(tempDir, 'ledger-state.json');
  const southState = join(tempDir, 'south-device.json');
  const northState = join(tempDir, 'north-device.json');

  const caseData = options.caseData ?? await readJson(CASE_FILE);
  const consumer = options.consumer ?? await readJson(CONSUMER_FILE).catch(() => null);

  const checks = [];
  const check = (name, ok, detail = null) => {
    checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
    if (!ok && options.verbose) console.error('✗', name, detail ?? '');
    return Boolean(ok);
  };

  let south = null;
  let north = null;
  let ledger = null;
  let bridge = null;
  const southApi = new FieldDeviceClient('http://127.0.0.1:0', { name: 'south' });
  const northApi = new FieldDeviceClient('http://127.0.0.1:0', { name: 'north' });

  try {
    south = await startSimulator({ configFile: STATION_A, stateFile: southState, simEntry: SIM_ENTRY });
    north = await startSimulator({ configFile: STATION_B, stateFile: northState, simEntry: SIM_ENTRY });
    southApi.setUrl(south.url);
    northApi.setUrl(north.url);
    check('两台设备分别启动且来源独立', south.source === 'south-boxes' && north.source === 'north-returns',
      { south: south.url, north: north.url });

    ledger = await Ledger.open({ stateFile, caseData, consumer });
    bridge = new FieldBridge(ledger, { south: { url: south.url }, north: { url: north.url } });
    await bridge.syncOnce();

    const sync = async () => bridge.syncOnce();
    const dispatch = async () => bridge.dispatchPending();
    const panel = async (api, key, command) => api.panelReport(command ? { key, command } : { key });

    // ---------- 1) 南库撤回通知（营业分钟 15）：停用 X 批并发出取回请求 ----------
    await panel(southApi, 'withdraw');
    await sync();
    const noticeX = ledger.state.notices.find(n => n.lot === 'X');
    check('撤回来件生成 X 批停用通知', Boolean(noticeX) && noticeX.status === 'active', noticeX?.id);
    check('批次 X 标记为 suspended', ledger.state.lots.X?.status === 'suspended');
    check('A 的候选批次含 X → 可能在撤回范围', ledger.cardLendability('A').scope === 'possible',
      ledger.cardLendability('A').recallLots);
    check('D 的候选批次含 X → 可能在撤回范围', ledger.cardLendability('D').scope === 'possible');
    check('B（仅 Y）不在撤回范围', ledger.cardLendability('B').scope === 'clear');
    check('C（仅 Z）不在撤回范围', ledger.cardLendability('C').scope === 'clear');
    const splitAPlanned = ledger.state.commands.south?.['split-A'];
    check('停用同时为 A 登记南库 split 取回请求（确定性请求号 split-A）',
      splitAPlanned?.phase === 'planned' && splitAPlanned.verb === 'split' && splitAPlanned.subject === 'A',
      splitAPlanned ? { phase: splitAPlanned.phase } : null);
    const holderRetrievalL4 = ledger.state.retrievals.find(r => r.kind === 'holder-return' && r.loanId === 'L4');
    check('为仍在外借的 L4/D 登记向借方取回请求', Boolean(holderRetrievalL4));
    await dispatch();
    check('split-A 命令被南库接受（202/幂等）',
      ['accepted', 'observed'].includes(ledger.state.commands.south['split-A']?.phase),
      ledger.state.commands.south['split-A']?.phase);

    // ---------- 2) 南库旧读头进程重启（模拟恢复联网，同一状态文件） ----------
    await south.stop();
    south = await startSimulator({ configFile: STATION_A, stateFile: southState, simEntry: SIM_ENTRY });
    southApi.setUrl(south.url);
    bridge.setDeviceUrl('south', south.url);
    const reconnectSync = await sync();
    const southResult = reconnectSync.synced.find(r => r.name === 'south');
    check('南库恢复联网后游标续传、不重复追赶', southResult?.fetched === 0 && southResult?.boot === 1, southResult);
    check('重启后 split-A 命令记录仍在且阶段可对账',
      ledger.state.commands.south['split-A']?.phase === 'accepted');

    // ---------- 3) 北库 front（分钟 16）：return-1 带 c7/K 与可读纸单 paper-L1 ----------
    await panel(northApi, 'front');
    await sync();
    const r1 = ledger.state.intakes['return-1'];
    check('front 来件落成独立收件 return-1', Boolean(r1));
    check('c7/K@16 的候选借单为 L1、L2（短码复用，不凭标签名唯一归单）',
      JSON.stringify(r1.candidates.map(c => c.loanId)) === JSON.stringify(['L1', 'L2']),
      r1.candidates.map(c => ({ loan: c.loanId, range: c.rangeInScope })));
    const l1Candidate = r1.candidates.find(c => c.loanId === 'L1');
    const l2Candidate = r1.candidates.find(c => c.loanId === 'L2');
    check('当前在位 K 盒（E2，[10,80]）只覆盖 L2；L1/E1 已过在位区间',
      l1Candidate.rangeInScope === false && l2Candidate.rangeInScope === true);
    check('可读纸单 paper-L1 在 minute16 可核对并权威指向 L1/W/A',
      r1.paperProof?.verified === true && r1.authoritativeLoanId === 'L1', r1.paperProof);

    // ---------- 4) 柜台接卡入单格暂存位，签发独立收件凭条，发 hold ----------
    const accepted1 = ledger.acceptIntake({ id: 'return-1' });
    check('收件即签发独立暂存凭条（收件号 return-1）',
      ledger.state.receipts['intake:return-1']?.number === 'return-1'
      && accepted1.receipt.status === 'pending-match');
    await dispatch();
    check('hold-return-1 命令已发往北库', ledger.state.commands.north['hold-return-1']?.phase === 'accepted');
    await panel(northApi, 'r-16', 'hold-return-1');
    await sync();
    check('temporaryAcceptance 回证后 return-1 确已入格（held16）',
      ledger.state.intakes['return-1'].status === 'held'
      && ledger.state.intakes['return-1'].holdProof === 'held16');
    check('单格暂存位占用者为 return-1（容量一）', ledger.state.slot.occupantId === 'return-1'
      && ledger.state.slot.capacity === 1);

    // ---------- 5) dock2（分钟 17）：return-2 带 c8/J，纸单暂不可核 ----------
    await panel(northApi, 'dock2');
    await sync();
    const r2 = ledger.state.intakes['return-2'];
    check('dock2 落成 return-2 且候选为 L3、L4（旧 J 码下两笔未结）',
      Boolean(r2) && JSON.stringify(r2.candidates.map(c => c.loanId)) === JSON.stringify(['L3', 'L4']),
      r2?.candidates.map(c => ({ loan: c.loanId, range: c.rangeInScope })));
    const l3c = r2.candidates.find(c => c.loanId === 'L3');
    const l4c = r2.candidates.find(c => c.loanId === 'L4');
    check('minute17 在位 J 是 new-short-J→L4；旧盒 legacy-J→L3 在确定范围之外',
      l3c.rangeInScope === false && l4c.rangeInScope === true);
    const slotBlockCode = assertThrows('SLOT_BUSY', () => ledger.acceptIntake({ id: 'return-2' }));
    check('暂存位被占时第二张卡不能再入格（SLOT_BUSY）', slotBlockCode === 'SLOT_BUSY', slotBlockCode);

    // ---------- 6) 北库暂存柜重启（新 boot）+ 台账进程用同一状态文件重启 ----------
    await northApi.reboot();
    await ledger.flush();
    const ledger2 = await Ledger.open({ stateFile, caseData, consumer });
    const bridge2 = new FieldBridge(ledger2, { south: { url: south.url }, north: { url: north.url } });
    const afterReboot = await bridge2.syncOnce();
    const northRebootSync = afterReboot.synced.find(r => r.name === 'north');
    check('北库重启后桥按新 boot=2 重新追赶（旧游标 409 自愈）', northRebootSync?.boot === 2, northRebootSync);
    check('台账重启后仍查到 return-1 卡归北库暂存保管',
      ledger2.state.intakes['return-1']?.status === 'held'
      && ledger2.state.slot.occupantId === 'return-1'
      && ledger2.state.receipts['intake:return-1'] != null);
    check('设备命令记录跨重启保留：hold-return-1=observed/r-16',
      ledger2.state.commands.north['hold-return-1']?.phase === 'observed'
      && ledger2.state.commands.north['hold-return-1']?.receipt === 'r-16',
      ledger2.state.commands.north['hold-return-1']?.phase);
    // 面板在新代重送 r-16（网络重发）
    await northApi.panelReport({ key: 'r-16', command: 'hold-return-1' });
    await bridge2.syncOnce();
    check('重启后重放 r-16 不产生第二条暂存/第二格',
      ledger2.state.events.filter(e => e.deviceName === 'north' && e.key === 'r-16').length === 1
      && Object.keys(ledger2.state.intakes).length === 2
      && ledger2.state.slot.occupantId === 'return-1');

    // 后续流程全部在“重启后的台账实例”上继续（模拟换班/进程恢复）。
    ledger = ledger2;
    bridge = bridge2;

    // ---------- 7) 从旧单 L1 继续认领暂存卡，登记实收并结清 ----------
    const claim1 = ledger.claimIntake('return-1', { loanId: 'L1' });
    check('重启后可凭旧单号 L1 继续认领 return-1', claim1.loan.id === 'L1'
      && ledger.state.intakes['return-1'].status === 'claimed');
    const rec1 = ledger.registerReceipt({
      loanId: 'L1', intakeId: 'return-1', cardId: 'A', proof: 'receipt-L1', minute: 19,
    });
    check('L1 全额结清，归还凭条按原单号签发 receipt-L1',
      ledger.state.loans.L1.status === 'settled'
      && rec1.receipt.fields.loan === 'L1'
      && rec1.receipt.fields.borrower === 'W'
      && rec1.receipt.fields.short === 'c7'
      && rec1.receipt.fields.receipt === 'receipt-L1');
    check('同一实物归还可从两个入口定位：暂存号 return-1 ↔ 借单凭条 receipt-L1',
      ledger.state.receipts['return:L1'].intakeId === 'return-1'
      && ledger.state.intakes['return-1'].receiptId === 'return:L1');
    await bridge.dispatchPending();
    check('receive-L1 命令已发出', ledger.state.commands.north['receive-L1']?.phase === 'accepted');
    await panel(northApi, 'complete-1', 'receive-L1');
    await bridge.syncOnce();
    check('complete-1 回证与柜台登记幂等汇合：L1 仍只有一笔归还、命令 observed',
      ledger.state.loans.L1.returns.length === 1
      && ledger.state.commands.north['receive-L1']?.phase === 'observed'
      && ledger.state.intakes['return-1'].status === 'settled');
    check('A 批次尚未被晚到拆分确认前，因候选含 X 仍不可重新发借',
      ledger.cardLendability('A').lendable === false
      && ledger.cardLendability('A').scope === 'possible');

    // ---------- 8) 南库恢复联网后的晚到装盒/更正（分钟 22） ----------
    await panel(southApi, 'r-16', 'split-A');
    await panel(southApi, 'c8-paper');
    await bridge.syncOnce();
    check('晚到拆盒记录把 A 的批次确认为 X（容器 E1/红槽实例级证据，非标签名）',
      ledger.state.cards.A.resolvedLot === 'X'
      && ledger.state.cards.A.lotEvidence.at(-1)?.container === 'E1'
      && ledger.state.cards.A.lotEvidence.at(-1)?.slotMatches === true);
    check('A 确认在撤回范围 → 隔离且不可借',
      ledger.cardLendability('A').scope === 'confirmed'
      && ledger.cardLendability('A').lendable === false
      && ledger.state.retrievals.find(r => r.commandId === 'split-A')?.status === 'done');
    check('南库 loanIdentity 把 return-2 的可核对归属更正为 L3/C/Jia',
      ledger.state.intakes['return-2'].identityProof?.loanId === 'L3'
      && ledger.state.identities.L3?.cardId === 'C');
    check('南库来件没有给北库增加第二格/第三条暂存',
      ledger.state.slot.occupantId === 'return-1'
      && Object.keys(ledger.state.intakes).length === 2
      && Object.values(ledger.state.intakes).every(i => i.sourceDevice !== 'south'));

    // ---------- 9) 南库来件整体重放：全部幂等 ----------
    await panel(southApi, 'withdraw');
    await panel(southApi, 'r-16', 'split-A');
    await panel(southApi, 'c8-paper');
    await bridge.syncOnce();
    check('重放后撤回复用同一通知（X 仅一条 active）',
      ledger.state.notices.filter(n => n.lot === 'X').length === 1);
    for (const key of ['withdraw', 'r-16', 'c8-paper']) {
      check(`南库报告 ${key} 重放不重复入账（事件仅 1 条）`,
        ledger.state.events.filter(e => e.source === 'south-boxes' && e.key === key).length === 1);
    }
    check('重放后北库格子仍是 return-1 独占、收件仍为两笔',
      ledger.state.slot.occupantId === 'return-1' && Object.keys(ledger.state.intakes).length === 2);
    const retrievalCount = ledger.state.retrievals.length;
    await bridge.syncOnce();
    check('空轮询不产生新取回单', ledger.state.retrievals.length === retrievalCount);

    // ---------- 10) 认领 return-2 → L3（纸单证明的是当前范围之外的旧盒单）并结清 ----------
    const claim2 = ledger.claimIntake('return-2', { loanId: 'L3', evidenceKey: 'c8-paper' });
    check('return-2 凭南库更正认领至 L3（而非当前在位盒推断的 L4）',
      claim2.loan.id === 'L3' && claim2.loan.card === 'C');
    const rec3 = ledger.registerReceipt({
      loanId: 'L3', intakeId: 'return-2', cardId: 'C', proof: 'receipt-L3', minute: 22,
    });
    const l3FieldsOk = JSON.stringify(rec3.receipt.fields)
      === JSON.stringify({ loan: 'L3', borrower: 'Jia', short: 'c8', receipt: 'receipt-L3' });
    check('L3 结清，凭条字段沿用原单号/借方 Jia/短码 c8',
      ledger.state.loans.L3.status === 'settled' && l3FieldsOk,
      rec3.receipt.fields);
    check('C 属 Z 批、已实收 → 分钟 22 起恢复可借',
      ledger.cardLendability('C').lendable === true
      && ledger.cardLendability('C').availableAt === 22,
      ledger.cardLendability('C'));
    check('L4/D 仍未结且 D 候选含 X → 保持取回/不可借',
      ledger.state.loans.L4.status === 'open'
      && ledger.cardLendability('D').lendable === false
      && ledger.cardLendability('D').reasons.some(r => r.startsWith('CARD_ON_LOAN')));

    // ---------- 11) return-1 现场退出，释放唯一格（分钟 25） ----------
    ledger.releaseIntake('return-1', { proof: 'exit25', minute: 25 });
    await bridge.dispatchPending();
    await panel(northApi, 'clear-1', 'release-return-1');
    await bridge.syncOnce();
    check('temporaryReleased 后格子释放（occupant=null），return-1 归档 released',
      ledger.state.slot.occupantId === null
      && ledger.state.intakes['return-1'].status === 'released'
      && ledger.state.intakes['return-1'].releaseProof === 'exit25');
    check('A 释放后落在北库召回隔离位而非可借库存',
      ledger.state.cards.A.location.kind === 'quarantine' && ledger.state.cards.A.location.site === 'north',
      ledger.state.cards.A.location);

    // ---------- 12) 重新发借：C 可发；A/D 必须被拒 ----------
    const newLoan = ledger.reissueCard('C', { borrower: 'Shen', loanId: 'L5', minute: 26 });
    check('C 重新发借给 Shen，新借单 L5 生效', newLoan.id === 'L5' && newLoan.holder === 'Shen'
      && ledger.state.loans.L5.status === 'open'
      && ledger.state.cards.C.location.loanId === 'L5');
    const codeA = assertThrows('CARD_NOT_LENDABLE', () => ledger.reissueCard('A', { borrower: 'Someone' }));
    check('确认召回的 A 重新发借被拒绝（LOT_RECALLED_CONFIRMED）', codeA === 'CARD_NOT_LENDABLE', codeA);
    const codeD = assertThrows('CARD_ON_LOAN', () => ledger.reissueCard('D', { borrower: 'Someone' }));
    check('仍在 L4 外借的 D 不能重复发借', codeD === 'CARD_ON_LOAN', codeD);
    const codePending = assertThrows('CARD_ON_LOAN', () => ledger.reissueCard('B', { borrower: 'Someone' }));
    check('B 仍在 L2 外借（minute12 scan 仅显示，不改变借还）', codePending === 'CARD_ON_LOAN', codePending);

    // ---------- 13) 下游契约：旧字段查询与读回 ----------
    const byPaper = ledger.lookupLoan({ receipt: 'paper-L1' });
    check('旧凭条字段 receipt=paper-L1 仍能查到原借单 L1', byPaper.id === 'L1' || byPaper.loan?.id === 'L1',
      byPaper.id ?? byPaper.loan?.id);
    const byOrder = ledger.lookupLoan({ order: 'L3' });
    check('订单号 L3 查询返回已结清借单', (byOrder.id ?? byOrder.loan?.id) === 'L3' && byOrder.receipt?.number === 'receipt-L3');
    const readback = ledger.consumerReadback();
    check('归还凭条读回包含 L1/W/c7/receipt-L1 与 L3/Jia/c8/receipt-L3',
      readback.some(r => r.loan === 'L1' && r.borrower === 'W' && r.short === 'c7' && r.receipt === 'receipt-L1')
      && readback.some(r => r.loan === 'L3' && r.borrower === 'Jia' && r.short === 'c8' && r.receipt === 'receipt-L3'),
      readback);

    // ---------- 14) 最终台账视图 ----------
    await ledger.flush();
    const snapshot = ledger.snapshot();
    const summary = {
      loans: Object.fromEntries(Object.values(ledger.state.loans).map(l => [l.id, {
        status: l.status, holder: l.holder, card: l.card, settledAt: l.settledAt,
        receipt: Object.values(ledger.state.receipts).find(r => r.kind === 'return' && r.loanId === l.id)?.number ?? null,
      }])),
      cards: Object.fromEntries(Object.values(ledger.state.cards).map(c => [c.id, {
        short: c.short, resolvedLot: c.resolvedLot, candidates: c.candidateLots,
        location: c.location, lendable: ledger.cardLendability(c.id).lendable,
        reasons: ledger.cardLendability(c.id).reasons, availableAt: ledger.cardLendability(c.id).availableAt,
      }])),
      slot: snapshot.slot,
      notices: ledger.state.notices.map(n => ({ id: n.id, lot: n.lot, status: n.status })),
      retrievals: ledger.state.retrievals.map(r => ({ id: r.id, kind: r.kind, target: r.targetId, channel: r.channel, status: r.status })),
      receipts: Object.values(ledger.state.receipts).map(r => ({ id: r.id, number: r.number, kind: r.kind, loanId: r.loanId, intakeId: r.intakeId })),
      eventsApplied: ledger.state.events.length,
    };

    const failed = checks.filter(c => !c.ok);
    const report = {
      ok: failed.length === 0,
      passed: checks.length - failed.length,
      failed: failed.length,
      checks,
      summary,
      tempDir,
    };
    if (options.writeReport !== false) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(join(tempDir, 'scenario-report.json'), JSON.stringify(report, null, 2));
    }
    return report;
  } finally {
    await Promise.allSettled([south?.stop(), north?.stop()]);
    if (!keep && options.tempDir == null) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const options = { keep: false, tempDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--keep') options.keep = true;
    else if (token === '--temp') options.tempDir = argv[++i] ?? null;
    else if (token.startsWith('--temp=')) options.tempDir = token.slice('--temp='.length);
  }
  const report = await runCanonicalScenario({ ...options, verbose: true });
  console.log('\n================ 演练结果 ================');
  for (const c of report.checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : '  -> ' + JSON.stringify(c.detail)}`);
  }
  console.log(`\n通过 ${report.passed}/${report.checks.length}；状态目录：${report.tempDir}`);
  console.log('\n最终借单：');
  console.log(JSON.stringify(report.summary.loans, null, 2));
  console.log('最终卡片：');
  console.log(JSON.stringify(report.summary.cards, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error('演练异常：', error);
    process.exitCode = 1;
  });
}
