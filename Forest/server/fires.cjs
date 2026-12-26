'use strict';

const { sampleGroundZ } = require('./dem.cjs');
const { createHash } = require('node:crypto');
const FIRE_KINDS = {
  fire_smoke: { id: 'fire_smoke', label: '明火+浓烟', color: '#ff7043', z_offset_m: 0.0, capacity: 60 },
  fire: { id: 'fire', label: '明火', color: '#ffb74d', z_offset_m: 0.0, capacity: 60 },
  smoke: { id: 'smoke', label: '烟雾', color: '#90a4ae', z_offset_m: 0.0, capacity: 60 },
};

function httpError(message, statusCode = 400) {
  return Object.assign(Error(message), { statusCode });
}

module.exports = class Fires {
  constructor() {
    this.items = new Map();
    this.counter = 0;
    this.syncedSession = null;
    this.queue = Promise.resolve();
    this.syncing = null;
  }

  get kinds() {
    return Object.values(FIRE_KINDS).map(({ id, label, color, capacity }) => ({
      id,
      label,
      color,
      capacity,
    }));
  }

  list() {
    return [...this.items.values()];
  }

  get(id) {
    return this.items.get(id) ?? null;
  }

  async ensureSynced(sim) {
    if (!sim.state.connected) {
      if (this.syncedSession !== null) {
        this.items.clear();
        this.syncedSession = null;
      }
      return;
    }
    const session = sim.state.session_id;
    if (this.syncedSession === session) return;
    if (this.syncing && this.syncing.session === session) {
      await this.syncing.promise;
      return;
    }
    const promise = (async () => {
      const result = await sim.request('fire-list', {}, 15000);
      const existingByActor = new Map([...this.items.values()].map((item) => [item.actor, item]));
      const next = new Map();
      for (const entry of result.actors || []) {
        const kind = FIRE_KINDS[entry.kind];
        if (!kind) continue;
        const previous = existingByActor.get(entry.actor);
        const pos = entry.position.map((n) => Math.round(n * 100) / 100);

        const number = previous ? Number(previous.id.slice(2)) : ++this.counter;
        if (number > this.counter) this.counter = number;
        const id = previous?.id ?? `D-${String(number).padStart(3, '0')}`;
        next.set(id, {
          key: previous?.key ?? id,
          id,
          name: previous?.name ?? `${kind.label} ${String(number).padStart(2, '0')}`,
          kind: kind.id,
          kind_label: kind.label,
          actor: entry.actor,

          position: pos,
          camera: entry.camera || previous?.camera || null,
          created_at: previous?.created_at ?? new Date().toISOString(),
        });
      }
      this.items = next;
      this.syncedSession = session;
    })();
    this.syncing = { session, promise };
    try {
      await promise;
    } finally {
      if (this.syncing?.promise === promise) this.syncing = null;
    }
  }

  serialize(fn) {
    const task = this.queue.then(fn, fn);
    this.queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  async _spawnOne(kind, xy, sim, extra = {}) {
    const groundZ = sampleGroundZ(xy[0], xy[1]);
    if (groundZ === null) throw httpError('所选位置在森林地形之外，请点击林区地形范围内');

    const z = Math.round((groundZ + kind.z_offset_m) * 100) / 100;
    const spawned = await sim.request(
      'fire-spawn',
      {
        kind: kind.id,
        position: [xy[0], xy[1], z],
      },
      15000,
    );

    const number = ++this.counter;
    const id = `D-${String(number).padStart(3, '0')}`;
    const actualPos = (spawned.position || [xy[0], xy[1], z]).map((n) => Math.round(n * 100) / 100);
    const item = {
      id,
      name: `${kind.label} ${String(number).padStart(2, '0')}`,
      kind: kind.id,
      kind_label: kind.label,
      actor: spawned.actor,
      position: actualPos,
      camera: spawned.camera || null,
      created_at: new Date().toISOString(),
      ...extra,
    };
    this.items.set(id, item);
    return item;
  }
  snapshot() {
    const items = this.list();
    const revision = createHash('sha256')
      .update(JSON.stringify([this.syncedSession, items.map((p) => [p.actor, p.position, p.kind, p.key])]))
      .digest('hex');
    return { items, revision };
  }

  async state(sim) {
    return this.serialize(async () => {
      await this.ensureSynced(sim);
      return { ...this.snapshot(), connected: sim.state.connected, paused: sim.state.paused };
    });
  }

  async remove(item, sim) {
    const result = await sim.request('fire-remove', { actor: item.actor }, 15000);
    if (!result.removed) throw Error('场景对象已变化，请刷新场景');
    this.items.delete(item.id);
  }

  // Apply only differences. Preserve successful edits across a partial RPC failure.
  apply({ items, revision }, sim) {
    return this.serialize(async () => {
      if (!sim.state.connected || sim.state.paused) throw httpError('请先启动并运行仿真', 503);
      await this.ensureSynced(sim);
      const current = this.snapshot();
      if (revision !== current.revision) throw httpError('场景版本已变化，请重新读取并核对变更', 409);
      if (!Array.isArray(items) || items.length > 180) throw Error('场景最多 180 个标记');
      const wanted = new Map(),
        counts = new Map();
      for (const p of items) {
        if (
          typeof p?.key !== 'string' ||
          !p.key ||
          p.key.length > 80 ||
          wanted.has(p.key) ||
          !Object.hasOwn(FIRE_KINDS, p.kind) ||
          !Array.isArray(p.position) ||
          sampleGroundZ(...p.position.slice(0, 2)) === null
        )
          throw Error('场景含重复标识、未知类型或地形外坐标');
        counts.set(p.kind, (counts.get(p.kind) || 0) + 1);
        if (counts.get(p.kind) > 60) throw Error('每种标记最多 60 个');
        wanted.set(p.key, p);
      }
      const failures = [];
      for (const old of current.items) {
        const key = old.key,
          next = wanted.get(key);
        if (
          next &&
          next.kind === old.kind &&
          Math.hypot(...next.position.slice(0, 2).map((n, i) => n - old.position[i])) < 0.05
        ) {
          wanted.delete(key);
          continue;
        }
        try {
          await this.remove(old, sim);
        } catch (e) {
          failures.push({ key, error: e.message });
          wanted.delete(key);
        }
      }
      for (const [key, p] of wanted) {
        try {
          await this._spawnOne(FIRE_KINDS[p.kind], p.position, sim, { key });
        } catch (e) {
          failures.push({ key, error: e.message });
        }
      }
      return { ...this.snapshot(), failures };
    });
  }

  // Only the simulation adapter can compare a reported location with world entities.
  // 第 6 步（12-20）：投放灭火弹前认领最近的火点（35 m 内），从清单移除；UE 侧由 forestuav.fx extinguish 渐灭。
  // 投放失败时调用 forgetSync() 让下次读取重新与 UE 对齐。
  claimNearest(position, sim) {
    return this.serialize(async () => {
      await this.ensureSynced(sim);
      const distance = (p) => Math.hypot(position[0] - p.position[0], position[1] - p.position[1]);
      const nearest = this.list()
        .filter((p) => distance(p) < 35)
        .sort((a, b) => distance(a) - distance(b))[0];
      if (nearest) this.items.delete(nearest.id);
      return nearest ?? null;
    });
  }
  forgetSync() {
    this.syncedSession = null;
  }
  resolveEffect(position, sim) {
    return this.serialize(async () => {
      await this.ensureSynced(sim);
      const distance = (p) => Math.hypot(position[0] - p.position[0], position[1] - p.position[1]);
      const nearest = this.list()
        .filter((p) => distance(p) < 35)
        .sort((a, b) => distance(a) - distance(b))[0];
      if (nearest) await this.remove(nearest, sim);
    });
  }
};
