/* 台账工作台前端（零依赖原生 JS）：轮询 /api/state 并调用柜台流程接口。 */
const $ = (sel) => document.querySelector(sel);

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

let toastTimer = null;
function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = 'toast ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let json = null;
  const text = await res.text();
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!res.ok) {
    const message = json?.error || `请求失败 ${res.status}`;
    const error = new Error(message);
    error.code = json?.code;
    error.status = res.status;
    error.body = json;
    throw error;
  }
  return json;
}

function badge(text, kind = '') {
  return `<span class="badge ${kind}">${esc(text)}</span>`;
}

function statusBadge(status) {
  const map = {
    open: ['未结', 'warn'], matched: ['已归单待实收', 'hold'], partial: ['部分结清', 'warn'],
    settled: ['已结清', 'ok'], presented: ['来件待收件', 'warn'], holding: ['收件中', 'hold'],
    held: ['暂存中', 'hold'], claimed: ['已认领', 'hold'], releasing: ['释放中', 'hold'],
    released: ['已退出释放', 'ok'], active: ['停用中', 'danger'], lifted: ['已解除', 'ok'],
    requested: ['已登记', 'warn'], dispatched: ['已派发', 'hold'], observed: ['设备已回证', 'hold'],
    done: ['已完成', 'ok'], error: ['命令错误', 'danger'], planned: ['待派发', 'warn'],
    accepted: ['设备已接受', 'hold'],
  };
  const [text, kind] = map[status] ?? [status, ''];
  return badge(text, kind);
}

function renderDevices(state) {
  const names = Object.keys(state.devices);
  if (!names.length) {
    $('#devices').innerHTML = '<p class="muted">尚未接入设备。启动 field-sim.mjs 后把回环地址填入上方表单。</p>';
    return;
  }
  $('#devices').innerHTML = names.map((name) => {
    const d = state.devices[name];
    const ok = d.lastSyncAt && !d.lastError;
    return `<div class="device">
      <div class="dname"><span class="dot ${ok ? 'on' : 'off'}"></span>${esc(d.source ?? name)}
        <span class="badge info">${esc(d.role ?? '')}</span></div>
      <dl>
        <dt>wire</dt><dd>${esc(d.wire ?? '—')}</dd>
        <dt>boot/tail</dt><dd>boot ${esc(d.boot ?? '?')} · tail ${esc(d.tail ?? '?')} · 游标 ${esc(JSON.stringify(d.cursor ?? null))}</dd>
        <dt>地址</dt><dd>${esc(d.url ?? '—')}</dd>
        <dt>最近同步</dt><dd>${esc(d.lastSyncAt ?? '—')}${d.lastError ? ` <span class="muted">错误：${esc(d.lastError)}</span>` : ''}</dd>
      </dl>
    </div>`;
  }).join('');
}

function renderNotices(state) {
  const rows = state.notices.map(n => `<tr>
    <td class="mono">${esc(n.id)}</td><td><b>${esc(n.lot)}</b></td>
    <td>${esc(n.source)}</td><td class="mono">${esc(n.minute ?? '—')}</td>
    <td>${statusBadge(n.status)}</td>
    <td class="actions-cell">${n.status === 'active'
      ? `<button class="btn small" data-action="lift" data-lot="${esc(n.lot)}">解除停用</button>` : ''}</td>
  </tr>`).join('');
  $('#notices').innerHTML = `<table><thead><tr><th>通知</th><th>批次</th><th>来源</th><th>分钟</th><th>状态</th><th></th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6" class="muted">暂无撤回通知（南库 lotRecall 来件或上方表单）</td></tr>'}</tbody></table>`;

  const rrows = state.retrievals.map(r => `<tr>
    <td class="mono">${esc(r.id)}</td><td>${esc(r.kind)}</td><td class="mono">${esc(r.targetId)}</td>
    <td>${esc(r.channel)}</td><td>${esc(r.reason ?? '')}</td><td>${statusBadge(r.status)}</td>
  </tr>`).join('');
  $('#retrievals').innerHTML = `<table><thead><tr><th>取回单</th><th>类型</th><th>对象</th><th>通道</th><th>原因</th><th>状态</th></tr></thead>
    <tbody>${rrows || '<tr><td colspan="6" class="muted">暂无取回请求</td></tr>'}</tbody></table>`;
}

