#!/usr/bin/env node
// ledger.mjs —— 纸卡层级标识的拆盒追溯与批次撤回台账（核心，零外部依赖）
//
// 职责：把两台现场读头（南库装盒站 south-boxes / 北库交件柜 north-returns）
// 送来的来件，落成实际的拆分、借取、暂存、归单、结清、撤回与重新发借。
//
// 归属推断原则（见 field-link.md / 用户需求）：
//   1. 盒外标 short（K/J）与卡面短码 short（c7/c8）都会被复用；
//   2. 标签名本身不是来源，必须结合盒实例 valid 在位区间与借单/插入记录；
//   3. 纸单/订单号/身份来件是更高优先级的核对证据，可证明落在“当前在位范围之外”的旧单；
//   4. 晚到的拆盒/更正只能收窄或确认当前可核对的归属，不能改写已结清事实；
//   5. 撤回批次下“可能在范围”的卡只可收回/隔离，不可重新发借；待核卡同样不可再借。

import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const LEDGER_VERSION = 1;

export class LedgerError extends Error {
  constructor(code, message, status = 409, extra = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export const err = (code, message, status = 409, extra) => {
  throw new LedgerError(code, message, status, extra);
};

/** 盒实例在位区间：闭区间 [from,to]（边界分钟两侧记录都保留为候选）。 */
export function inValidRange(minute, valid) {
  if (!Array.isArray(valid) || valid.length !== 2) return false;
  const [from, to] = valid;
  return Number.isFinite(minute) && Number.isFinite(from) && Number.isFinite(to)
    && minute >= from && minute <= to;
}

export async function readJson(file) {
  return JSON.parse(await readFile(resolve(file), 'utf8'));
}

/**
 * 依据短码 + 盒外标 + 营业分钟，给出全部候选借单，并标注每笔在当时是否处于
 * 盒实例在位区间。绝不在这里自动归单——歧义留给纸单/身份证据或柜台认领。
 */
export function matchReturnCandidates(state, hint = {}) {
  const { short = null, boxShort = null, minute = null } = hint;
  const caseData = state.case ?? {};
  const boxes = caseData.boxes ?? {};
  const cards = state.cards ?? {};
  const loans = state.loans ?? {};
  const out = [];
  for (const loan of Object.values(loans)) {
    const card = cards[loan.card];
    if (short && (!card || card.short !== short)) continue;
    const box = boxes[loan.box];
    if (boxShort && (!box || box.short !== boxShort)) continue;
    out.push({
      loanId: loan.id,
      cardId: loan.card,
      holder: loan.holder,
      boxId: loan.box,
      boxShort: box?.short ?? null,
      slot: box?.slot ?? null,
      boxValid: box?.valid ?? null,
      rangeInScope: box ? inValidRange(minute, box.valid) : null,
    });
  }
  return out;
}

/** 纸单注册表：沿用 consumer.json 的旧字段与 case.control 里的现场证明。 */
export function buildPaperRegistry(caseData, consumer = null) {
  const registry = {};
  const prior = consumer?.prior;
  if (prior?.receipt && prior?.loan) {
    registry[prior.receipt] = {
      paperId: prior.receipt,
      loanId: prior.loan,
      borrower: prior.borrower ?? null,
      short: prior.short ?? null,
      cardId: caseData.loans?.[prior.loan]?.card ?? null,
      availableAt: caseData.control?.orderProof?.availableAt ?? 0,
      source: 'consumer.prior',
    };
  }
  const proof = caseData.control?.orderProof;
  if (proof?.order) {
    // orderProof 描述 return-1 ↔ L1；纸单号由 north front 来件的 paper 字段给出。
    const paperId = prior?.loan === proof.order ? prior.receipt : `paper-${proof.order}`;
    registry[paperId] = {
      paperId,
      intakeId: proof.return ?? null,
      loanId: proof.order,
      borrower: proof.holder ?? null,
      cardId: proof.card ?? caseData.loans?.[proof.order]?.card ?? null,
      availableAt: proof.availableAt ?? 0,
      source: 'case.control.orderProof',
    };
  }
  return registry;
}

function cardScope(card, suspendedLots) {
  if (card.resolvedLot && suspendedLots.has(card.resolvedLot)) {
    return { scope: 'confirmed', lots: [card.resolvedLot] };
  }
  const possible = (card.candidateLots ?? []).filter(l => suspendedLots.has(l));
  if (!card.resolvedLot && possible.length) return { scope: 'possible', lots: possible };
  return { scope: 'clear', lots: [] };
}

/** 计算一张卡当前是否可重新发借，以及不可借原因 / 恢复可借的营业分钟。 */
export function evaluateCard(card, state, minute = null) {
  const suspended = new Set(
    Object.values(state.lots ?? {}).filter(l => l.status === 'suspended').map(l => l.id),
  );
  const { scope, lots } = cardScope(card, suspended);
  const openLine = Object.values(state.loans ?? {}).some(loan =>
    (loan.lines ?? []).some(line => line.cardId === card.id && line.state === 'out'));
  const reasons = [];
  if (openLine) reasons.push('CARD_ON_LOAN');
  if (card.location?.kind === 'temp') reasons.push('CARD_IN_TEMP_SLOT');
  if (card.pendingVerification) reasons.push('PENDING_VERIFICATION');
  if (scope === 'confirmed') reasons.push(`LOT_RECALLED_CONFIRMED:${lots.join('|')}`);
  if (scope === 'possible') reasons.push(`LOT_RECALL_POSSIBLE:${lots.join('|')}`);
  if (card.quarantineHold) reasons.push('QUARANTINE_HOLD');
  const lendable = reasons.length === 0;
  let availableAt = null;
  if (lendable) {
    availableAt = card.becameAvailableAt ?? minute ?? state.clock?.maxMinute ?? null;
  }
  return { lendable, reasons, scope, recallLots: lots, availableAt };
}

export function createInitialState(caseData, consumer = null) {
  const now = new Date().toISOString();
  const cards = {};
  for (const [id, data] of Object.entries(caseData.cards ?? {})) {
    const loanEntry = Object.entries(caseData.loans ?? {}).find(([, l]) => l.card === id);
    cards[id] = {
      id,
      short: data.short,
      candidateLots: [...(data.candidateLots ?? [])],
      resolvedLot: null,
      lotEvidence: [],
      location: loanEntry
        ? { kind: 'on-loan', loanId: loanEntry[0], site: null, since: null }
        : { kind: 'master', site: null },
      pendingVerification: false,
      quarantineHold: false,
      becameAvailableAt: null,
      history: [{ at: now, minute: null, action: 'seed', detail: '载入既有现场事实' }],
    };
  }
  const loans = {};
  for (const [id, data] of Object.entries(caseData.loans ?? {})) {
    loans[id] = {
      id,
      box: data.box,
      card: data.card,
      holder: data.holder,
      status: 'open', // open | matched | partial | settled
      lines: [{ cardId: data.card, state: 'out', settlementId: null }],
      paperUnavailableUntil: data.receiptUnavailableUntil ?? null,
      reissuedFrom: null,
      claims: [],
      returns: [],
      settledAt: null,
      settlementKind: null,
      createdAt: now,
    };
  }
  return {
    version: LEDGER_VERSION,
    createdAt: now,
    updatedAt: now,
    case: structuredClone(caseData),
    consumer: consumer ? structuredClone(consumer) : null,
    clock: { lastIngestMinute: null, maxMinute: null },
    paperRegistry: buildPaperRegistry(caseData, consumer),
    lots: {},
    notices: [],
    retrievals: [],
    cards,
    loans,
    intakes: {},
    receipts: {},
    identities: {},
    events: [],
    seen: {},
    commands: {}, // deviceName -> { commandId: record }
    devices: {}, // deviceName -> {url,source,role,wire,boot,tail,cursor,...}
    slot: { capacity: caseData.buffer?.capacity ?? 1, occupantId: null, conflict: null },
    seq: { intake: 0, notice: 0, retrieval: 0, event: 0 },
    audit: [],
  };
}

/** 原子 JSON 状态文件写入队列。 */
export class JsonStore {
  constructor(file) {
    this.file = file ? resolve(file) : null;
    this.chain = Promise.resolve();
  }

  async load() {
    if (!this.file) return null;
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  save(state) {
    if (!this.file) return Promise.resolve();
    const data = JSON.stringify(state, null, 2);
    this.chain = this.chain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file + '.writing', data, 'utf8');
      await rename(this.file + '.writing', this.file);
    });
    return this.chain;
  }

