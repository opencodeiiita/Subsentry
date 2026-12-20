import mongoose from 'mongoose';
import { vi } from 'vitest';
import { AlertRule } from '../../src/models/AlertRule.js';
import { GmailToken } from '../../src/models/GmailToken.js';
import { Subscription } from '../../src/models/Subscription.js';
import { SubscriptionCandidate } from '../../src/models/SubscriptionCandidate.js';

const collections = new Map([
  ['subscriptions', []],
  ['alertrules', []],
  ['gmailtokens', []],
  ['subscriptioncandidates', []],
]);

function getCollection(name) {
  if (!collections.has(name)) {
    collections.set(name, []);
  }
  return collections.get(name);
}

function normalizeValue(val) {
  if (val instanceof mongoose.Types.ObjectId) {
    return val.toString();
  }
  if (val instanceof Date) {
    return val.getTime();
  }
  return val;
}

function matchesFilter(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '_id' && cond !== undefined && !mongoose.isValidObjectId(cond)) {
      throw new mongoose.Error.CastError('ObjectId', cond, '_id');
    }

    const docVal = normalizeValue(doc[key]);

    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !(cond instanceof RegExp)) {
      if ('$ne' in cond && docVal === normalizeValue(cond.$ne)) return false;
      if ('$in' in cond && !cond.$in.map(normalizeValue).includes(docVal)) return false;
      if ('$gt' in cond && !(docVal > normalizeValue(cond.$gt))) return false;
      if ('$gte' in cond && !(docVal >= normalizeValue(cond.$gte))) return false;
      if ('$lt' in cond && !(docVal < normalizeValue(cond.$lt))) return false;
      if ('$lte' in cond && !(docVal <= normalizeValue(cond.$lte))) return false;
      if ('$regex' in cond) {
        const re = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, cond.$options || '');
        if (!re.test(String(doc[key] ?? ''))) return false;
      }
      continue;
    }

    if (cond instanceof RegExp) {
      if (!cond.test(String(doc[key] ?? ''))) return false;
      continue;
    }

    if (docVal !== normalizeValue(cond)) {
      return false;
    }
  }
  return true;
}

function evalExpr(doc, expr) {
  if (typeof expr === 'string' && expr.startsWith('$')) {
    return doc[expr.slice(1)];
  }
  if (expr === null || typeof expr !== 'object') {
    return expr;
  }
  if ('$eq' in expr) {
    const [a, b] = expr.$eq;
    return normalizeValue(evalExpr(doc, a)) === normalizeValue(evalExpr(doc, b));
  }
  if ('$cond' in expr) {
    const [condExpr, thenVal, elseVal] = expr.$cond;
    return evalExpr(doc, condExpr) ? evalExpr(doc, thenVal) : evalExpr(doc, elseVal);
  }
  if ('$switch' in expr) {
    for (const branch of expr.$switch.branches || []) {
      if (evalExpr(doc, branch.case)) {
        return evalExpr(doc, branch.then);
      }
    }
    return evalExpr(doc, expr.$switch.default);
  }
  if ('$divide' in expr) {
    const [a, b] = expr.$divide;
    return Number(evalExpr(doc, a)) / Number(evalExpr(doc, b));
  }
  if ('$multiply' in expr) {
    const [a, b] = expr.$multiply;
    return Number(evalExpr(doc, a)) * Number(evalExpr(doc, b));
  }
  if ('$round' in expr) {
    const [valExpr, places = 0] = expr.$round;
    const factor = 10 ** places;
    return Math.round(Number(evalExpr(doc, valExpr)) * factor) / factor;
  }
  if ('$literal' in expr) {
    return expr.$literal;
  }
  return expr;
}

function runAggregate(rows, pipeline) {
  let current = rows.map((r) => ({ ...r }));

  for (const stage of pipeline) {
    if ('$match' in stage) {
      current = current.filter((doc) => matchesFilter(doc, stage.$match));
    } else if ('$group' in stage) {
      const { _id: groupKey, ...accums } = stage.$group;
      const groups = new Map();

      for (const doc of current) {
        const keyVal = groupKey === null ? null : evalExpr(doc, groupKey);
        const mapKey = JSON.stringify(keyVal);
        if (!groups.has(mapKey)) {
          const init = { _id: keyVal };
          for (const field of Object.keys(accums)) init[field] = 0;
          groups.set(mapKey, init);
        }
        const accDoc = groups.get(mapKey);
        for (const [field, op] of Object.entries(accums)) {
          if (op && typeof op === 'object' && '$sum' in op) {
            accDoc[field] += Number(evalExpr(doc, op.$sum)) || 0;
          }
        }
      }
      current = Array.from(groups.values());
    } else if ('$sort' in stage) {
      const entries = Object.entries(stage.$sort);
      current.sort((a, b) => {
        for (const [field, dir] of entries) {
          const va = normalizeValue(a[field]);
          const vb = normalizeValue(b[field]);
          if (va < vb) return -1 * dir;
          if (va > vb) return 1 * dir;
        }
        return 0;
      });
    } else if ('$limit' in stage) {
      current = current.slice(0, stage.$limit);
    } else if ('$project' in stage) {
      current = current.map((doc) => {
        const projected = {};
        if (stage.$project._id !== 0 && '_id' in doc) {
          projected._id = doc._id;
        }
        for (const [field, spec] of Object.entries(stage.$project)) {
          if (field === '_id' && spec === 0) continue;
          if (spec === 1) {
            projected[field] = doc[field];
          } else {
            projected[field] = evalExpr(doc, spec);
          }
        }
        return projected;
      });
    }
  }

  return current;
}

