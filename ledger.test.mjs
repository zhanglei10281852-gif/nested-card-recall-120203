// ledger.test.mjs —— 台账核心领域规则测试（不起网络、不启模拟器）。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ledger, LedgerError, createInitialState, matchReturnCandidates, readJson } from './ledger.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const caseData = await readJson(join(root, 'inputs/case.json'));
const consumer = await readJson(join(root, 'inputs/consumer.json'));

function row(kind, key, minute, payload, seq = 1) {
  return { seq, key, minute, kind, payload, boot: 1 };
}
function ingest(ledger, device, r, source) {
  return ledger.ingestRow(device, r, { source: source ?? (device === 'south' ? 'south-boxes' : 'north-returns') });
}

test('种子资料：四张卡、四笔借单、北库单格容量一', () => {
  const ledger = new Ledger({ caseData, consumer });
  assert.equal(Object.keys(ledger.state.cards).length, 4);
  assert.equal(Object.keys(ledger.state.loans).length, 4);
  assert.equal(ledger.state.slot.capacity, 1);
  assert.equal(ledger.state.paperRegistry['paper-L1'].loanId, 'L1');
});

test('短码+盒码+分钟推断候选并标注在位区间，边界分钟保留双侧', () => {
  const state = createInitialState(caseData, consumer);
  const r16 = matchReturnCandidates(state, { short: 'c7', boxShort: 'K', minute: 16 });
  assert.deepEqual(r16.map(c => c.loanId), ['L1', 'L2']);
  const l1 = r16.find(c => c.loanId === 'L1');
  const l2 = r16.find(c => c.loanId === 'L2');
  assert.equal(l1.rangeInScope, false); // E1 valid [0,10]
  assert.equal(l2.rangeInScope, true);  // E2 valid [10,80]

  const r17 = matchReturnCandidates(state, { short: 'c8', boxShort: 'J', minute: 17 });
  assert.deepEqual(r17.map(c => c.loanId), ['L3', 'L4']);
  assert.equal(r17.find(c => c.loanId === 'L3').rangeInScope, false); // legacy J [0,11]
  assert.equal(r17.find(c => c.loanId === 'L4').rangeInScope, true);  // new J [11,80]

  const boundary = matchReturnCandidates(state, { short: 'c7', boxShort: 'K', minute: 10 });
  assert.equal(boundary.every(c => c.rangeInScope === true), true); // 闭区间共享端点
});

test('撤回通知停用 X：A/D 为可能范围不可借，B/C 清晰', () => {
  const ledger = new Ledger({ caseData, consumer });
  ingest(ledger, 'south', row('lotRecall', 'withdraw', 15, { lot: 'X', source: 'quality-desk' }));
  assert.equal(ledger.state.lots.X.status, 'suspended');
  assert.equal(ledger.state.notices.filter(n => n.lot === 'X').length, 1);
  assert.equal(ledger.cardLendability('A').scope, 'possible');
  assert.equal(ledger.cardLendability('D').scope, 'possible');
  assert.equal(ledger.cardLendability('B').scope, 'clear');
  assert.equal(ledger.cardLendability('C').scope, 'clear');
  assert.equal(ledger.cardLendability('A').lendable, false);
  // 为 A（盒拆核对）与 L4/D（借方取回）都登记了取回请求
  assert.ok(ledger.state.retrievals.some(r => r.channel === 'south-split' && r.cardId === 'A'));
  assert.ok(ledger.state.retrievals.some(r => r.kind === 'holder-return' && r.loanId === 'L4'));
  // 重复撤回幂等
  ingest(ledger, 'south', row('lotRecall', 'withdraw', 15, { lot: 'X' }, 2));
  assert.equal(ledger.state.notices.filter(n => n.lot === 'X').length, 1);
});