  flush() {
    return this.chain;
  }
}

const DEVICE_NAMES = ['south', 'north'];

export class Ledger {
  constructor(options = {}) {
    const { caseData = null, consumer = null, stateFile = null, state = null } = options;
    this.store = stateFile ? new JsonStore(stateFile) : null;
    if (state) {
      this.state = state;
    } else if (caseData) {
      this.state = createInitialState(caseData, consumer);
    } else {
      err('BAD_CONFIG', 'Ledger 需要 caseData 或已持久化 state', 500);
    }
    this._saveQueued = false;
  }

  /** 从状态文件恢复；文件不存在时用资料初始化。 */
  static async open({ stateFile, caseData = null, consumer = null }) {
    const store = new JsonStore(stateFile);
    const persisted = await store.load();
    if (persisted) {
      const ledger = new Ledger({ state: persisted, stateFile });
      // 资料文件是静态协议；补上新版本可能缺少的字段而不覆盖业务事实。
      ledger.state.case = caseData ? structuredClone(caseData) : ledger.state.case;
      ledger.state.consumer = consumer ? structuredClone(consumer) : ledger.state.consumer;
      ledger.state.paperRegistry = buildPaperRegistry(ledger.state.case, ledger.state.consumer);
      return ledger;
    }
    if (!caseData) err('BAD_CONFIG', '状态文件不存在且未提供 caseData', 500);
    const ledger = new Ledger({ caseData, consumer, stateFile });
    await ledger.flush();
    return ledger;
  }

  flush() {
    return this.store ? this.store.save(this.state) : Promise.resolve();
  }

  persist() {
    this.state.updatedAt = new Date().toISOString();
    if (this.store) this.store.save(this.state).catch(() => {});
  }

  audit(action, detail = {}) {
    this.state.audit.push({
      at: new Date().toISOString(),
      minute: this.state.clock.lastIngestMinute,
      action,
      detail,
    });
    if (this.state.audit.length > 2000) this.state.audit.splice(0, this.state.audit.length - 2000);
  }

  currentMinute(override = null) {
    if (Number.isFinite(override)) return override;
    return this.state.clock.maxMinute ?? this.state.clock.lastIngestMinute;
  }

  // ---------------------------------------------------------------- views

  snapshot() {
    const s = this.state;
    return {
      version: s.version,
      updatedAt: s.updatedAt,
      clock: s.clock,
      devices: structuredClone(s.devices),
      slot: structuredClone(s.slot),
      notices: structuredClone(s.notices),
      lots: structuredClone(s.lots),
      retrievals: structuredClone(s.retrievals),
      cards: Object.fromEntries(Object.values(s.cards).map(c => [c.id, {
        ...structuredClone(c),
        lendability: evaluateCard(c, s),
      }])),
      loans: structuredClone(s.loans),
      intakes: structuredClone(s.intakes),
      receipts: structuredClone(s.receipts),
      identities: structuredClone(s.identities),
      events: s.events.slice(-120).reverse(),
      audit: s.audit.slice(-80).reverse(),
    };
  }

  cardLendability(cardId, minute = null) {
    const card = this.state.cards[cardId];
    if (!card) err('NOT_FOUND', `没有卡片 ${cardId}`, 404);
    return evaluateCard(card, this.state, minute);
  }

  /** 原借单查询：接受 loan/order/orderNo、short/cardShort、receipt/paper、borrower/holder。 */
  lookupLoan(query = {}) {
    const q = query ?? {};
    const loanId = q.loan ?? q.order ?? q.orderNo ?? q.loanId ?? q.orderId ?? null;
    if (loanId) {
      const loan = this.state.loans[loanId];
      if (!loan) err('LOAN_NOT_FOUND', `没有借单 ${loanId}`, 404);
      return this.describeLoan(loan);
    }
    const paperId = q.receipt ?? q.paper ?? q.paperId ?? null;
    if (paperId) {
      const proof = this.state.paperRegistry[paperId];
      if (proof?.loanId && this.state.loans[proof.loanId]) return this.describeLoan(this.state.loans[proof.loanId]);
      // 可能是台账自己签发的归还凭条号（receipt-L1）或暂存收件号（return-1）。
      const ret = Object.values(this.state.receipts).find(r => r.number === paperId || r.id === paperId);
      if (ret?.loanId && this.state.loans[ret.loanId]) return this.describeLoan(this.state.loans[ret.loanId]);
      const intake = this.state.intakes[paperId];
      if (intake?.loanId && this.state.loans[intake.loanId]) return this.describeLoan(this.state.loans[intake.loanId]);
      err('PROOF_NOT_FOUND', `凭条 ${paperId} 查不到对应借单`, 404);
    }
    const short = q.short ?? q.cardShort ?? q.card ?? null;
    const borrower = q.borrower ?? q.holder ?? null;
    const boxShort = q.boxShort ?? q.box ?? null;
    if (short || borrower || boxShort) {
      const candidates = matchReturnCandidates(this.state, {
        short, boxShort, minute: q.minute ?? this.currentMinute(),
      }).filter(c => !borrower || c.holder === borrower);
      if (candidates.length === 1) return this.describeLoan(this.state.loans[candidates[0].loanId]);
      if (candidates.length === 0) err('LOAN_NOT_FOUND', '按短码/借出人/盒码没有匹配借单', 404);
      return { ambiguous: true, candidates: candidates.map(c => this.describeLoan(this.state.loans[c.loanId])) };
    }
    err('BAD_QUERY', '需要提供 loan/order、receipt/paper 或 short 等查询字段', 400);
  }

  describeLoan(loan) {
    const card = this.state.cards[loan.card];
    const intake = loan.returns
      .map(r => (r.intakeId ? this.state.intakes[r.intakeId] : null))
      .find(Boolean) ?? null;
    const receipt = Object.values(this.state.receipts).find(r => r.kind === 'return' && r.loanId === loan.id) ?? null;
    return {
      ...structuredClone(loan),
      cardShort: card?.short ?? null,
      cardLot: card ? { resolved: card.resolvedLot, candidates: card.candidateLots } : null,
      box: this.state.case.boxes?.[loan.box] ?? null,
      intake: intake ? structuredClone(intake) : null,
      receipt: receipt ? structuredClone(receipt) : null,
      lendability: card ? evaluateCard(card, this.state) : null,
    };
  }