function candidateText(intake) {
  return (intake.candidates ?? []).map(c =>
    `<span class="badge ${c.rangeInScope ? 'ok' : 'warn'}" title="在位区间 ${esc(JSON.stringify(c.boxValid))}">${esc(c.loanId)}${c.rangeInScope ? '' : '（范围外）'}</span>`
  ).join(' ');
}

function renderIntakes(state) {
  const slot = state.slot;
  $('#slotBadge').textContent = `容量 ${slot.capacity} · 占用 ${slot.occupantId ?? '空'}`;
  $('#slotBadge').className = 'badge ' + (slot.occupantId ? 'hold' : 'ok');
  const list = Object.values(state.intakes).sort((a, b) =>
    (a.presentationMinute ?? 0) - (b.presentationMinute ?? 0));
  const rows = list.map(i => {
    const claimTarget = i.authoritativeLoanId ?? i.loanId ?? '';
    const actions = [];
    if (!i.loanId && ['presented', 'holding', 'held', 'claimed'].includes(i.status)) {
      actions.push(`<button class="btn small primary" data-action="claim" data-id="${esc(i.id)}" data-loan="${esc(claimTarget)}">认领归单</button>`);
    }
    if (!['settled', 'released'].includes(i.status)) {
      actions.push(`<button class="btn small" data-action="receive-intake" data-id="${esc(i.id)}" data-loan="${esc(i.loanId ?? claimTarget)}">登记实收/结清</button>`);
      actions.push(`<button class="btn small danger" data-action="release" data-id="${esc(i.id)}">现场退出释放</button>`);
    }
    if (i.status === 'settled') actions.push(`<span class="muted">凭条 ${esc(state.receipts[`return:${i.loanId}`]?.number ?? i.receiptId ?? '')}</span>`);
    return `<tr>
      <td class="mono"><b>${esc(i.id)}</b>${i.receiptId?.startsWith('intake:') ? `<div class="detail-line">收件条 ${esc(i.id)}</div>` : ''}</td>
      <td>${statusBadge(i.status)}</td>
      <td class="mono">${esc(i.short ?? '—')}<div class="detail-line">盒标 ${esc(i.boxShort ?? '—')}${i.paper ? ` · 纸单 ${esc(i.paper)}` : ''}</div></td>
      <td>${candidateText(i)}<div class="detail-line">${i.identityProof ? `身份更正→${esc(i.identityProof.loanId)}@${esc(i.identityProof.key)}` : ''}${i.paperProof?.verified ? ` · 纸单已核→${esc(i.paperProof.loanId)}` : ''}</div></td>
      <td class="actions-cell">${actions.join(' ')}</td>
    </tr>`;
  }).join('');
  $('#intakes').innerHTML = `<table><thead><tr><th>收件号</th><th>状态</th><th>短码/盒标</th><th>候选与证据</th><th>柜台操作</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="5" class="muted">暂无暂存收件</td></tr>'}</tbody></table>`;
}

function loanRow(l, state) {
  const lend = state.cards[l.card]?.lendability;
  const receipt = Object.values(state.receipts).find(r => r.kind === 'return' && r.loanId === l.id);
  const actions = [
    `<button class="btn small" data-action="loan-return" data-loan="${esc(l.id)}" data-card="${esc(l.card)}">登记实收</button>`,
    `<button class="btn small" data-action="loan-partial" data-loan="${esc(l.id)}">部分结清</button>`,
    `<button class="btn small primary" data-action="loan-relend" data-loan="${esc(l.id)}" data-card="${esc(l.card)}" ${lend?.lendable ? '' : 'disabled'}>重新发借</button>`,
  ].join('');
  return `<tr>
    <td class="mono"><b>${esc(l.id)}</b>${l.reissuedFrom ? `<div class="detail-line">重发自 ${esc(l.reissuedFrom)}</div>` : ''}</td>
    <td>${esc(l.holder)}</td>
    <td class="mono">${esc(l.card)}<div class="detail-line">短码 ${esc(state.cards[l.card]?.short ?? '—')} · 盒 ${esc(l.box ?? '—')}</div></td>
    <td>${statusBadge(l.status)}${l.settlementKind === 'partial' ? badge('部分', 'warn') : ''}</td>
    <td class="mono">${l.settledAt ?? '—'}<div class="detail-line">${receipt ? `归还凭条 ${esc(receipt.number)}` : ''}</div></td>
    <td class="actions-cell">${actions}</td>
  </tr>`;
}

