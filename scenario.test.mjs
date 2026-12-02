// scenario.test.mjs —— 用 node:test 跑完整 canonical 演练（自带两台模拟器与重启/重放）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCanonicalScenario } from './scenario.mjs';

test('canonical 演练：56 项归属/结清/暂存/重启/重放不变量全部通过', async (t) => {
  const report = await runCanonicalScenario({ verbose: false });
  t.after(() => {});
  const failures = report.checks.filter(c => !c.ok);
  assert.equal(report.ok, true, '失败检查：\n' + failures.map(f => `- ${f.name}: ${JSON.stringify(f.detail)}`).join('\n'));
  assert.ok(report.passed >= 50, `检查数量异常：${report.passed}`);
  // 关键终态
  assert.equal(report.summary.loans.L1.status, 'settled');
  assert.equal(report.summary.loans.L3.status, 'settled');
  assert.equal(report.summary.loans.L5.holder, 'Shen');
  assert.equal(report.summary.slot.occupantId, null);
  assert.equal(report.summary.cards.A.lendable, false);
  assert.equal(report.summary.cards.A.resolvedLot, 'X');
  assert.equal(report.summary.cards.C.location.loanId, 'L5');
});