  /** 下游“借用柜台归还凭条”契约的读回：字段固定 loan/borrower/short/receipt。 */
  consumerReadback() {
    return Object.values(this.state.receipts)
      .filter(r => r.kind === 'return' && r.fields)
      .map(r => ({ ...r.fields, intakeId: r.intakeId ?? null, paper: r.paper ?? null }));
  }

  // ------------------------------------------------------- device ingestion

  /**
   * 接收一台设备的一条归一化来件。
   * row: { seq, key, minute, kind, payload, boot? }
   * 幂等键：设备 source + 报告 key（面板重送=网络重发，不重复入账）。
   */
  ingestRow(deviceName, row, meta = {}) {
    const s = this.state;
    const source = meta.source ?? s.devices[deviceName]?.source ?? deviceName;
    const dedupeKey = `${source}:${row.key}`;
    const device = s.devices[deviceName] ??= { name: deviceName };
    if (meta.url) device.url = meta.url;
    if (meta.source) device.source = meta.source;
    if (meta.role) device.role = meta.role;
    if (meta.wire) device.wire = meta.wire;
    if (Number.isInteger(meta.boot)) device.boot = meta.boot;
    if (Number.isInteger(meta.tail)) device.tail = meta.tail;

    if (s.seen[dedupeKey]) {
      s.seen[dedupeKey].occurrences.push({
        at: new Date().toISOString(), boot: row.boot ?? meta.boot ?? null, seq: row.seq ?? null,
      });
      this.persist();
      return { applied: false, reason: 'duplicate-report-key', dedupeKey };
    }
    s.seen[dedupeKey] = {
      deviceName, source, key: row.key, firstBoot: row.boot ?? meta.boot ?? null,
      firstSeq: row.seq ?? null, minute: row.minute ?? null, occurrences: [],
    };

    s.seq.event += 1;
    const record = {
      ledgerSeq: s.seq.event,
      deviceName, source,
      boot: row.boot ?? meta.boot ?? null,
      seq: row.seq ?? null,
      key: row.key,
      minute: Number.isFinite(row.minute) ? row.minute : null,
      kind: row.kind,
      payload: structuredClone(row.payload ?? {}),
      appliedAt: new Date().toISOString(),
    };
    s.events.push(record);
    if (Number.isFinite(record.minute)) {
      s.clock.lastIngestMinute = record.minute;
      s.clock.maxMinute = Math.max(s.clock.maxMinute ?? record.minute, record.minute);
    }

    const handler = this.handlers[row.kind] ?? this.handleUnknown;
    const result = handler.call(this, record) ?? {};
    if (record.payload?.command && s.commands[deviceName]?.[record.payload.command]) {
      this.markCommandObserved(deviceName, record.payload.command, row.key);
    }
    this.audit('ingest', { device: deviceName, key: row.key, kind: row.kind, ...result });
    this.persist();
    return { applied: true, kind: row.kind, ...result };
  }

  /** 用 GET /commands 的设备侧记录对账命令阶段（重启后尤其重要）。 */
  reconcileCommand(deviceName, rec, source = null) {
    if (!rec?.id) return;
    const bucket = this.state.commands[deviceName] ??= {};
    const existing = bucket[rec.id] ?? { id: rec.id, verb: rec.verb, subject: rec.subject };
    const merged = {
      ...existing,
      verb: rec.verb ?? existing.verb,
      subject: rec.subject ?? existing.subject,
      phase: rec.phase ?? existing.phase,
      receipt: rec.receipt ?? existing.receipt ?? null,
      signature: rec.signature ?? existing.signature ?? null,
      deviceSource: source ?? this.state.devices[deviceName]?.source ?? existing.deviceSource ?? null,
      reconciledAt: new Date().toISOString(),
    };
    if (merged.phase === 'observed' && merged.receipt) {
      merged.observedKey = merged.receipt;
      this.linkObservedCommand(merged);
    }
    bucket[rec.id] = merged;
    this.persist();
  }

  markCommandObserved(deviceName, commandId, receiptKey) {
    const cmd = this.state.commands[deviceName]?.[commandId];
    if (!cmd) return;
    cmd.phase = 'observed';
    cmd.receipt = receiptKey;
    cmd.observedKey = receiptKey;
    this.linkObservedCommand(cmd);
  }

  linkObservedCommand(cmd) {
    // 命令与业务对象的关联在创建时写入 cmd.ref；观察到回证后推进对应单据。
    const ref = cmd.ref;
    if (!ref) return;
    if (ref.type === 'retrieval' && ref.id) {
      const r = this.state.retrievals.find(x => x.id === ref.id);
      if (r && (r.status === 'dispatched' || r.status === 'requested')) {
        r.status = 'observed';
        r.evidenceKey = cmd.observedKey ?? cmd.receipt ?? r.evidenceKey;
        r.updatedAt = new Date().toISOString();
        if (r.channel === 'south-split') r.status = 'done'; // removedFromBox 即拆分完成证据
      }
    }
  }

  // ------------------------------------------------------------- event handlers

  handlers = {
    lotRecall: (e) => this.handleLotRecall(e),
    returnPresented: (e) => this.handleReturnPresented(e),
    temporaryAcceptance: (e) => this.handleTemporaryAcceptance(e),
    receivedForLoan: (e) => this.handleReceivedForLoan(e),
    temporaryReleased: (e) => this.handleTemporaryReleased(e),
    removedFromBox: (e) => this.handleRemovedFromBox(e),
    loanIdentity: (e) => this.handleLoanIdentity(e),
    scan: (e) => {
      // scan 只证明显示，不产生任何归属/位置变化。
      return { displayOnly: true };
    },
  };

  handleUnknown(e) {
    return { unknownKind: true };
  }

  handleLotRecall(e) {
    const { lot, source = 'unknown-desk' } = e.payload;
    if (!lot) err('BAD_EVENT', 'lotRecall 缺少 lot', 422);
    const notice = this.issueRecall({
      lot, source, minute: e.minute, key: e.key,
      noticeId: `notice-${lot}-${e.minute ?? 'na'}`,
      silent: true,
    });
    return { noticeId: notice.id };
  }

  handleReturnPresented(e) {
    const p = e.payload;
    const id = p.temporary ?? this.nextIntakeId();
    const intake = this.ensureIntake(id, {
      short: p.short ?? null,
      boxShort: p.boxShort ?? null,
      paper: p.paper ?? null,
      minute: e.minute,
      deviceName: e.deviceName,
      sourceKey: e.key,
      kind: 'returnPresented',
    });
    intake.presentationMinute = e.minute;
    if (p.at) intake.siteHint = p.at;
    this.resolvePaperOnIntake(intake, e.minute);
    return { intakeId: intake.id, candidates: intake.candidates.map(c => c.loanId) };
  }

  handleTemporaryAcceptance(e) {
    const p = e.payload;
    if (!p.temporary) err('BAD_EVENT', 'temporaryAcceptance 缺少 temporary', 422);
    const intake = this.ensureIntake(p.temporary, {
      short: p.short ?? null, minute: e.minute, deviceName: e.deviceName, sourceKey: e.key,
    });
    intake.status = 'held';
    intake.holdProof = p.proof ?? null;
    intake.heldMinute = e.minute;
    intake.updatedAt = new Date().toISOString();
    intake.history.push({ minute: e.minute, action: 'temporaryAccepted', detail: p.proof ?? e.key });
    // 单格暂存位：只有一格；以事件为物理事实设置占用者。
    if (this.state.slot.occupantId && this.state.slot.occupantId !== intake.id) {
      this.state.slot.conflict = { occupant: this.state.slot.occupantId, incoming: intake.id, at: e.minute };
    }
    this.state.slot.occupantId = intake.id;
    // 独立收件凭条（即使尚未归单，借方也可凭此继续办理）。
    this.issueIntakeReceipt(intake);
    // 短码在匹配前不能确定具体卡片，只记录卡面短码与北库保管事实。
    return { intakeId: intake.id, slotOccupant: this.state.slot.occupantId };
  }