test('晚到拆盒的排除型数据只收窄候选；显式 lot 才确认', () => {
  const ledger = new Ledger({ caseData, consumer });
  ingest(ledger, 'south', row('lotRecall', 'withdraw', 15, { lot: 'X' }));
  // A 的晚到拆盒只排除 Y（不带 lot 断言）→ 候选剩 X，归一为确认
  ingest(ledger, 'south', row('removedFromBox', 'r-exclude-a', 22,
    { card: 'A', container: 'E1', slot: 'red', excludeLots: ['Y'] }, 2));
  assert.deepEqual(ledger.state.cards.A.candidateLots, ['X']);
  assert.equal(ledger.state.cards.A.resolvedLot, 'X');
  assert.equal(ledger.cardLendability('A').scope, 'confirmed');

  // D 被晚到记录排除 X → 归属 Z，撤回范围解除（待核标记清除）
  ingest(ledger, 'south', row('removedFromBox', 'r-exclude-d', 22,
    { card: 'D', container: 'new-short-J', slot: 'west', ruledOut: ['X'] }, 3));
  assert.equal(ledger.state.cards.D.resolvedLot, 'Z');
  assert.equal(ledger.cardLendability('D').scope, 'clear');
  assert.equal(ledger.state.cards.D.pendingVerification, false);
});

