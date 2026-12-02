// workbench.test.mjs —— HTTP 工作台 + 两台真实模拟器的接口端到端测试。
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkbench } from './workbench.mjs';
import { startSimulator, FieldDeviceClient } from './field-client.mjs';
import { readJson } from './ledger.mjs';

const root = fileURLToPath(new URL('./', import.meta.url));
const caseData = await readJson(join(root, 'inputs/case.json'));
const consumer = await readJson(join(root, 'inputs/consumer.json'));
const simEntry = join(root, 'field-sim.mjs');
const stationA = join(root, 'inputs/station-a.json');
const stationB = join(root, 'inputs/station-b.json');

test('工作台 HTTP API 驱动完整归还/认领/结清/重借，并与两台模拟器对账', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-'));
  const south = await startSimulator({ configFile: stationA, stateFile: join(dir, 'a.json'), simEntry });
  const north = await startSimulator({ configFile: stationB, stateFile: join(dir, 'b.json'), simEntry });
  const southApi = new FieldDeviceClient(south.url);
  const northApi = new FieldDeviceClient(north.url);
  const work = await createWorkbench({
    port: 0, host: '127.0.0.1', stateFile: join(dir, 'ledger.json'),
    caseData, consumer, southUrl: south.url, northUrl: north.url, syncInterval: 0,
  });
  t.after(async () => {
    work.bridge.stop();
    await new Promise(r => work.server.close(r));
    await Promise.allSettled([south.stop(), north.stop()]);
    await rm(dir, { recursive: true, force: true });
  });

  const api = async (path, options = {}) => {
    const res = await fetch(work.url + path, {
      method: options.method ?? 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };

  // 健康检查与空同步
  let r = await api('/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  r = await api('/api/sync', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sync.errors, []);
  assert.equal(r.body.sync.synced.length, 2);

  // 南库撤回 → 停用 + 自动派发 split 取回命令
  await southApi.panelReport({ key: 'withdraw' });
  r = await api('/api/sync', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.ok((await api('/api/notices')).body.notices.some(n => n.lot === 'X' && n.status === 'active'));
  const splitCmd = work.ledger.state.commands.south['split-A'];
  assert.ok(['accepted', 'observed'].includes(splitCmd.phase), splitCmd.phase);

  // 柜台登记 return-1 入暂存（带纸单），服务端自动发 hold
  r = await api('/api/intakes', { method: 'POST', body: {
    id: 'return-1', short: 'c7', boxShort: 'K', paper: 'paper-L1', minute: 16,
  } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.receipt.number, 'return-1');
  assert.ok(r.body.dispatch.some(d => d.id === 'hold-return-1' && d.status === 202 || d.id === 'hold-return-1' && d.status === 200));
  await northApi.panelReport({ key: 'r-16', command: 'hold-return-1' });
  await api('/api/sync', { method: 'POST' });
  r = await api('/api/intakes/return-1');
  assert.equal(r.body.intake.status, 'held');
  assert.equal(r.body.intake.holdProof, 'held16');

  // 第二个交件人在 dock 出示 c8/J（无可用纸单），生成 return-2 候选
  await northApi.panelReport({ key: 'dock2' });
  await api('/api/sync', { method: 'POST' });
  assert.deepEqual(work.ledger.state.intakes['return-2'].candidates.map(c => c.loanId), ['L3', 'L4']);

  // 认领旧单 L1 → 登记实收 → 设备回证
  r = await api('/api/intakes/return-1/claim', { method: 'POST', body: { loanId: 'L1' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.loan.id, 'L1');
  r = await api('/api/intakes/return-1/receive', { method: 'POST', body: { loanId: 'L1', proof: 'receipt-L1', minute: 19 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await northApi.panelReport({ key: 'complete-1', command: 'receive-L1' });
  await api('/api/sync', { method: 'POST' });
  r = await api('/api/loans/L1');
  assert.equal(r.body.loan.status, 'settled');
  assert.equal(r.body.loan.receipt.number, 'receipt-L1');
  r = await api('/api/consumer/readback');
  assert.ok(r.body.readback.some(x => x.loan === 'L1' && x.borrower === 'W' && x.receipt === 'receipt-L1'));

  // 南库晚到拆盒 + 身份更正
  await southApi.panelReport({ key: 'r-16', command: 'split-A' });
  await southApi.panelReport({ key: 'c8-paper' });
  await api('/api/sync', { method: 'POST' });
  assert.equal(work.ledger.state.cards.A.resolvedLot, 'X');
  assert.equal(work.ledger.state.intakes['return-2'].identityProof.loanId, 'L3');

  // 格子仍被 return-1 占用 → return-2 收件被 409 SLOT_BUSY
  r = await api('/api/intakes', { method: 'POST', body: { id: 'return-2', short: 'c8', boxShort: 'J', minute: 17 } });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'SLOT_BUSY');

  // 释放 return-1 → 格子空
  r = await api('/api/intakes/return-1/release', { method: 'POST', body: { proof: 'exit25', minute: 25 } });
  assert.equal(r.status, 200);
  await northApi.panelReport({ key: 'clear-1', command: 'release-return-1' });
  await api('/api/sync', { method: 'POST' });
  r = await api('/api/health');
  assert.equal(r.body.slot.occupantId, null);

  // return-2 入格并凭晚到纸单认领 L3、结清
  r = await api('/api/intakes', { method: 'POST', body: { id: 'return-2', short: 'c8', boxShort: 'J', minute: 17 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await api('/api/intakes/return-2/receive', { method: 'POST', body: { loanId: 'L3', proof: 'receipt-L3', minute: 22 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.receipt.loan.status, 'settled');
  assert.equal(work.ledger.cardLendability('C').lendable, true);

  // 重新发借 C 成功；召回确认的 A 被拒
  r = await api('/api/cards/C/reissue', { method: 'POST', body: { borrower: 'Shen', loanId: 'L5', minute: 26 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.loan.id, 'L5');
  r = await api('/api/cards/A/reissue', { method: 'POST', body: { borrower: 'Z' } });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'CARD_NOT_LENDABLE');

  // 旧字段查询与 404
  r = await api('/api/loans/lookup?receipt=paper-L1');
  assert.equal(r.status, 200);
  assert.equal(r.body.id, 'L1');
  r = await api('/api/loans/NOPE');
  assert.equal(r.status, 404);
  r = await api('/api/intakes/missing');
  assert.equal(r.status, 404);

  // 直接命令代理把设备 422 透传为 422
  r = await api('/api/commands/north', { method: 'POST', body: { id: 'bad-verb', verb: 'explode', subject: 'x' } });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'FIELD_DEVICE_ERROR');

  // 北库重启后同步自愈，台账状态仍在
  await northApi.reboot();
  r = await api('/api/sync', { method: 'POST' });
  assert.equal(r.status, 200);
  r = await api('/api/health');
  assert.equal(r.body.devices.north.boot, 2);
  r = await api('/api/intakes/return-1');
  assert.equal(r.body.intake.status, 'released');

  // 静态工作台页面
  const page = await fetch(work.url + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /台账/);
  const appJs = await fetch(work.url + '/app.js');
  assert.equal(appJs.status, 200);
  const css = await fetch(work.url + '/style.css');
  assert.equal(css.status, 200);

  // 状态快照包含全部关键视图
  r = await api('/api/state');
  assert.equal(r.status, 200);
  assert.ok(r.body.loans.L1 && r.body.loans.L3 && r.body.cards.A && r.body.receipts);
});