  handleReceivedForLoan(e) {
    const p = e.payload;
    if (!p.loan) err('BAD_EVENT', 'receivedForLoan 缺少 loan', 422);
    const loan = this.state.loans[p.loan];
    if (!loan) err('UNKNOWN_LOAN', `来件指向未知借单 ${p.loan}`, 422);
    const intake = this.findIntakeForLoan(loan.id, p.card ?? null)
      ?? (p.command ? this.findIntakeByCommand(e.deviceName, p.command) : null);
    const result = this.recordLoanReturn({
      loanId: loan.id,
      cardId: p.card ?? loan.card,
      intakeId: intake?.id ?? null,
      proof: p.proof ?? `receipt-${loan.id}`,
      minute: e.minute,
      source: `device:${e.deviceName}:${e.key}`,
      eventKey: e.key,
    });
    if (intake) {
      intake.status = 'settled';
      intake.settleProof = p.proof ?? intake.settleProof;
    }
    return { loanId: loan.id, settled: loan.status, receiptId: result.receipt.id };
  }

  handleTemporaryReleased(e) {
    const p = e.payload;
    const intake = this.state.intakes[p.temporary];
    if (!intake) {
      // 释放先于（未被本台账观察到的）受理：仍登记一条释放事实。
      const ghost = this.ensureIntake(p.temporary, { minute: e.minute, deviceName: e.deviceName, sourceKey: e.key });
      ghost.status = 'released';
      return { intakeId: ghost.id, ghost: true };
    }
    intake.status = 'released';
    intake.releaseProof = p.proof ?? null;
    intake.releasedMinute = e.minute;
    intake.updatedAt = new Date().toISOString();
    intake.history.push({ minute: e.minute, action: 'temporaryReleased', detail: p.proof ?? e.key });
    if (this.state.slot.occupantId === intake.id) this.state.slot.occupantId = null;
    this.state.slot.conflict = null;
    if (intake.cardId) {
      const card = this.state.cards[intake.cardId];
      if (card && card.location?.kind === 'temp') {
        card.location = {
          kind: card.quarantineHold || this.cardScopeNow(card) !== 'clear' ? 'quarantine' : 'counter',
          site: 'north', intakeId: intake.id, since: e.minute,
        };
      }
    }
    return { intakeId: intake.id, slotOccupant: this.state.slot.occupantId };
  }

  handleRemovedFromBox(e) {
    const p = e.payload;
    const card = this.state.cards[p.card];
    if (!card) err('UNKNOWN_CARD', `拆盒来件指向未知卡片 ${p.card}`, 422);
    const box = p.container ? this.state.case.boxes?.[p.container] : null;
    const evidence = {
      key: e.key, minute: e.minute, kind: 'removedFromBox',
      container: p.container ?? null, slot: p.slot ?? null, lot: p.lot ?? null,
      boxShort: box?.short ?? null, slotMatches: box ? box.slot === p.slot : null,
      command: p.command ?? null,
    };
    card.lotEvidence.push(evidence);
    card.history.push({ minute: e.minute, action: 'removedFromBox', detail: `${p.container}/${p.slot}/${p.lot ?? '?'}` });
    // 晚到拆盒数据：显式 lot 是强归属；excludeLots/ruledOut 只收窄候选。
    if (p.lot && (!card.resolvedLot || card.resolvedLot === p.lot)) {
      if (!card.candidateLots.includes(p.lot) && !card.resolvedLot) {
        // 资料候选之外的更正：保留为更正证据，但不静默改写候选集合。
        card.candidateLots = [...new Set([...card.candidateLots, p.lot])];
      }
      card.resolvedLot = p.lot;
    }
    if (Array.isArray(p.excludeLots)) {
      card.candidateLots = card.candidateLots.filter(l => !p.excludeLots.includes(l));
      if (card.candidateLots.length === 1) card.resolvedLot = card.candidateLots[0];
    }
    if (Array.isArray(p.ruledOut)) {
      card.candidateLots = card.candidateLots.filter(l => !p.ruledOut.includes(l));
      if (card.candidateLots.length === 1) card.resolvedLot = card.candidateLots[0];
    }
    // 晚到证据把候选收窄到撤回范围之外时，待核标记解除；仍在范围内则保持隔离待核。
    if (this.cardScopeNow(card) === 'clear') card.pendingVerification = false;
    this.refreshCardAfterEvidence(card.id, e.minute);
    // 推进对应拆分取回单。
    const retrieval = this.state.retrievals.find(r => r.commandId === p.command ||
      (r.channel === 'south-split' && r.cardId === p.card && ['requested', 'dispatched'].includes(r.status)));
    if (retrieval) {
      retrieval.status = 'done';
      retrieval.evidenceKey = e.key;
      retrieval.updatedAt = new Date().toISOString();
    }
    return { cardId: card.id, resolvedLot: card.resolvedLot, candidates: card.candidateLots };
  }

  handleLoanIdentity(e) {
    const p = e.payload;
    if (!p.loan || !p.card) err('BAD_EVENT', 'loanIdentity 需要 loan 与 card', 422);
    this.state.identities[p.loan] = {
      loanId: p.loan, cardId: p.card, borrower: p.borrower ?? null,
      key: e.key, minute: e.minute, sourceDevice: e.deviceName,
      receivedAt: new Date().toISOString(),
    };
    const loan = this.state.loans[p.loan];
    if (loan) {
      loan.identityProof = { key: e.key, minute: e.minute, cardId: p.card, borrower: p.borrower ?? null };
      if (loan.holder && p.borrower && loan.holder !== p.borrower) {
        loan.identityConflict = { seedHolder: loan.holder, reportedBorrower: p.borrower, at: e.minute };
      }
    }
    // 把身份更正关联到同短码、候选包含该单的未结来件（本例 return-2 ↔ L3）。
    for (const intake of Object.values(this.state.intakes)) {
      if (['settled', 'released'].includes(intake.status)) continue;
      const matchesShort = !p.card || this.state.cards[p.card]?.short === intake.short;
      const inCandidates = intake.candidates.some(c => c.loanId === p.loan);
      if (matchesShort && inCandidates) {
        intake.identityProof = { loanId: p.loan, cardId: p.card, borrower: p.borrower ?? null, key: e.key, minute: e.minute };
        intake.authoritativeLoanId = p.loan;
        intake.history.push({ minute: e.minute, action: 'loanIdentity', detail: `${p.loan}/${p.card}` });
      }
    }
    return { loanId: p.loan, linkedIntakes: Object.values(this.state.intakes).filter(i => i.identityProof?.loanId === p.loan).map(i => i.id) };
  }

  cardScopeNow(card) {
    const suspended = new Set(Object.values(this.state.lots).filter(l => l.status === 'suspended').map(l => l.id));
    return cardScope(card, suspended).scope;
  }