function makeQuery(rowsPromise, Model, isSingle = false) {
  let sortSpec = null;
  let selectSpec = null;
  let leanMode = false;

  const applyModifiers = async () => {
    let result = await rowsPromise();

    const applySelect = (obj) => {
      if (!obj || !selectSpec) return obj;
      if (typeof selectSpec === 'string') {
        const parts = selectSpec.split(/\s+/).filter(Boolean);
        const excludes = parts.filter((p) => p.startsWith('-')).map((p) => p.slice(1));
        if (excludes.length > 0) {
          const copy = { ...obj };
          for (const ex of excludes) delete copy[ex];
          return copy;
        }
      } else if (typeof selectSpec === 'object') {
        const copy = { _id: obj._id };
        for (const [k, v] of Object.entries(selectSpec)) {
          if (v) copy[k] = obj[k];
        }
        return copy;
      }
      return obj;
    };

    const hydrate = (raw) => {
      if (!raw) return null;
      const selected = applySelect(raw);
      if (leanMode) return selected;
      const instance = new Model(selected);
      instance._id = raw._id;
      instance.isNew = false;
      return instance;
    };

    if (isSingle) {
      return hydrate(result);
    }

    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      result = [...result].sort((a, b) => {
        for (const [field, dir] of entries) {
          const va = normalizeValue(a[field]);
          const vb = normalizeValue(b[field]);
          if (va < vb) return -1 * dir;
          if (va > vb) return 1 * dir;
        }
        return 0;
      });
    }

    return result.map(hydrate);
  };

  const query = {
    sort(spec) {
      sortSpec = spec;
      return query;
    },
    select(spec) {
      selectSpec = spec;
      return query;
    },
    lean() {
      leanMode = true;
      return query;
    },
    then(resolve, reject) {
      return applyModifiers().then(resolve, reject);
    },
    catch(reject) {
      return applyModifiers().catch(reject);
    },
  };

  return query;
}

function bindModelToMemory(Model, collectionName, projectionArgIndex = true) {
  const rows = () => getCollection(collectionName);

  vi.spyOn(Model.prototype, 'save').mockImplementation(async function saveMock() {
    await this.validate();
    const list = rows();
    const plain = this.toObject({ virtuals: false });
    if (!plain._id) {
      plain._id = new mongoose.Types.ObjectId();
      this._id = plain._id;
    }
    const now = new Date();
    if (!plain.createdAt) plain.createdAt = now;
    plain.updatedAt = now;

    const existingIdx = list.findIndex((d) => String(d._id) === String(plain._id));
    if (existingIdx >= 0) {
      list[existingIdx] = plain;
    } else {
      list.push(plain);
    }
    this.isNew = false;
    return this;
  });

  vi.spyOn(Model, 'create').mockImplementation(async (doc) => {
    const instance = new Model(doc);
    return instance.save();
  });

  vi.spyOn(Model, 'find').mockImplementation((filter = {}, projection = null) => {
    const q = makeQuery(async () => rows().filter((d) => matchesFilter(d, filter)), Model, false);
    if (projection && projectionArgIndex) {
      q.select(projection);
    }
    return q;
  });

  vi.spyOn(Model, 'findOne').mockImplementation((filter = {}) =>
    makeQuery(async () => rows().find((d) => matchesFilter(d, filter)) || null, Model, true)
  );

  vi.spyOn(Model, 'findOneAndDelete').mockImplementation(async (filter = {}) => {
    const list = rows();
    const idx = list.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return null;
    const [deleted] = list.splice(idx, 1);
    const instance = new Model(deleted);
    instance._id = deleted._id;
    instance.isNew = false;
    return instance;
  });

  vi.spyOn(Model, 'deleteOne').mockImplementation(async (filter = {}) => {
    const list = rows();
    const idx = list.findIndex((d) => matchesFilter(d, filter));
    if (idx === -1) return { acknowledged: true, deletedCount: 0 };
    list.splice(idx, 1);
    return { acknowledged: true, deletedCount: 1 };
  });

  vi.spyOn(Model, 'findOneAndUpdate').mockImplementation(async (filter = {}, update = {}, options = {}) => {
    const list = rows();
    const idx = list.findIndex((d) => matchesFilter(d, filter));
    const setPayload = update.$set ? { ...update.$set } : { ...update };

    if (idx === -1) {
      if (!options.upsert) return null;
      const instance = new Model({ ...filter, ...setPayload });
      await instance.save();
      return instance;
    }

    const updated = { ...list[idx], ...setPayload, updatedAt: new Date() };
    const instance = new Model(updated);
    instance._id = list[idx]._id;
    if (options.runValidators) {
      await instance.validate();
    }
    list[idx] = instance.toObject({ virtuals: false });
    list[idx]._id = instance._id;
    return instance;
  });

  vi.spyOn(Model, 'aggregate').mockImplementation(async (pipeline = []) =>
    runAggregate(rows(), pipeline)
  );
}

export async function setupTestDb() {
  if (process.env.USE_LIVE_MONGO === 'true' && process.env.MONGO_URI) {
    await mongoose.connect(process.env.MONGO_URI);
    return { mode: 'live-mongo' };
  }

  bindModelToMemory(Subscription, 'subscriptions');
  bindModelToMemory(AlertRule, 'alertrules');
  bindModelToMemory(GmailToken, 'gmailtokens');
  bindModelToMemory(SubscriptionCandidate, 'subscriptioncandidates');
  return { mode: 'in-memory' };
}

export async function clearTestDb() {
  if (process.env.USE_LIVE_MONGO === 'true' && mongoose.connection.readyState === 1) {
    for (const col of Object.values(mongoose.connection.collections)) {
      await col.deleteMany({});
    }
    return;
  }
  for (const list of collections.values()) {
    list.length = 0;
  }
}

export async function teardownTestDb() {
  if (process.env.USE_LIVE_MONGO === 'true' && mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }
  vi.restoreAllMocks();
}
