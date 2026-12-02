// workbench.mjs —— 台账工作台 HTTP 服务（零依赖）+ 静态柜台页面。
// 启动：node server.mjs 或 node workbench.mjs [--port 8787] [--south URL] [--north URL]
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, resolve } from 'node:path';
import { Ledger, LedgerError, readJson } from './ledger.mjs';
import { FieldBridge } from './bridge.mjs';
import { FieldError } from './field-client.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_048_576) throw new LedgerError('BODY_TOO_LARGE', '请求体超过 1MiB', 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new LedgerError('BAD_BODY', '请求体应为 JSON 对象', 400);
    }
    return value;
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError('BAD_JSON', 'JSON 解析失败：' + error.message, 400);
  }
}

async function serveStatic(pathname, res) {
  let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) { sendJson(res, 403, { error: '禁止访问' }); return; }
  try {
    const bytes = await readFile(file);
    const ext = file.slice(file.lastIndexOf('.'));
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(bytes);
  } catch {
    sendJson(res, 404, { error: '静态资源不存在', path: pathname });
  }
}

/**
 * 创建工作台 HTTP 服务。
 * @returns {Promise<{server:import('node:http').Server, url:string, ledger:Ledger, bridge:FieldBridge}>}
 */
export async function createWorkbench(options = {}) {
  const {
    ledger = null,
    stateFile = 'ledger-state.json',
    caseData = null,
    consumer = null,
    southUrl = null,
    northUrl = null,
    port = Number(process.env.PORT ?? 8787),
    host = process.env.HOST ?? '127.0.0.1',
    syncInterval = Number(process.env.SYNC_INTERVAL ?? 1500),
  } = options;

  const data = caseData ?? await readJson(resolve(ROOT, 'inputs/case.json'));
  const consumerData = consumer ?? await readJson(resolve(ROOT, 'inputs/consumer.json')).catch(() => null);
  const book = ledger ?? await Ledger.open({ stateFile: resolve(stateFile), caseData: data, consumer: consumerData });
  const devices = {};
  if (southUrl) devices.south = { url: southUrl };
  if (northUrl) devices.north = { url: northUrl };
  const bridge = new FieldBridge(book, devices);
  if (syncInterval > 0) bridge.start(syncInterval);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const q = Object.fromEntries(url.searchParams);
    try {
      if (!pathname.startsWith('/api/')) {
        if (req.method === 'GET') return await serveStatic(pathname, res);
        sendJson(res, 405, { error: '仅支持 GET 静态资源' });
        return;
      }
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const result = await route({ method: req.method, pathname, query: q, body, ledger: book, bridge });
      sendJson(res, 200, result ?? { ok: true });
    } catch (error) {
      if (error instanceof LedgerError) {
        sendJson(res, error.status, { error: error.message, code: error.code, extra: error.extra ?? null });
      } else if (error instanceof FieldError) {
        sendJson(res, error.status >= 400 && error.status < 600 ? error.status : 502,
          { error: error.message, code: 'FIELD_DEVICE_ERROR', body: error.body ?? null });
      } else {
        sendJson(res, 500, { error: error.message || '工作台内部错误' });
      }
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });
  const address = server.address();
  const url = `http://${address.address}:${address.port}`;
  return { server, url, ledger: book, bridge };
}