  refreshCardAfterEvidence(cardId, minute) {
    const card = this.state.cards[cardId];
    if (!card) return;
    const evaluation = evaluateCard(card, this.state, minute);
    card.lendable = evaluation.lendable;
    card.lendabilityReasons = evaluation.reasons;
    if (evaluation.lendable && card.becameAvailableAt == null) card.becameAvailableAt = minute ?? this.currentMinute();
    if (!evaluation.lendable) card.becameAvailableAt = null;
    if (evaluation.scope !== 'clear' && !card.location?.kind?.startsWith('on-loan')) {
      card.status = 'quarantine';
    } else if (card.location?.kind === 'temp') {
      card.status = 'temp';
    } else if (evaluation.lendable) {
      card.status = 'stock';
    }
  }

  // ------------------------------------------------------------- helpers

  nextIntakeId() {
    this.state.seq.intake += 1;
    return `return-${this.state.seq.intake}`;
  }

  ensureIntake(id, init = {}) {
    let intake = this.state.intakes[id];
    if (!intake) {
      const now = new Date().toISOString();
      intake = {
        id,
        status: 'presented',
        short: init.short ?? null,
        boxShort: init.boxShort ?? null,
        paper: init.paper ?? null,
        siteHint: null,
        sourceDevice: init.deviceName ?? null,
        sourceKey: init.sourceKey ?? null,
        presentationMinute: init.minute ?? null,
        candidates: [],
        authoritativeLoanId: null,
        paperProof: null,
        identityProof: null,
        cardId: null,
        loanId: null,
        receiptId: null,
        holdProof: null,
        heldMinute: null,
        releaseProof: null,
        releasedMinute: null,
        settleProof: null,
        createdAt: now,
        updatedAt: now,
        history: [{ at: now, minute: init.minute ?? null, action: 'intake-opened', detail: init.sourceKey ?? 'clerk' }],
      };
      this.state.intakes[id] = intake;
      const m = /^return-(\d+)$/.exec(id);
      if (m) this.state.seq.intake = Math.max(this.state.seq.intake, Number(m[1]));
    }
    if (init.short && !intake.short) intake.short = init.short;
    if (init.boxShort && !intake.boxShort) intake.boxShort = init.boxShort;
    if (init.paper && !intake.paper) intake.paper = init.paper;
    if (init.minute && intake.presentationMinute == null) intake.presentationMinute = init.minute;
    intake.candidates = matchReturnCandidates(this.state, {
      short: intake.short, boxShort: intake.boxShort, minute: intake.presentationMinute,
    });
    return intake;
  }

  resolvePaperOnIntake(intake, minute) {
    if (!intake.paper) return null;
    const proof = this.state.paperRegistry[intake.paper];
    if (!proof) {
      intake.paperProof = { paperId: intake.paper, verified: false, reason: 'UNKNOWN_PAPER' };
      return null;
    }
    const available = proof.availableAt == null || minute == null || minute >= proof.availableAt;
    intake.paperProof = { ...proof, verified: available, checkedAtMinute: minute };
    if (available && proof.loanId && this.state.loans[proof.loanId]) {
      intake.authoritativeLoanId = proof.loanId;
    }
    return intake.paperProof;
  }

  issueIntakeReceipt(intake) {
    const receiptId = `intake:${intake.id}`;
    if (this.state.receipts[receiptId]) return this.state.receipts[receiptId];
    const receipt = {
      id: receiptId,
      number: intake.id, // 独立收件号
      kind: 'intake',
      intakeId: intake.id,
      loanId: null,
      borrower: null,
      short: intake.short,
      minute: intake.heldMinute ?? intake.presentationMinute,
      status: 'pending-match',
      note: '暂存收件凭条：归单前凭此号继续办理；原借还义务匹配结清后才消灭。',
      issuedAt: new Date().toISOString(),
    };
    this.state.receipts[receiptId] = receipt;
    intake.receiptId = receiptId;
    return receipt;
  }

  findIntakeForLoan(loanId, cardId = null) {
    const linked = Object.values(this.state.intakes)
      .filter(i => i.loanId === loanId || i.authoritativeLoanId === loanId)
      .sort((a, b) => (b.heldMinute ?? b.presentationMinute ?? 0) - (a.heldMinute ?? a.presentationMinute ?? 0));
    if (linked.length) return linked[0];
    return Object.values(this.state.intakes).find(i =>
      ['held', 'presented', 'claimed'].includes(i.status)
      && i.candidates.some(c => c.loanId === loanId)
      && (!cardId || this.state.cards[cardId]?.short === i.short));
  }

  findIntakeByCommand(deviceName, commandId) {
    const cmd = this.state.commands[deviceName]?.[commandId];
    const refId = cmd?.ref?.id;
    if (cmd?.ref?.type === 'intake' && refId) return this.state.intakes[refId] ?? null;
    return null;
  }

  registerCommandRequest(deviceName, spec, ref = null) {
    const bucket = this.state.commands[deviceName] ??= {};
    const existing = bucket[spec.id];
    const record = existing ?? {
      id: spec.id, verb: spec.verb, subject: spec.subject,
      phase: 'planned', receipt: null, ref: ref ?? spec.ref ?? null,
      createdAt: new Date().toISOString(),
    };
    record.verb = spec.verb;
    record.subject = spec.subject;
    if (ref) record.ref = ref;
    if (!existing) bucket[spec.id] = record;
    return record;
  }

