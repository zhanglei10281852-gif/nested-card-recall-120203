// bridge.mjs —— 台账与两台现场设备之间的同步桥。
// 两台设备各自持有 FieldDeviceClient、游标与 boot 代次；一台重启/重放绝不影响另一台。

import { FieldDeviceClient, FieldError } from './field-client.mjs';

export class FieldBridge {
  /**
   * @param {import('./ledger.mjs').Ledger} ledger
   * @param {Record<string,{url:string,name?:string}>} devices 例如 { south:{url}, north:{url} }
   */
  constructor(ledger, devices = {}) {
    this.ledger = ledger;
    this.clients = new Map();
    this.timers = new Map();
    for (const [name, cfg] of Object.entries(devices)) this.addDevice(name, cfg);
  }

  addDevice(name, { url }) {
    const client = new FieldDeviceClient(url, { name });
    this.clients.set(name, client);
    const state = this.ledger.state.devices[name] ??= { name };
    state.url = url;
    return client;
  }

  setDeviceUrl(name, url) {
    const client = this.clients.get(name);
    if (!client) return this.addDevice(name, { url });
    client.setUrl(url);
    this.ledger.state.devices[name] ??= { name };
    this.ledger.state.devices[name].url = url;
    this.ledger.persist();
    return client;
  }

  client(name) {
    const client = this.clients.get(name);
    if (!client) throw new Error(`未接入设备 ${name}`);
    return client;
  }

  /** 把台账登记的 planned/error 命令按确定性请求号发到设备（同号同动作幂等）。 */
  async dispatchPending() {
    const dispatched = [];
    for (const spec of this.ledger.pendingCommands()) {
      const client = this.clients.get(spec.device);
      const bucket = this.ledger.state.commands[spec.device] ??= {};
      const record = bucket[spec.id];
      if (!client) {
        if (record) record.phase = 'error';
        continue;
      }
      try {
        const { status, record: deviceRecord } = await client.postCommand({
          id: spec.id, verb: spec.verb, subject: spec.subject,
        });
        const merged = {
          ...(record ?? {}),
          ...(deviceRecord ?? {}),
          id: spec.id,
          verb: spec.verb,
          subject: spec.subject,
          ref: record?.ref ?? spec.ref ?? null,
          httpStatus: status,
          dispatchedAt: new Date().toISOString(),
        };
        bucket[spec.id] = merged;
        if (deviceRecord?.phase === 'observed' && deviceRecord.receipt) {
          this.ledger.reconcileCommand(spec.device, deviceRecord);
        }
        dispatched.push({ device: spec.device, id: spec.id, status, phase: merged.phase });
      } catch (error) {
        if (record) {
          record.phase = 'error';
          record.error = error.message;
        }
        dispatched.push({ device: spec.device, id: spec.id, error: error.message });
      }
    }
    await this.ledger.flush();
    return dispatched;
  }

  async syncDevice(name) {
    const ledger = this.ledger;
    const client = this.client(name);
    const devState = ledger.state.devices[name] ??= { name };
    const info = await client.device();
    Object.assign(devState, {
      url: client.baseUrl,
      source: info.source,
      role: info.role,
      wire: info.wire,
      boot: info.boot,
      tail: info.tail,
      lastSyncAt: new Date().toISOString(),
      lastError: null,
    });

    let cursor = devState.cursor;
    if (!cursor || cursor.boot !== info.boot) {
      // 设备重启换了 boot 代次：旧代游标作废，从新代 seq=1 追赶；
      // 已入账业务事实靠报告 key 幂等，不会重复。
      cursor = { boot: info.boot, after: 0 };
      devState.cursor = cursor;
    }

    let fetched = 0;
    let applied = 0;
    let deduped = 0;
    for (let page = 0; page < 64; page += 1) {
      let rows;
      try {
        rows = await client.events({ boot: cursor.boot, after: cursor.after, limit: 16, wire: info.wire });
      } catch (error) {
        if (error instanceof FieldError && error.status === 409 && error.body?.boot) {
          cursor = { boot: error.body.boot, after: 0 };
          devState.cursor = cursor;
          continue;
        }
        throw error;
      }
      if (!rows.length) break;
      for (const row of rows) {
        const result = ledger.ingestRow(name, { ...row, boot: cursor.boot }, {
          source: info.source, role: info.role, wire: info.wire,
          boot: cursor.boot, tail: info.tail, url: client.baseUrl,
        });
        fetched += 1;
        if (result.applied) applied += 1;
        else deduped += 1;
        cursor.after = row.seq;
      }
      if (rows.length < 16) break;
    }
    devState.cursor = cursor;

    // 命令阶段对账（设备重启后 accepted/observed 记录仍在状态文件里）。
    let commands = 0;
    try {
      const cmdBody = await client.commands();
      for (const rec of cmdBody?.records ?? []) {
        ledger.reconcileCommand(name, rec, info.source);
        commands += 1;
      }
    } catch (error) {
      devState.lastCommandError = error.message;
    }
    await ledger.flush();
    return { name, source: info.source, boot: info.boot, wire: info.wire, fetched, applied, deduped, commands, tail: info.tail };
  }

  async syncOnce() {
    const results = [];
    const errors = [];
    for (const name of this.clients.keys()) {
      try {
        results.push(await this.syncDevice(name));
      } catch (error) {
        const devState = this.ledger.state.devices[name] ??= { name };
        devState.lastSyncAt = new Date().toISOString();
        devState.lastError = error.message;
        errors.push({ device: name, error: error.message, status: error.status ?? null });
      }
    }
    await this.ledger.flush();
    return { synced: results, errors };
  }

  start(intervalMs = 1500) {
    if (!intervalMs || intervalMs <= 0) return;
    const tick = async () => {
      try {
        await this.syncOnce();
        await this.dispatchPending();
      } catch {
        // 轮询错误已记录在设备状态；下一拍重试。
      }
    };
    const timer = setInterval(tick, intervalMs);
    if (typeof timer.refresh === 'function') timer.refresh();
    this.timers.set('poll', timer);
  }

  stop() {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
}