async function route({ method, pathname, query, body, ledger, bridge }) {
  const m = method;
  const p = pathname.replace(/\/+$/, '') || '/api';

  // ---- 基础 ----
  if (p === '/api/health' && m === 'GET') {
    return {
      ok: true,
      time: new Date().toISOString(),
      clock: ledger.state.clock,
      devices: Object.fromEntries(Object.entries(ledger.state.devices).map(([name, d]) => [name, {
        source: d.source, role: d.role, boot: d.boot, tail: d.tail,
        cursor: d.cursor, lastSyncAt: d.lastSyncAt, lastError: d.lastError ?? null,
        connected: Boolean(bridge.clients.has(name)),
      }])),
      slot: ledger.state.slot,
    };
  }
  if (p === '/api/state' && m === 'GET') return ledger.snapshot();
  if (p === '/api/meta' && m === 'GET') {
    return { case: ledger.state.case, consumer: ledger.state.consumer, paperRegistry: ledger.state.paperRegistry };
  }
  if (p === '/api/sync' && m === 'POST') {
    const sync = await bridge.syncOnce();
    const dispatch = await bridge.dispatchPending();
    return { sync, dispatch };
  }
  if (p === '/api/devices' && m === 'GET') {
    return { devices: ledger.state.devices, clients: [...bridge.clients.keys()] };
  }
  if (p === '/api/devices/attach' && m === 'POST') {
    const name = body.name ?? body.device;
    const url = body.url;
    if (!name || !url) throw new LedgerError('BAD_REQUEST', '需要 {name,url}', 400);
    bridge.addDevice(name, { url });
    return { attached: name, url };
  }
  const deviceCmd = /^\/api\/commands\/(south|north)$/.exec(p);
  if (deviceCmd && m === 'POST') {
    const name = deviceCmd[1];
    const spec = { id: body.id ?? `cmd-${Date.now()}`, verb: body.verb, subject: body.subject };
    if (!spec.verb || !spec.subject) throw new LedgerError('BAD_REQUEST', '需要 {verb,subject}', 400);
    const client = bridge.client(name);
    const out = await client.postCommand(spec);
    ledger.reconcileCommand(name, out.record);
    await ledger.flush();
    return out;
  }
  if (deviceCmd && m === 'GET') {
    const name = deviceCmd[1];
    const client = bridge.client(name);
    return await client.commands();
  }

  // ---- 事件流 ----
  if (p === '/api/events' && m === 'GET') {
    const limit = Math.min(Number(query.limit ?? 50), 500);
    let events = [...ledger.state.events].reverse();
    if (query.device) events = events.filter(e => e.deviceName === query.device || e.source === query.device);
    if (query.kind) events = events.filter(e => e.kind === query.kind);
    return { events: events.slice(0, limit) };
  }

  // ---- 撤回 / 停用 ----
  if ((p === '/api/notices' || p === '/api/recalls') && m === 'GET') return { notices: ledger.state.notices };
  if ((p === '/api/notices' || p === '/api/recalls') && m === 'POST') {
    const notice = ledger.issueRecall({
      lot: body.lot, source: body.source ?? 'counter',
      minute: body.minute ?? null,
    });
    const dispatch = await bridge.dispatchPending();
    return { notice, retrievals: ledger.state.retrievals.filter(r => r.lot === notice.lot), dispatch };
  }
  const lift = /^\/api\/(?:notices|recalls)\/([^/]+)\/lift$/.exec(p);
  if (lift && m === 'POST') return { notice: ledger.liftRecall(lift[1], { minute: body.minute ?? null }) };

  // ---- 取回请求 ----
  if (p === '/api/retrievals' && m === 'GET') return { retrievals: ledger.state.retrievals };
  if (p === '/api/retrievals' && m === 'POST') {
    const retrieval = ledger.createRetrieval({
      kind: body.kind ?? 'manual', targetType: body.targetType ?? (body.loanId ? 'loan' : 'card'),
      targetId: body.targetId ?? body.loanId ?? body.cardId,
      loanId: body.loanId ?? null, cardId: body.cardId ?? null, lot: body.lot ?? null,
      holder: body.holder ?? null, reason: body.reason ?? '', channel: body.channel ?? 'manual',
      device: body.device ?? null, verb: body.verb ?? null, subject: body.subject ?? null,
      commandId: body.commandId ?? null, minute: body.minute ?? null,
    });
    const dispatch = await bridge.dispatchPending();
    return { retrieval, dispatch };
  }
  if (p === '/api/retrievals/dispatch' && m === 'POST') return { dispatch: await bridge.dispatchPending() };

  // ---- 卡片 ----
  if (p === '/api/cards' && m === 'GET') {
    return { cards: Object.values(ledger.state.cards).map(c => ({ ...c, lendability: ledger.cardLendability(c.id) })) };
  }
  const cardOne = /^\/api\/cards\/([^/]+)$/.exec(p);
  if (cardOne && m === 'GET') {
    const card = ledger.state.cards[cardOne[1]];
    if (!card) throw new LedgerError('NOT_FOUND', `没有卡片 ${cardOne[1]}`, 404);
    return { card, lendability: ledger.cardLendability(card.id) };
  }
  const cardReissue = /^\/api\/cards\/([^/]+)\/reissue$/.exec(p);
  if (cardReissue && m === 'POST') {
    const loan = ledger.reissueCard(cardReissue[1], { borrower: body.borrower, loanId: body.loanId ?? null, minute: body.minute ?? null });
    return { loan };
  }

  // ---- 借单 ----
  if (p === '/api/loans' && m === 'GET') {
    if (Object.keys(query).length) return ledger.lookupLoan(query);
    return { loans: Object.values(ledger.state.loans).map(l => ledger.describeLoan(l)) };
  }
  if (p === '/api/loans' && m === 'POST') {
    return { loan: ledger.createLoan({
      loanId: body.loanId ?? null, cardId: body.cardId, holder: body.holder,
      boxId: body.boxId ?? null, minute: body.minute ?? null,
    }) };
  }
  const loanLookup = p === '/api/loans/lookup' && m === 'GET';
  if (loanLookup) return ledger.lookupLoan(query);
  const loanOne = /^\/api\/loans\/([^/]+)$/.exec(p);
  if (loanOne && m === 'GET') {
    const loan = ledger.state.loans[loanOne[1]];
    if (!loan) throw new LedgerError('LOAN_NOT_FOUND', `没有借单 ${loanOne[1]}`, 404);
    return { loan: ledger.describeLoan(loan) };
  }
  const loanReturn = /^\/api\/loans\/([^/]+)\/returns?$/.exec(p);
  if (loanReturn && m === 'POST') {
    const out = ledger.registerReceipt({
      loanId: loanReturn[1],
      intakeId: body.intakeId ?? null, cardId: body.cardId ?? null,
      proof: body.proof ?? null, minute: body.minute ?? null,
      returns: Array.isArray(body.returns) ? body.returns : null,
      source: body.source ?? 'http-counter',
    });
    const dispatch = await bridge.dispatchPending();
    return { ...out, dispatch };
  }
  const loanPartial = /^\/api\/loans\/([^/]+)\/partial-settle$/.exec(p);
  if (loanPartial && m === 'POST') {
    const out = ledger.partialSettle(loanPartial[1], {
      cardIds: body.cardIds ?? [], intakeId: body.intakeId ?? null,
      proof: body.proof ?? null, minute: body.minute ?? null,
    });
    const dispatch = await bridge.dispatchPending();
    return { ...out, dispatch };
  }
  const loanRelend = /^\/api\/loans\/([^/]+)\/re-lend$/.exec(p);
  if (loanRelend && m === 'POST') {
    const loan = ledger.state.loans[loanRelend[1]];
    if (!loan) throw new LedgerError('LOAN_NOT_FOUND', `没有借单 ${loanRelend[1]}`, 404);
    return { loan: ledger.reissueCard(loan.card, { borrower: body.borrower, loanId: body.loanId ?? null, minute: body.minute ?? null }) };
  }

  // ---- 暂存收件 ----
  if (p === '/api/intakes' && m === 'GET') return { intakes: ledger.state.intakes, slot: ledger.state.slot };
  if (p === '/api/intakes' && m === 'POST') {
    const out = ledger.acceptIntake({
      id: body.id ?? null, short: body.short ?? null, boxShort: body.boxShort ?? null,
      paper: body.paper ?? null, minute: body.minute ?? null, sourceKey: body.sourceKey ?? 'http',
    });
    const dispatch = await bridge.dispatchPending();
    return { ...out, dispatch };
  }
  const intakeOne = /^\/api\/intakes\/([^/]+)$/.exec(p);
  if (intakeOne && m === 'GET') {
    const intake = ledger.state.intakes[intakeOne[1]];
    if (!intake) throw new LedgerError('INTAKE_NOT_FOUND', `没有暂存收件 ${intakeOne[1]}`, 404);
    return { intake, receipt: ledger.state.receipts[`intake:${intake.id}`] ?? null };
  }
  const intakeClaim = /^\/api\/intakes\/([^/]+)\/claim$/.exec(p);
  if (intakeClaim && m === 'POST') {
    return ledger.claimIntake(intakeClaim[1], {
      loanId: body.loanId ?? body.order ?? null, loan: body.loan ?? null,
      paper: body.paper ?? body.receipt ?? null, receipt: body.receipt ?? null,
      short: body.short ?? null, borrower: body.borrower ?? null,
      cardId: body.cardId ?? null, evidenceKey: body.evidenceKey ?? null, minute: body.minute ?? null,
    });
  }
  const intakeReceive = /^\/api\/intakes\/([^/]+)\/receive$/.exec(p);
  if (intakeReceive && m === 'POST') {
    const claim = ledger.claimIntake(intakeReceive[1], {
      loanId: body.loanId ?? body.order ?? null, paper: body.paper ?? null,
      cardId: body.cardId ?? null, evidenceKey: body.evidenceKey ?? null, minute: body.minute ?? null,
    });
    const receipt = ledger.registerReceipt({
      loanId: claim.loan.id, intakeId: intakeReceive[1], cardId: body.cardId ?? claim.loan.card,
      proof: body.proof ?? `receipt-${claim.loan.id}`, minute: body.minute ?? null,
      source: 'http-intake',
    });
    const dispatch = await bridge.dispatchPending();
    return { claim, receipt, dispatch };
  }
  const intakeRelease = /^\/api\/intakes\/([^/]+)\/release$/.exec(p);
  if (intakeRelease && m === 'POST') {
    const out = ledger.releaseIntake(intakeRelease[1], { proof: body.proof ?? null, minute: body.minute ?? null });
    const dispatch = await bridge.dispatchPending();
    return { ...out, dispatch };
  }

  // ---- 凭条 / 下游契约 ----
  if (p === '/api/receipts' && m === 'GET') return { receipts: ledger.state.receipts };
  const receiptOne = /^\/api\/receipts\/([^/]+)$/.exec(p);
  if (receiptOne && m === 'GET') {
    const id = receiptOne[1];
    const receipt = Object.values(ledger.state.receipts).find(r => r.id === id || r.number === id);
    if (!receipt) throw new LedgerError('RECEIPT_NOT_FOUND', `没有凭条 ${id}`, 404);
    return { receipt };
  }
  if (p === '/api/consumer/readback' && m === 'GET') return { readback: ledger.consumerReadback(), contract: ledger.state.consumer?.contract ?? null };
  if (p === '/api/consumer/contract' && m === 'GET') return ledger.state.consumer ?? { readback: ['loan', 'borrower', 'short', 'receipt'] };

  throw new LedgerError('ROUTE_NOT_FOUND', `没有这个接口：${m} ${pathname}`, 404);
}

export async function main(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    }
  }
  const workbench = await createWorkbench({
    port: Number(args.port ?? process.env.PORT ?? 8787),
    host: args.host ?? process.env.HOST ?? '127.0.0.1',
    stateFile: args.state ?? process.env.LEDGER_STATE ?? 'ledger-state.json',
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
  return workbench;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