  pendingCommands() {
    const out = [];
    for (const [deviceName, bucket] of Object.entries(this.state.commands)) {
      for (const cmd of Object.values(bucket)) {
        if (cmd.phase === 'planned' || cmd.phase === 'error') {
          out.push({ device: deviceName, id: cmd.id, verb: cmd.verb, subject: cmd.subject, ref: cmd.ref ?? null });
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------- business ops

  /** 发出批次停用（撤回通知）。幂等：同一 lot 的有效通知只建一次。 */
  issueRecall({ lot, source = 'quality-desk', minute = null, key = null, noticeId = null, silent = false } = {}) {
    if (!lot || typeof lot !== 'string') err('BAD_REQUEST', 'lot 不能为空', 400);
    const atMinute = this.currentMinute(minute);
    const existing = this.state.notices.find(n => n.lot === lot && n.status === 'active');
    if (existing) return existing;
    this.state.seq.notice += 1;
    const notice = {
      id: noticeId ?? `notice-${lot}-${atMinute ?? this.state.seq.notice}`,
      lot, source, minute: atMinute, key,
      status: 'active',
      createdAt: new Date().toISOString(),
      liftedAt: null,
    };
    this.state.notices.push(notice);
    this.state.lots[lot] = { id: lot, status: 'suspended', noticeId: notice.id, source, minute: atMinute };
    this.audit('recall-issued', { lot, noticeId: notice.id, source });

    // 按当前可核对的批次归属生成取回请求：确认/可能在范围的卡都要收回，不可发借。
    const suspended = new Set([lot]);
    for (const card of Object.values(this.state.cards)) {
      const { scope } = cardScope(card, suspended);
      if (scope === 'clear') continue;
      const openLoan = Object.values(this.state.loans).find(loan =>
        (loan.lines ?? []).some(l => l.cardId === card.id && l.state === 'out'));
      if (openLoan) {
        this.createRetrieval({
          kind: 'holder-return', targetType: 'loan', targetId: openLoan.id,
          loanId: openLoan.id, cardId: card.id, lot, scope,
          holder: openLoan.holder, reason: `批次 ${lot} 撤回（${scope === 'confirmed' ? '已确认' : '候选'}归属）`,
          channel: 'holder', minute: atMinute,
        });
      }
      // 南库装盒站持有盒实例/拆盒记录：对卡片发 split 取回/核对请求（若资料里有对应盒）。
      const seedLoan = Object.values(this.state.loans).find(l => l.card === card.id);
      const box = seedLoan ? this.state.case.boxes?.[seedLoan.box] : null;
      if (box && this.state.devices.south?.source !== undefined || box) {
        // 仅当南库设备已接入或本台账标准双设备布局时登记南库命令；命令在 dispatch 阶段发出。
        this.createRetrieval({
          kind: 'box-split', targetType: 'card', targetId: card.id,
          cardId: card.id, loanId: seedLoan?.id ?? null, lot, scope,
          container: seedLoan?.box ?? null, slot: box?.slot ?? null,
          reason: `向南库旧读头请求 ${card.id} 的拆盒/装盒核对`,
          channel: 'south-split', device: 'south',
          verb: 'split', subject: card.id, commandId: `split-${card.id}`,
          minute: atMinute,
        });
      }
      card.pendingVerification = true;
      if (scope !== 'clear') {
        card.quarantineHold = true;
        // 撤回晚到、卡已在回收/库存位的，立即转入召回隔离；仍在暂存格的等释放时转隔离。
        if (card.location?.kind === 'counter' || card.location?.kind === 'stock') {
          card.location = { ...card.location, kind: 'quarantine', since: atMinute };
        }
      }
      this.refreshCardAfterEvidence(card.id, atMinute);
    }
    if (!silent) this.persist();
    return notice;
  }

  liftRecall(lot, { minute = null } = {}) {
    const notice = this.state.notices.find(n => n.lot === lot && n.status === 'active');
    if (!notice) err('NOT_FOUND', `没有生效中的 ${lot} 撤回通知`, 404);
    notice.status = 'lifted';
    notice.liftedAt = new Date().toISOString();
    this.state.lots[lot].status = 'lifted';
    for (const card of Object.values(this.state.cards)) this.refreshCardAfterEvidence(card.id, this.currentMinute(minute));
    this.audit('recall-lifted', { lot });
    this.persist();
    return notice;
  }

  createRetrieval(input) {
    const {
      kind = 'card-retrieval', targetType = 'card', targetId,
      loanId = null, cardId = null, lot = null, scope = null, holder = null,
      reason = '', channel = 'manual', device = null, verb = null, subject = null,
      commandId = null, minute = null,
    } = input;
    const dedupeKey = `${kind}:${targetType}:${targetId ?? cardId ?? loanId}:${lot ?? ''}`;
    const existing = this.state.retrievals.find(r => r.dedupeKey === dedupeKey
      && ['requested', 'dispatched', 'observed'].includes(r.status));
    if (existing) return existing;
    this.state.seq.retrieval += 1;
    const id = `ret-${this.state.seq.retrieval}-${(targetId ?? cardId ?? loanId ?? 'x')}`;
    const retrieval = {
      id, dedupeKey, kind, targetType, targetId: targetId ?? cardId ?? loanId,
      loanId, cardId, lot, scope, holder, reason, channel, device,
      verb, subject, commandId, status: 'requested', evidenceKey: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    this.state.retrievals.push(retrieval);
    if (device && verb && subject) {
      this.registerCommandRequest(device, { id: commandId ?? `${verb}-${subject}`, verb, subject },
        { type: 'retrieval', id });
      retrieval.commandId = commandId ?? `${verb}-${subject}`;
    }
    this.audit('retrieval-created', { id, kind, target: retrieval.targetId, channel });
    this.persist();
    return retrieval;
  }

  /** 柜台收件：把来件卡接进唯一暂存格，签发独立收件凭条，并登记 hold 设备命令。 */
  acceptIntake(input = {}) {
    const {
      id = null, short = null, boxShort = null, paper = null, minute = null,
      sourceKey = 'clerk',
    } = input;
    const atMinute = this.currentMinute(minute);
    const intakeId = id ?? this.nextIntakeId();
    const intake = this.ensureIntake(intakeId, { short, boxShort, paper, minute: atMinute, sourceKey });
    this.resolvePaperOnIntake(intake, atMinute);
    if (this.state.slot.occupantId && this.state.slot.occupantId !== intakeId
      && this.state.intakes[this.state.slot.occupantId]?.status !== 'released') {
      err('SLOT_BUSY', `暂存位（容量 ${this.state.slot.capacity}）正被 ${this.state.slot.occupantId} 占用，须现场退出释放后才能再收件`,
        409, { occupantId: this.state.slot.occupantId, capacity: this.state.slot.capacity });
    }
    if (['held', 'settled'].includes(intake.status) && intake.holdProof) {
      return { intake, receipt: this.state.receipts[`intake:${intakeId}`], command: this.state.commands.north?.[`hold-${intakeId}`] ?? null, idempotent: true };
    }
    intake.status = 'holding';
    intake.updatedAt = new Date().toISOString();
    intake.history.push({ minute: atMinute, action: 'clerk-accepted', detail: '柜台签实收，入暂存格' });
    this.issueIntakeReceipt(intake);
    this.state.slot.occupantId = intakeId;
    const command = this.registerCommandRequest('north', {
      id: `hold-${intakeId}`, verb: 'hold', subject: intakeId,
    }, { type: 'intake', id: intakeId });
    this.audit('intake-accepted', { intakeId, short: intake.short, receiptNo: intakeId });
    this.persist();
    return { intake, receipt: this.state.receipts[`intake:${intakeId}`], command };
  }

  /** 认领暂存卡：用纸单/订单号/身份证据把暂存来件归到原借单（不立即结清）。 */
  claimIntake(intakeId, claim = {}) {
    const intake = this.state.intakes[intakeId];
    if (!intake) err('INTAKE_NOT_FOUND', `没有暂存收件 ${intakeId}`, 404);
    if (intake.status === 'released') err('INTAKE_RELEASED', `${intakeId} 已现场退出释放，不能再认领`, 409);
    const query = {
      loan: claim.loanId ?? claim.loan ?? claim.order ?? null,
      receipt: claim.paper ?? claim.receipt ?? null,
      short: claim.short ?? intake.short,
      borrower: claim.borrower ?? null,
      boxShort: claim.boxShort ?? intake.boxShort,
      minute: this.currentMinute(claim.minute),
    };
    let loan = null;
    if (claim.loanId || claim.loan || claim.order) {
      loan = this.state.loans[query.loan] ?? err('LOAN_NOT_FOUND', `借单 ${query.loan} 不存在`, 404);
    } else if (claim.paper || claim.receipt) {
      const described = this.lookupLoan({ receipt: query.receipt, minute: query.minute });
      if (described.ambiguous) err('AMBIGUOUS_MATCH', '凭条对应多笔借单，需指定 loanId', 409, { candidates: described.candidates });
      loan = this.state.loans[described.id];
    } else if (intake.authoritativeLoanId && this.state.loans[intake.authoritativeLoanId]) {
      loan = this.state.loans[intake.authoritativeLoanId];
    } else {
      const described = this.lookupLoan({ short: query.short, boxShort: query.boxShort, borrower: query.borrower, minute: query.minute });
      if (described.ambiguous) {
        err('AMBIGUOUS_MATCH', '短码/盒码对应多笔未结借单，须凭纸单或订单号认领', 409,
          { candidates: described.candidates.map(c => ({ loanId: c.id, holder: c.holder })) });
      }
      loan = this.state.loans[described.id];
    }
    if (!loan) err('MATCH_FAILED', '无法把暂存卡归到原借单', 409);
    // 重复认领同一借单：幂等返回，不重复写认领记录。
    if (intake.status === 'claimed' && intake.loanId === loan.id) {
      return { intake: structuredClone(intake), loan: this.describeLoan(loan), idempotent: true };
    }
    // 身份/纸单与借单卡片一致性核对（证据冲突不静默覆盖）。
    const claimedCard = claim.cardId ?? loan.card;
    const card = this.state.cards[claimedCard];
    if (card && intake.short && card.short !== intake.short) {
      err('CARD_SHORT_MISMATCH', `来件短码 ${intake.short} 与借单 ${loan.id} 的卡 ${claimedCard} 短码 ${card.short} 不一致`, 422);
    }
    intake.loanId = loan.id;
    intake.cardId = claimedCard;
    intake.authoritativeLoanId = loan.id;
    intake.status = 'claimed';
    intake.claimedAt = new Date().toISOString();
    intake.claimEvidence = {
      by: claim.by ?? 'clerk',
      evidenceKey: claim.evidenceKey ?? intake.identityProof?.key ?? intake.paperProof?.paperId ?? null,
      minute: this.currentMinute(claim.minute),
    };
    loan.claims.push({ intakeId, cardId: claimedCard, minute: intake.claimEvidence.minute, evidenceKey: intake.claimEvidence.evidenceKey });
    if (loan.status === 'open') loan.status = 'matched';
    intake.history.push({ minute: intake.claimEvidence.minute, action: 'claimed', detail: `${loan.id}/${claimedCard}` });
    this.audit('intake-claimed', { intakeId, loanId: loan.id, cardId: claimedCard });
    this.persist();
    return { intake: structuredClone(intake), loan: this.describeLoan(loan) };
  }

  /**
   * 登记实收（柜台实际收到归还卡）。幂等：同一借单同一卡线只结清一次。
   * 全部卡线归还 → settled（全额结清）；部分卡线 → partial（部分结清）。
   */
  registerReceipt(input = {}) {
    const {
      loanId, intakeId = null, cardId = null, proof = null, minute = null,
      source = 'clerk', returns: returnsInput = null,
    } = input;
    const loan = this.state.loans[loanId] ?? err('LOAN_NOT_FOUND', `没有借单 ${loanId}`, 404);
    const atMinute = this.currentMinute(minute);
    const lines = returnsInput ?? [{ cardId: cardId ?? loan.card, intakeId, proof }];
    let lastResult = null;
    for (const line of lines) {
      const targetCard = line.cardId ?? loan.card;
      lastResult = this.recordLoanReturn({
        loanId, cardId: targetCard,
        intakeId: line.intakeId ?? intakeId ?? null,
        proof: line.proof ?? proof ?? `receipt-${loanId}`,
        minute: atMinute, source,
      });
    }
    // 登记实收同时登记北库 receive 设备命令（供暂存柜/读头回证）。
    const command = this.registerCommandRequest('north', {
      id: `receive-${loanId}`, verb: 'receive', subject: loanId,
    }, { type: 'loan', id: loanId });
    this.persist();
    return { ...lastResult, loan: this.describeLoan(loan), command };
  }

  recordLoanReturn({ loanId, cardId, intakeId = null, proof, minute, source = 'clerk', eventKey = null }) {
    const s = this.state;
    const loan = s.loans[loanId];
    if (!loan) err('LOAN_NOT_FOUND', `没有借单 ${loanId}`, 404);
    const line = loan.lines.find(l => l.cardId === cardId) ?? loan.lines[0];
    const receiptNumber = proof ?? `receipt-${loanId}`;
    const existingReceipt = Object.values(s.receipts).find(r => r.kind === 'return' && r.loanId === loanId && r.number === receiptNumber);
    if (line.state === 'returned' && existingReceipt) {
      return { receipt: structuredClone(existingReceipt), idempotent: true };
    }
    line.state = 'returned';
    line.returnedAt = minute;
    // 单笔卡线的借单沿用稳定凭条 id（return:L1）；多卡线借单按卡线分别出凭条。
    const receiptId = loan.lines.length === 1 ? `return:${loanId}` : `return:${loanId}:${line.cardId}`;
    line.settlementId = receiptId;

    loan.returns.push({
      cardId: line.cardId, intakeId, proof: receiptNumber, minute, source, eventKey,
    });
    const allReturned = loan.lines.every(l => l.state === 'returned');
    loan.status = allReturned ? 'settled' : 'partial';
    loan.settlementKind = allReturned ? 'full' : 'partial';
    if (allReturned) loan.settledAt = minute;

    const card = s.cards[line.cardId];
    const receipt = {
      id: receiptId,
      number: receiptNumber,
      kind: 'return',
      loanId,
      borrower: loan.holder,
      short: card?.short ?? null,
      cardId: line.cardId,
      intakeId,
      paper: intakeId ? (s.intakes[intakeId]?.paper ?? null) : null,
      minute,
      proof: receiptNumber,
      source,
      eventKey,
      fields: { loan: loanId, borrower: loan.holder, short: card?.short ?? null, receipt: receiptNumber },
      issuedAt: new Date().toISOString(),
    };
    s.receipts[receiptId] = receipt;

    if (intakeId && s.intakes[intakeId]) {
      const intake = s.intakes[intakeId];
      intake.loanId = loanId;
      intake.cardId = line.cardId;
      intake.receiptId = receiptId;
      intake.status = 'settled';
      intake.settleProof = receiptNumber;
      intake.updatedAt = new Date().toISOString();
      intake.history.push({ minute, action: 'settled', detail: `${loanId} ${receiptNumber}` });
      if (card) {
        // 只有真正进过单格暂存柜（有 temporaryAcceptance 回证）的卡才标 temp；
        // 仅在柜台/ dock 签实收的卡落在柜台回收位，不占用那一格。
        card.location = intake.holdProof
          ? { kind: 'temp', site: 'north', intakeId, since: minute }
          : { kind: 'counter', site: 'north', intakeId, since: minute };
      }
    } else if (card) {
      card.location = { kind: 'counter', site: 'north', since: minute };
    }
    if (card) {
      card.pendingVerification = false;
      this.refreshCardAfterEvidence(line.cardId, minute);
      if (this.cardScopeNow(card) !== 'clear') card.quarantineHold = true;
      this.refreshCardAfterEvidence(line.cardId, minute);
    }
    this.audit('loan-returned', { loanId, cardId: line.cardId, intakeId, receipt: receiptNumber, kind: loan.settlementKind });
    return { receipt: structuredClone(receipt), loanStatus: loan.status };
  }

  /** 部分结清的显式入口：只结给定卡线，其余卡线保持未结。 */
  partialSettle(loanId, { cardIds = [], intakeId = null, proof = null, minute = null } = {}) {
    const loan = this.state.loans[loanId] ?? err('LOAN_NOT_FOUND', `没有借单 ${loanId}`, 404);
    const ids = cardIds.length ? cardIds : [loan.card];
    const returns = ids.map(cardId => ({ cardId, intakeId, proof: proof ? `${proof}-${cardId}` : null }));
    const result = this.registerReceipt({ loanId, intakeId, proof, minute, returns, source: 'clerk:partial' });
    if (loan.status !== 'partial') {
      // 传入的卡线恰好覆盖全部时即为全额；保留语义由状态如实表达。
    }
    this.audit('partial-settle', { loanId, cardIds: ids, status: loan.status });
    this.persist();
    return result;
  }

  /** 现场退出，释放单格暂存位（登记 release 命令；物理释放以 temporaryReleased 来件为准）。 */
  releaseIntake(intakeId, { proof = null, minute = null } = {}) {
    const intake = this.state.intakes[intakeId];
    if (!intake) err('INTAKE_NOT_FOUND', `没有暂存收件 ${intakeId}`, 404);
    if (intake.status === 'released') return { intake, idempotent: true };
    const atMinute = this.currentMinute(minute);
    intake.status = 'releasing';
    intake.releaseRequestedAt = atMinute;
    const command = this.registerCommandRequest('north', {
      id: `release-${intakeId}`, verb: 'release', subject: intakeId,
    }, { type: 'intake', id: intakeId });
    this.audit('release-requested', { intakeId, proof });
    this.persist();
    return { intake: structuredClone(intake), command };
  }

  /** 借取登记（柜台新借）。 */
  createLoan({ loanId = null, cardId, holder, boxId = null, minute = null, reissuedFrom = null } = {}) {
    const card = this.state.cards[cardId] ?? err('CARD_NOT_FOUND', `没有卡片 ${cardId}`, 404);
    if (!holder || typeof holder !== 'string') err('BAD_REQUEST', '借出人 holder 不能为空', 400);
    const evaluation = evaluateCard(card, this.state, this.currentMinute(minute));
    const open = Object.values(this.state.loans).some(l =>
      (l.lines ?? []).some(line => line.cardId === cardId && line.state === 'out'));
    if (open) err('CARD_ON_LOAN', `卡片 ${cardId} 仍有未结借单，不能重复借出`, 409, { lendability: evaluation });
    if (!evaluation.lendable) {
      err('CARD_NOT_LENDABLE', `卡片 ${cardId} 当前不可发借：${evaluation.reasons.join(', ')}`, 422, { lendability: evaluation });
    }
    this.state.seq.notice += 0;
    const id = loanId ?? `L-${cardId}-${Date.now().toString(36)}`;
    if (this.state.loans[id]) err('LOAN_EXISTS', `借单号 ${id} 已存在`, 409);
    const box = boxId ?? this.state.case.loans?.[reissuedFrom ?? '']?.box ?? card.location?.boxId ?? null;
    const loan = {
      id, box, card: cardId, holder, status: 'open',
      lines: [{ cardId, state: 'out', settlementId: null }],
      paperUnavailableUntil: null, reissuedFrom,
      claims: [], returns: [], settledAt: null, settlementKind: null,
      createdAt: new Date().toISOString(), borrowedMinute: this.currentMinute(minute),
    };
    this.state.loans[id] = loan;
    card.location = { kind: 'on-loan', loanId: id, site: 'north', since: loan.borrowedMinute };
    card.becameAvailableAt = null;
    card.pendingVerification = false;
    card.quarantineHold = false;
    this.refreshCardAfterEvidence(cardId, loan.borrowedMinute);
    this.audit('loan-created', { loanId: id, cardId, holder, reissuedFrom });
    this.persist();
    return this.describeLoan(loan);
  }

  /** 重新发借：把已结清且批次清晰的卡发给新借方。 */
  reissueCard(cardId, { borrower, loanId = null, minute = null } = {}) {
    const card = this.state.cards[cardId] ?? err('CARD_NOT_FOUND', `没有卡片 ${cardId}`, 404);
    const previous = Object.values(this.state.loans)
      .filter(l => l.card === cardId || l.lines.some(x => x.cardId === cardId))
      .sort((a, b) => (b.settledAt ?? -1) - (a.settledAt ?? -1))[0] ?? null;
    const loan = this.createLoan({
      loanId, cardId, holder: borrower,
      boxId: previous?.box ?? null, minute, reissuedFrom: previous?.id ?? null,
    });
    this.audit('card-reissued', { cardId, newLoan: loan.id, borrower, from: previous?.id ?? null });
    return loan;
  }
}

export default Ledger;

// ---------------------------------------------------------------- CLI
async function mainCli(argv) {
  const [command, ...rest] = argv;
  const args = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    }
  }
  const caseFile = resolve(args.case ?? joinRoot('inputs/case.json'));
  const consumerFile = resolve(args.consumer ?? joinRoot('inputs/consumer.json'));
  const stateFile = resolve(args.state ?? 'ledger-state.json');
  const caseData = await readJson(caseFile);
  const consumer = await readJson(consumerFile).catch(() => null);

  if (command === 'demo') {
    const { runCanonicalScenario } = await import('./scenario.mjs');
    const report = await runCanonicalScenario({});
    console.log(JSON.stringify(report.summary ?? report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  if (command === 'serve' || command === 'server') {
    const { createWorkbench } = await import('./workbench.mjs');
    const workbench = await createWorkbench({
      port: Number(args.port ?? process.env.PORT ?? 8787),
      host: args.host ?? process.env.HOST ?? '127.0.0.1',
      stateFile, caseData, consumer,
      southUrl: args.south ?? process.env.SOUTH_URL ?? null,
      northUrl: args.north ?? process.env.NORTH_URL ?? null,
      syncInterval: Number(args['sync-interval'] ?? process.env.SYNC_INTERVAL ?? 1500),
    });
    console.log(JSON.stringify({ url: workbench.url, ledger: 'ledger.mjs', devices: [...workbench.bridge.clients.keys()] }));
    const shutdown = async () => {
      workbench.bridge.stop();
      workbench.server.close(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }
  const ledger = await Ledger.open({ stateFile, caseData, consumer });
  if (command === 'status' || command === 'snapshot') {
    console.log(JSON.stringify(ledger.snapshot(), null, 2));
  } else if (command === 'recall') {
    const notice = ledger.issueRecall({ lot: args.lot, source: args.source ?? 'cli', minute: Number(args.minute ?? NaN) || null });
    await ledger.flush();
    console.log(JSON.stringify(notice, null, 2));
  } else if (command === 'claim') {
    const out = ledger.claimIntake(args.id ?? rest[0], { loanId: args.order ?? args.loan ?? null, paper: args.paper ?? null });
    await ledger.flush();
    console.log(JSON.stringify(out, null, 2));
  } else if (command === 'reissue') {
    const out = ledger.reissueCard(args.card ?? rest[0], { borrower: args.borrower, loanId: args.loan ?? null, minute: Number(args.minute ?? NaN) || null });
    await ledger.flush();
    console.log(JSON.stringify(out, null, 2));
  } else if (command === 'readback') {
    console.log(JSON.stringify(ledger.consumerReadback(), null, 2));
  } else {
    console.log([
      '用法：node ledger.mjs <demo|serve|status|recall|claim|reissue|readback> [选项]',
      '  demo                 启动两台模拟器并跑完整个演练场景（含重启/重放）',
      '  serve --port 8787    启动台账工作台 HTTP 服务',
      '  status               打印台账快照',
      '  recall --lot X       发出批次停用',
      '  claim <return-id> --order L1   认领暂存卡到原借单',
      '  reissue --card C --borrower Jia  重新发借',
      '  readback             下游归还凭条读回',
    ].join('\n'));
    if (command) process.exitCode = 1;
  }
}

function joinRoot(rel) {
  return resolve(HERE, rel);
}

const invokedDirectly = process.argv[1]
  && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  mainCli(process.argv.slice(2)).catch((error) => {
    console.error(error.code ? `[${error.code}] ${error.message}` : error);
    process.exitCode = 1;
  });
}