function renderLoans(state) {
  const list = Object.values(state.loans).sort((a, b) => a.id < b.id ? -1 : 1);
  $('#loans').innerHTML = `<table><thead><tr><th>借单</th><th>借方</th><th>卡/盒</th><th>状态</th><th>结清</th><th>操作</th></tr></thead>
    <tbody>${list.map(l => loanRow(l, state)).join('')}</tbody></table>`;
}

function renderLookup(result) {
  if (!result) { $('#lookupResult').innerHTML = ''; return; }
  if (result.ambiguous) {
    $('#lookupResult').innerHTML = `<div class="card" style="box-shadow:none;margin:8px 0">
      <b>歧义：</b> ${result.candidates.length} 笔候选，须凭纸单/订单号指定：
      <table><tbody>${result.candidates.map(l => `<tr><td class="mono">${esc(l.id)}</td><td>${esc(l.holder)}</td><td class="mono">${esc(l.card)}/${esc(l.cardShort)}</td><td>${statusBadge(l.status)}</td>
      <td><button class="btn small primary" data-action="claim-loan" data-loan="${esc(l.id)}">用此单认领</button></td></tr>`).join('')}</tbody></table></div>`;
    return;
  }
  const l = result;
  $('#lookupResult').innerHTML = `<div class="card" style="box-shadow:none;margin:8px 0">
    <b>查询命中 ${esc(l.id)}</b>：借方 ${esc(l.holder)}，卡 ${esc(l.card)}（短码 ${esc(l.cardShort)}），
    盒 ${esc(l.box?.id ?? l.box)} ${esc(l.box?.short ?? '')}，状态 ${statusBadge(l.status)}，
    ${l.receipt ? `归还凭条 <code>${esc(l.receipt.number)}</code>（收件号 ${esc(l.receipt.intakeId ?? '—')}）` : '尚无归还凭条'}
    ${l.intake ? `；暂存 ${esc(l.intake.id)}=${statusBadge(l.intake.status)}` : ''}
  </div>`;
}

