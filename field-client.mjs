// field-client.mjs —— 现场模拟器 HTTP 客户端（两台设备分别实例化，互不共享状态）
// 协议见 field-link.md：/device、/events（object|lines 两种 wire）、/commands、
// 以及演练面板 /panel/report、/panel/reboot（仅演练编排使用，业务工作台不代面板操作）。

export class FieldError extends Error {
  constructor(message, { status = 500, body = null } = {}) {
    super(message);
    this.name = 'FieldError';
    this.status = status;
    this.body = body;
  }
}

export class FieldDeviceClient {
  constructor(baseUrl, { name = null } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.name = name;
  }

  setUrl(url) {
    this.baseUrl = url.replace(/\/+$/, '');
  }

  async #request(path, options = {}) {
    let res;
    try {
      res = await fetch(this.baseUrl + path, {
        ...options,
        headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
      });
    } catch (cause) {
      throw new FieldError(`无法连接设备 ${this.baseUrl}${path}：${cause.message}`, { status: 502, cause });
    }
    const text = await res.text();
    let body = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    if (!res.ok) {
      const message = typeof body === 'object' && body?.error ? body.error : `设备返回 ${res.status}`;
      throw new FieldError(message, { status: res.status, body });
    }
    return { status: res.status, body, text };
  }

  device() {
    return this.#request('/device').then(r => r.body);
  }

  /**
   * 拉取事件并归一化为 [{seq,key,minute,kind,payload}]。
   * lines wire 每行是 [seq,kind,key,minute,payload]。
   */
  async events({ boot, after = 0, limit = 16, wire = 'object' }) {
    const q = new URLSearchParams({ boot: String(boot), after: String(after), limit: String(limit) });
    const { body, text } = await this.#request(`/events?${q}`);
    if (wire === 'lines') {
      return text.split('\n').map(line => line.trim()).filter(Boolean).map((line) => {
        const [seq, kind, key, minute, payload] = JSON.parse(line);
        return { seq, kind, key, minute, payload: payload ?? {} };
      });
    }
    return (body?.records ?? []).map(r => ({
      seq: r.seq, key: r.key, minute: r.minute, kind: r.kind, payload: r.payload ?? {},
    }));
  }

  postCommand({ id, verb, subject }) {
    return this.#request('/commands', {
      method: 'POST',
      body: JSON.stringify({ id, verb, subject }),
    }).then(r => ({ status: r.status, record: r.body }));
  }

  commands() {
    return this.#request('/commands').then(r => r.body);
  }

  // ---- 演练面板（模拟读头来件 / 重启 / 重发），仅 scenario 与测试使用 ----

  panelReport({ key, command = undefined }) {
    const payload = { key };
    if (command !== undefined) payload.command = command;
    return this.#request('/panel/report', { method: 'POST', body: JSON.stringify(payload) })
      .then(r => ({ status: r.status, row: r.body }));
  }

  reboot() {
    return this.#request('/panel/reboot', { method: 'POST', body: '{}' })
      .then(r => r.body);
  }
}

/** 启动一个 field-sim.mjs 子进程（端口 0），解析其首行回环地址。 */
export async function startSimulator({ configFile, stateFile, simEntry, spawn = null, nodeExec = process.execPath }) {
  const { spawn: defaultSpawn } = await import('node:child_process');
  const spawnFn = spawn ?? defaultSpawn;
  const child = spawnFn(nodeExec, [simEntry, configFile, stateFile, '0'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = [];
  let resolveReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    const timer = setTimeout(() => reject(new Error('模拟器启动超时')), 15000);
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.toString().split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lines.push(trimmed);
        try {
          const info = JSON.parse(trimmed);
          if (info.url) { clearTimeout(timer); resolve(info); }
        } catch { /* 非 JSON 行忽略 */ }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`模拟器提前退出 code=${code}: ${lines.join(' ')}`));
    });
  });
  const info = await ready;
  return {
    child,
    url: info.url,
    source: info.source,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill();
      });
    },
  };
}