test('事件驱动完整链路：front/hold/receive/release + 南库晚到更正，全部幂等', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-unit-'));
  try {
    const stateFile = join(dir, 'state.json');
    const ledger = await Ledger.open({ stateFile, caseData, consumer });

    ingest(ledger, 'south', row('lotRecall', 'withdraw', 15, { lot: 'X', source: 'quality-desk' }));
    ingest(ledger, 'north', row('returnPresented', 'front', 16,
      { short: 'c7', boxShort: 'K', at: 'north', paper: 'paper-L1' }));
    ingest(ledger, 'north', row('temporaryAcceptance', 'r-16-n', 16,
      { temporary: 'return-1', short: 'c7', proof: 'held16' }));
    ingest(ledger, 'north', row('returnPresented', 'dock2', 17, { short: 'c8', boxShort: 'J', at: 'north' }, 3));
    ingest(ledger, 'north', row('receivedForLoan', 'complete-1', 19,
      { loan: 'L1', card: 'A', proof: 'receipt-L1' }, 4));

    // L1 由纸单权威匹配 + 实收事件结清
    assert.equal(ledger.state.loans.L1.status, 'settled');
    assert.equal(ledger.state.receipts['return:L1'].fields.receipt, 'receipt-L1');
    assert.equal(ledger.state.receipts['return:L1'].intakeId, 'return-1');
    assert.equal(ledger.state.intakes['return-1'].receiptId, 'return:L1');
    assert.equal(ledger.state.slot.occupantId, 'return-1'); // 尚未现场退出

    ingest(ledger, 'south', row('removedFromBox', 'r-16-s', 22,
      { card: 'A', container: 'E1', slot: 'red', lot: 'X' }, 2));
    ingest(ledger, 'south', row('loanIdentity', 'c8-paper', 22,
      { loan: 'L3', card: 'C', borrower: 'Jia' }, 3));
    assert.equal(ledger.state.cards.A.resolvedLot, 'X');
    assert.equal(ledger.cardLendability('A').lendable, false);
    assert.equal(ledger.state.intakes['return-2'].identityProof.loanId, 'L3');

    ingest(ledger, 'north', row('temporaryReleased', 'clear-1', 25,
      { temporary: 'return-1', proof: 'exit25' }, 5));
    assert.equal(ledger.state.slot.occupantId, null);
    assert.equal(ledger.state.intakes['return-1'].status, 'released');
    assert.equal(ledger.state.cards.A.location.kind, 'quarantine');

    // 柜台认领 return-2 到 L3 并登记实收
    ledger.claimIntake('return-2', { loanId: 'L3', evidenceKey: 'c8-paper' });
    ledger.registerReceipt({ loanId: 'L3', intakeId: 'return-2', cardId: 'C', proof: 'receipt-L3', minute: 22 });
    assert.equal(ledger.state.loans.L3.status, 'settled');
    assert.equal(ledger.cardLendability('C').lendable, true);
    assert.equal(ledger.cardLendability('C').availableAt, 22);
    const loan5 = ledger.reissueCard('C', { borrower: 'Shen', loanId: 'L5', minute: 26 });
    assert.equal(loan5.id, 'L5');
    assert.throws(() => ledger.reissueCard('A', { borrower: 'Z' }), /CARD_NOT_LENDABLE|不可发借/);

    // 重放全部来件（同 key）不产生重复
    const eventCount = ledger.state.events.length;
    for (const [device, r, source] of [
      ['south', row('lotRecall', 'withdraw', 15, { lot: 'X' }), 'south-boxes'],
      ['north', row('returnPresented', 'front', 16, { short: 'c7', paper: 'paper-L1' }), 'north-returns'],
      ['north', row('temporaryAcceptance', 'r-16-n', 16, { temporary: 'return-1' }), 'north-returns'],
      ['north', row('receivedForLoan', 'complete-1', 19, { loan: 'L1', card: 'A', proof: 'receipt-L1' }), 'north-returns'],
      ['south', row('removedFromBox', 'r-16-s', 22, { card: 'A', lot: 'X' }), 'south-boxes'],
      ['south', row('loanIdentity', 'c8-paper', 22, { loan: 'L3', card: 'C' }), 'south-boxes'],
      ['north', row('temporaryReleased', 'clear-1', 25, { temporary: 'return-1' }), 'north-returns'],
    ]) {
      const r2 = ingest(ledger, device, r, source);
      assert.equal(r2.applied, false);
    }
    assert.equal(ledger.state.events.length, eventCount);
    assert.equal(ledger.state.loans.L1.returns.length, 1);
    assert.equal(Object.keys(ledger.state.intakes).length, 2);

    // 持久化恢复：新实例从同一状态文件读到全部业务事实
    await ledger.flush();
    const restored = await Ledger.open({ stateFile, caseData, consumer });
    assert.equal(restored.state.loans.L1.status, 'settled');
    assert.equal(restored.state.loans.L3.status, 'settled');
    assert.equal(restored.state.slot.occupantId, null);
    assert.equal(restored.state.seen['north-returns:front'] != null, true);
    assert.equal(restored.consumerReadback().some(r => r.loan === 'L1' && r.receipt === 'receipt-L1'), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('暂存容量：占用未释放时第二笔收件被拒；释放后可再收', () => {
  const ledger = new Ledger({ caseData, consumer });
  ledger.acceptIntake({ id: 'return-1', short: 'c7' });
  assert.equal(ledger.state.slot.occupantId, 'return-1');
  assert.throws(() => ledger.acceptIntake({ id: 'return-2', short: 'c8' }),
    (e) => e instanceof LedgerError && e.code === 'SLOT_BUSY');
  ledger.releaseIntake('return-1');
  ingest(ledger, 'north', row('temporaryReleased', 'clear', 25, { temporary: 'return-1', proof: 'x' }));
  assert.equal(ledger.state.slot.occupantId, null);
  const out = ledger.acceptIntake({ id: 'return-2', short: 'c8' });
  assert.equal(out.intake.id, 'return-2');
});

test('部分结清：多卡线借单先结一条为 partial，全部结清才 settled', () => {
  const ledger = new Ledger({ caseData, consumer });
  // 构造一张含两条卡线的借单 L9（模拟整盒多卡/分批归还）
  ledger.state.cards.E = {
    id: 'E', short: 'c9', candidateLots: ['Z'], resolvedLot: 'Z', lotEvidence: [],
    location: { kind: 'on-loan', loanId: 'L9' }, pendingVerification: false, quarantineHold: false,
    becameAvailableAt: null, history: [],
  };
  ledger.state.cards.F = {
    id: 'F', short: 'c9', candidateLots: ['Z'], resolvedLot: 'Z', lotEvidence: [],
    location: { kind: 'on-loan', loanId: 'L9' }, pendingVerification: false, quarantineHold: false,
    becameAvailableAt: null, history: [],
  };
  ledger.state.loans.L9 = {
    id: 'L9', box: 'E2', card: 'E', holder: 'Zhao', status: 'open',
    lines: [{ cardId: 'E', state: 'out', settlementId: null }, { cardId: 'F', state: 'out', settlementId: null }],
    claims: [], returns: [], settledAt: null, settlementKind: null,
  };
  const partial = ledger.partialSettle('L9', { cardIds: ['E'], proof: 'R9', minute: 30 });
  assert.equal(partial.loan.status, 'partial');
  assert.equal(ledger.state.loans.L9.lines[0].state, 'returned');
  assert.equal(ledger.state.loans.L9.lines[1].state, 'out');
  assert.ok(ledger.state.receipts['return:L9:E']);
  // 再结 F → 全额
  ledger.registerReceipt({ loanId: 'L9', cardId: 'F', proof: 'R9-F', minute: 31 });
  assert.equal(ledger.state.loans.L9.status, 'settled');
  assert.equal(ledger.state.loans.L9.settlementKind, 'full');
  assert.ok(ledger.state.receipts['return:L9:F']);
  const readback = ledger.consumerReadback().filter(r => r.loan === 'L9');
  assert.equal(readback.length, 2);
});

test('原借单查询接受旧字段：paper-L1 / 短码+借出人 / 歧义返回候选', () => {
  const ledger = new Ledger({ caseData, consumer });
  const byPaper = ledger.lookupLoan({ receipt: 'paper-L1' });
  assert.equal(byPaper.id, 'L1');
  const byBorrower = ledger.lookupLoan({ short: 'c8', borrower: 'Jia', minute: 22 });
  assert.equal(byBorrower.id, 'L3');
  const ambiguous = ledger.lookupLoan({ short: 'c8', minute: 17 });
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.candidates.map(c => c.id), ['L3', 'L4']);
  assert.throws(() => ledger.lookupLoan({}), (e) => e.code === 'BAD_QUERY');
  assert.throws(() => ledger.lookupLoan({ loan: 'NOPE' }), (e) => e.code === 'LOAN_NOT_FOUND');
});

test('待核卡与召回可能卡不得重新发借；错误码稳定', () => {
  const ledger = new Ledger({ caseData, consumer });
  // C 在 L3 外借 → CARD_ON_LOAN
  let code;
  try { ledger.reissueCard('C', { borrower: 'New' }); } catch (e) { code = e.code; }
  assert.equal(code, 'CARD_ON_LOAN');
  ingest(ledger, 'south', row('lotRecall', 'withdraw', 15, { lot: 'X' }));
  try { ledger.reissueCard('A', { borrower: 'New' }); } catch (e) { code = e.code; }
  // A 同时在 L1 外借，先命中 CARD_ON_LOAN
  assert.equal(code, 'CARD_ON_LOAN');
  const err = new LedgerError('X', 'y', 422);
  assert.equal(err.status, 422);
});

test('判明批次前即可接收真归还；撤回晚到时已收的可能批次卡转隔离且不可重借', () => {
  const ledger = new Ledger({ caseData, consumer });
  // 撤回通知尚未到达：柜台先凭纸单接收 return-1
  const acc = ledger.acceptIntake({ id: 'return-1', short: 'c7', boxShort: 'K', paper: 'paper-L1', minute: 16 });
  assert.equal(acc.receipt.number, 'return-1');
  ingest(ledger, 'north', row('temporaryAcceptance', 'r-16', 16,
    { temporary: 'return-1', short: 'c7', proof: 'held16' }));
  ledger.claimIntake('return-1', { loanId: 'L1' });
  ledger.registerReceipt({ loanId: 'L1', intakeId: 'return-1', cardId: 'A', proof: 'receipt-L1', minute: 19 });
  ingest(ledger, 'north', row('temporaryReleased', 'clear-1', 25,
    { temporary: 'return-1', proof: 'exit25' }));
  // 此时无撤回，A 已结清且离开暂存格
  assert.equal(ledger.state.loans.L1.status, 'settled');
  assert.equal(ledger.cardLendability('A').lendable, true);
  // 撤回通知晚到（时序倒置）：A 候选含 X → 立即隔离、不可重借
  ingest(ledger, 'south', row('lotRecall', 'withdraw-late', 26, { lot: 'X' }));
  const lb = ledger.cardLendability('A');
  assert.equal(lb.lendable, false);
  assert.ok(lb.reasons.some(r => r.startsWith('LOT_RECALL_POSSIBLE')));
  assert.equal(ledger.state.cards.A.location.kind, 'quarantine');
  assert.throws(() => ledger.reissueCard('A', { borrower: 'Q' }),
    (e) => e.code === 'CARD_NOT_LENDABLE');
});