function renderCards(state) {
  const rows = Object.values(state.cards).map(c => {
    const loc = c.location ?? {};
    const locText = loc.kind === 'on-loan' ? `外借 ${esc(loc.loanId ?? '')}`
      : loc.kind === 'temp' ? `北库暂存 ${esc(loc.intakeId ?? '')}`
      : loc.kind === 'quarantine' ? `北库召回隔离`
      : loc.kind === 'counter' ? `北库回收位`
      : esc(loc.kind ?? '—');
    const lb = c.lendability ?? {};
    return `<tr>
      <td class="mono"><b>${esc(c.id)}</b><div class="detail-line">面码 ${esc(c.short)}</div></td>
      <td class="mono">${c.resolvedLot ? `<b>${esc(c.resolvedLot)}</b>` : `候选 ${esc((c.candidateLots ?? []).join('/'))}`}</td>
      <td>${locText}</td>
      <td>${lb.lendable ? badge(`可借${lb.availableAt != null ? `@${lb.availableAt}分` : ''}`, 'ok')
        : badge('不可借', 'danger')}<div class="detail-line">${esc((lb.reasons ?? []).join('；'))}</div></td>
      <td><button class="btn small primary" data-action="reissue-card" data-card="${esc(c.id)}" ${lb.lendable ? '' : 'disabled'}>重新发借</button></td>
    </tr>`;
  }).join('');
  $('#cards').innerHTML = `<table><thead><tr><th>卡</th><th>批次</th><th>位置</th><th>可借</th><th>操作</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function renderReceipts(state) {
  const list = Object.values(state.receipts).sort((a, b) => (a.minute ?? 0) - (b.minute ?? 0));
  $('#receipts').innerHTML = `<table><thead><tr><th>凭条号</th><th>类型</th><th>原借单</th><th>借方</th><th>短码</th><th>关联收件</th></tr></thead>
    <tbody>${list.map(r => `<tr>
      <td class="mono"><b>${esc(r.number)}</b></td>
      <td>${r.kind === 'intake' ? badge('暂存收件条', 'hold') : badge('归还凭条', 'ok')}</td>
      <td class="mono">${esc(r.loanId ?? '—')}</td><td>${esc(r.borrower ?? '—')}</td>
      <td class="mono">${esc(r.short ?? '—')}</td><td class="mono">${esc(r.intakeId ?? '—')}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted">暂无凭条</td></tr>'}</tbody></table>
    <pre id="readbackOut" class="mono detail-line" style="white-space:pre-wrap"></pre>`;
}

function renderEvents(state) {
  const rows = state.events.slice(0, 80).map(e => `<tr>
    <td class="mono">${esc(e.ledgerSeq)}</td>
    <td>${esc(e.deviceName)}</td><td class="mono">${esc(e.key)}</td>
    <td class="mono">${esc(e.minute ?? '—')}</td><td>${esc(e.kind)}</td>
    <td class="payload">${esc(JSON.stringify(e.payload))}</td>
  </tr>`).join('');
  $('#events').innerHTML = `<table><thead><tr><th>#</th><th>设备</th><th>key</th><th>分钟</th><th>kind</th><th>payload</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
}

let lastState = null;
function render(state) {
  lastState = state;
  $('#clock').textContent = `营业最大分钟 ${state.clock.maxMinute ?? '—'} · ${new Date(state.updatedAt).toLocaleTimeString('zh-CN')}`;
  renderDevices(state);
  renderNotices(state);
  renderIntakes(state);
  renderLoans(state);
  renderCards(state);
  renderReceipts(state);
  renderEvents(state);
}

async function refresh() {
  try {
    render(await api('/api/state'));
  } catch (error) {
    $('#syncMsg').textContent = '状态刷新失败：' + error.message;
  }
}

async function syncNow(button) {
  if (button) { button.disabled = true; }
  $('#syncMsg').textContent = '同步中…';
  try {
    const r = await api('/api/sync', { method: 'POST' });
    const errors = r.sync.errors ?? [];
    $('#syncMsg').textContent = errors.length ? `部分设备错误：${errors.map(e => `${e.device}:${e.error}`).join('；')}` : '同步完成';
    if (errors.length) toast(errors.map(e => `${e.device}: ${e.error}`).join('\n'), 'error');
    await refresh();
  } catch (error) {
    $('#syncMsg').textContent = '同步失败：' + error.message;
    toast(error.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

// ---- 表单绑定 ----
$('#syncBtn').addEventListener('click', (e) => syncNow(e.currentTarget));

$('#attachForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    await api('/api/devices/attach', { method: 'POST', body: { name: fd.get('name'), url: fd.get('url') } });
    toast('设备已接入，下一轮轮询开始同步', 'ok');
    e.currentTarget.querySelector('input[name=url]').value = '';
    await syncNow();
  } catch (error) { toast(error.message, 'error'); }
});

$('#recallForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const r = await api('/api/recalls', { method: 'POST', body: {
      lot: fd.get('lot'), source: fd.get('source'), minute: fd.get('minute') ? Number(fd.get('minute')) : null,
    } });
    toast(`已发出批次 ${r.notice.lot} 停用，并派发 ${r.dispatch.length} 条设备命令`, 'ok');
    e.currentTarget.reset();
    await refresh();
  } catch (error) { toast(`停用失败：${error.message}`, 'error'); }
});

$('#intakeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.currentTarget);
  try {
    const r = await api('/api/intakes', { method: 'POST', body: {
      id: fd.get('id') || null, short: fd.get('short'), boxShort: fd.get('boxShort') || null,
      paper: fd.get('paper') || null, minute: fd.get('minute') ? Number(fd.get('minute')) : null,
    } });
    toast(`已接卡入格，独立收件号 ${r.receipt.number}；hold 命令 ${r.dispatch?.[0]?.status ?? '已登记'}`, 'ok');
    e.currentTarget.reset();
    await refresh();
  } catch (error) { toast(`收件失败：${error.message}${error.code ? `（${error.code}）` : ''}`, 'error'); }
});

$('#dispatchBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/retrievals/dispatch', { method: 'POST' });
    toast(`派发 ${r.dispatch.length} 条命令`, 'ok');
    await refresh();
  } catch (error) { toast(error.message, 'error'); }
});

$('#readbackBtn').addEventListener('click', async () => {
  try {
    const r = await api('/api/consumer/readback');
    const out = $('#readbackOut');
    if (out) out.textContent = JSON.stringify(r.readback, null, 2);
    toast(`consumer 读回 ${r.readback.length} 条归还凭条`, 'ok');
  } catch (error) { toast(error.message, 'error'); }
});

$('#lookupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = new FormData(e.currentTarget).get('q') ?? '';
  const params = new URLSearchParams();
  const pairs = raw.split(/[\s&,]+/).filter(Boolean);
  for (const token of pairs) {
    const eq = token.indexOf('=');
    if (eq >= 0) params.set(token.slice(0, eq), token.slice(eq + 1));
    else if (/^L\d+/i.test(token)) params.set('loan', token);
    else if (/^paper-/i.test(token)) params.set('receipt', token);
    else if (/^c\d+/i.test(token)) params.set('short', token);
    else params.set('borrower', token);
  }
  try {
    renderLookup(await api('/api/loans/lookup?' + params.toString()));
  } catch (error) { renderLookup(null); toast(`查询失败：${error.message}`, 'error'); }
});
$('#clearLookup').addEventListener('click', () => { $('#lookupResult').innerHTML = ''; $('#lookupForm').reset(); });

// ---- 事件委托：行内操作 ----
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  try {
    if (action === 'lift') {
      await api(`/api/notices/${encodeURIComponent(btn.dataset.lot)}/lift`, { method: 'POST', body: {} });
      toast(`批次 ${btn.dataset.lot} 停用已解除`, 'ok');
    } else if (action === 'claim') {
      const loanId = prompt('归到哪笔原借单（订单号）？', btn.dataset.loan || 'L1');
      if (!loanId) return;
      await api(`/api/intakes/${encodeURIComponent(btn.dataset.id)}/claim`,
        { method: 'POST', body: { loanId } });
      toast(`${btn.dataset.id} 已认领至 ${loanId}`, 'ok');
    } else if (action === 'receive-intake') {
      const loanId = prompt('登记实收对应借单号？', btn.dataset.loan || '');
      if (!loanId) return;
      const proof = prompt('归还凭条号（留空用 receipt-<loan>）？', `receipt-${loanId}`) || undefined;
      await api(`/api/intakes/${encodeURIComponent(btn.dataset.id)}/receive`,
        { method: 'POST', body: { loanId, proof } });
      toast(`${btn.dataset.id} → ${loanId} 已登记实收并结清`, 'ok');
    } else if (action === 'release') {
      await api(`/api/intakes/${encodeURIComponent(btn.dataset.id)}/release`, { method: 'POST', body: {} });
      toast(`已请求释放 ${btn.dataset.id}，等待现场退出回证`, 'ok');
    } else if (action === 'claim-loan') {
      // 歧义查询结果里直接用该单认领当前? 这里仅展示；引导到暂存行
      toast(`请在对应暂存收件行点击“认领归单”并填 ${btn.dataset.loan}`, '');
    } else if (action === 'loan-return') {
      const proof = prompt(`借单 ${btn.dataset.loan} 的归还凭条号？`, `receipt-${btn.dataset.loan}`) || undefined;
      await api(`/api/loans/${encodeURIComponent(btn.dataset.loan)}/returns`,
        { method: 'POST', body: { cardId: btn.dataset.card, proof } });
      toast(`${btn.dataset.loan} 实收已登记`, 'ok');
    } else if (action === 'loan-partial') {
      const ids = prompt('部分结清的卡编号（逗号分隔，留空结本单主卡）？', '');
      await api(`/api/loans/${encodeURIComponent(btn.dataset.loan)}/partial-settle`,
        { method: 'POST', body: { cardIds: ids ? ids.split(',').map(s => s.trim()).filter(Boolean) : [] } });
      toast('部分结清已办理', 'ok');
    } else if (action === 'loan-relend' || action === 'reissue-card') {
      const card = btn.dataset.card || (lastState?.loans && Object.values(lastState.loans).find(l => l.id === btn.dataset.loan)?.card);
      const borrower = prompt('新借方是谁？', '');
      if (!borrower) return;
      const path = action === 'reissue-card'
        ? `/api/cards/${encodeURIComponent(card)}/reissue`
        : `/api/loans/${encodeURIComponent(btn.dataset.loan)}/re-lend`;
      const r = await api(path, { method: 'POST', body: { borrower } });
      toast(`卡片 ${card} 已重新发借给 ${borrower}（新单 ${r.loan.id}）`, 'ok');
    }
    await refresh();
  } catch (error) {
    toast(`操作失败：${error.message}${error.code ? `（${error.code}）` : ''}`, 'error');
    await refresh();
  }
});

refresh();
setInterval(refresh, 2000);
