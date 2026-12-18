import mongoose from 'mongoose';
import { Subscription } from '../../src/models/Subscription.js';
import { AlertRule } from '../../src/models/AlertRule.js';
import { GmailToken } from '../../src/models/GmailToken.js';

/**
 * Hermetic in-memory Mongoose test database helper.
 * Runs completely offline in CI without requiring an external MongoDB daemon
 * or downloading binaries, while preserving real Mongoose ObjectId semantics,
 * query filters, sorting, projections, upserts, and aggregation pipelines.
 */

function toComparable(val) {
  if (val instanceof mongoose.Types.ObjectId) return val.toString();
  if (val instanceof Date) return val.getTime();
  return val;
}

function matchesCondition(docVal, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    for (const [op, target] of Object.entries(cond)) {
      const a = toComparable(docVal);
      if (op === '$ne' && a === toComparable(target)) return false;
      if (op === '$in' && !target.map(toComparable).includes(a)) return false;
      if (op === '$nin' && target.map(toComparable).includes(a)) return false;
      if (op === '$gte' && !(a >= toComparable(target))) return false;
      if (op === '$gt' && !(a > toComparable(target))) return false;
      if (op === '$lte' && !(a <= toComparable(target))) return false;
      if (op === '$lt' && !(a < toComparable(target))) return false;
    }
    return true;
  }
  return toComparable(docVal) === toComparable(cond);
}

function matchesQuery(doc, query = {}) {
  for (const [key, cond] of Object.entries(query)) {
    if (!matchesCondition(doc[key], cond)) return false;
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
    const [left, right] = expr.$eq;
    return toComparable(evalExpr(doc, left)) === toComparable(evalExpr(doc, right));
  }
  if ('$cond' in expr) {
    const [cond, ifTrue, ifFalse] = expr.$cond;
    return evalExpr(doc, cond) ? evalExpr(doc, ifTrue) : evalExpr(doc, ifFalse);
  }
  if ('$divide' in expr) {
    const [num, den] = expr.$divide;
    return Number(evalExpr(doc, num)) / Number(evalExpr(doc, den));
  }
  if ('$multiply' in expr) {
    return expr.$multiply.reduce((acc, item) => acc * Number(evalExpr(doc, item)), 1);
  }
  if ('$round' in expr) {
    const [val, places = 0] = expr.$round;
    const factor = 10 ** places;
    return Math.round(Number(evalExpr(doc, val)) * factor) / factor;
  }
  if ('$literal' in expr) {
    return expr.$literal;
  }
  if ('$switch' in expr) {
    const { branches, default: fallback } = expr.$switch;
    for (const branch of branches) {
      if (evalExpr(doc, branch.case)) {
        return evalExpr(doc, branch.then);
      }
    }
    return evalExpr(doc, fallback);
  }
  return expr;
}

function runAggregate(docs, pipeline) {
  let current = docs.map((d) => ({ ...d }));

  for (const stage of pipeline) {
    if (stage.$match) {
      current = current.filter((doc) => matchesQuery(doc, stage.$match));
    } else if (stage.$group) {
      const { _id: idExpr, ...accumulators } = stage.$group;
      const groups = new Map();

      for (const doc of current) {
        const groupKeyVal = idExpr === null ? null : evalExpr(doc, idExpr);
        const mapKey = JSON.stringify(groupKeyVal);
        if (!groups.has(mapKey)) {
          const init = { _id: groupKeyVal };
          for (const field of Object.keys(accumulators)) {
            init[field] = 0;
          }
          groups.set(mapKey, init);
        }
        const acc = groups.get(mapKey);
        for (const [field, opObj] of Object.entries(accumulators)) {
          if ('$sum' in opObj) {
            acc[field] += Number(evalExpr(doc, opObj.$sum)) || 0;
          }
        }
      }
      current = Array.from(groups.values());
    } else if (stage.$sort) {
      const entries = Object.entries(stage.$sort);
      current.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = toComparable(a[field]);
          const bv = toComparable(b[field]);
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    } else if (stage.$limit !== undefined) {
      current = current.slice(0, stage.$limit);
    } else if (stage.$project) {
      current = current.map((doc) => {
        const out = {};
        if (stage.$project._id !== 0 && '_id' in doc) {
          out._id = doc._id;
        }
        for (const [field, spec] of Object.entries(stage.$project)) {
          if (field === '_id' && spec === 0) continue;
          if (spec === 1) {
            out[field] = doc[field];
          } else {
            out[field] = evalExpr(doc, spec);
          }
        }
        return out;
      });
    }
  }

  return current;
}

function makeQuery(execFn) {
  let sortSpec = null;
  let selectSpec = null;
  let isLean = false;

  const queryObj = {
    sort(spec) {
      sortSpec = spec;
      return queryObj;
    },
    select(spec) {
      selectSpec = spec;
      return queryObj;
    },
    lean() {
      isLean = true;
      return queryObj;
    },
    async exec() {
      let result = await execFn({ sortSpec, selectSpec, isLean });
      return result;
    },
    then(resolve, reject) {
      return queryObj.exec().then(resolve, reject);
    },
  };
  return queryObj;
}

function overrideMethod(target, key, impl) {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : null;
  Object.defineProperty(target, key, {
    value: impl,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  return () => {
    if (hadOwn && prevDesc) {
      Object.defineProperty(target, key, prevDesc);
    } else {
      delete target[key];
    }
  };
}

function createCollectionHarness(Model) {
  const store = new Map();

  function hydrate(raw) {
    const doc = new Model(raw);
    doc._id = raw._id;
    doc.createdAt = raw.createdAt;
    doc.updatedAt = raw.updatedAt;
    doc.isNew = false;
    return doc;
  }

  function persistDoc(doc) {
    const now = new Date();
    const plain = doc.toObject ? doc.toObject() : { ...doc };
    const id = plain._id ? new mongoose.Types.ObjectId(plain._id) : new mongoose.Types.ObjectId();
    const existing = store.get(id.toString());
    const record = {
      ...plain,
      _id: id,
      createdAt: existing?.createdAt || plain.createdAt || now,
      updatedAt: now,
    };
    store.set(id.toString(), record);
    return hydrate(record);
  }

  const restorers = [
    overrideMethod(Model.prototype, 'save', async function saveMock() {
      await this.validate();
      return persistDoc(this);
    }),

    overrideMethod(Model, 'create', async (data) => {
      const doc = new Model(data);
      await doc.validate();
      return persistDoc(doc);
    }),

    overrideMethod(Model, 'find', (query = {}, projection = null) =>
      makeQuery(async ({ sortSpec, selectSpec, isLean }) => {
        let rows = Array.from(store.values()).filter((doc) => matchesQuery(doc, query));

        if (sortSpec) {
          const entries = Object.entries(sortSpec);
          rows.sort((a, b) => {
            for (const [field, dir] of entries) {
              const av = toComparable(a[field]);
              const bv = toComparable(b[field]);
              if (av < bv) return -1 * dir;
              if (av > bv) return 1 * dir;
            }
            return 0;
          });
        }

        const applyFields = (row) => {
          const obj = isLean ? { ...row } : hydrate(row);
          if (projection && typeof projection === 'object') {
            const picked = { _id: row._id };
            for (const [k, v] of Object.entries(projection)) {
              if (v) picked[k] = row[k];
            }
            return picked;
          }
          if (typeof selectSpec === 'string' && selectSpec === '-__v' && isLean) {
            delete obj.__v;
          }
          return obj;
        };

        return rows.map(applyFields);
      }),
    ),

    overrideMethod(Model, 'findOne', (query = {}) =>
      makeQuery(async ({ isLean }) => {
        if (query._id !== undefined && !mongoose.isValidObjectId(query._id)) {
          throw new mongoose.Error.CastError('ObjectId', query._id, '_id');
        }
        const found = Array.from(store.values()).find((doc) => matchesQuery(doc, query));
        if (!found) return null;
        return isLean ? { ...found } : hydrate(found);
      }),
    ),

    overrideMethod(Model, 'findOneAndUpdate', (query = {}, update = {}, options = {}) =>
      makeQuery(async () => {
        const existing = Array.from(store.values()).find((doc) => matchesQuery(doc, query));
        const patch = update.$set ? { ...update.$set } : { ...update };
        if (!existing) {
          if (!options.upsert) return null;
          const doc = new Model({ ...query, ...patch });
          await doc.validate();
          return persistDoc(doc);
        }
        const merged = { ...existing, ...patch, _id: existing._id, updatedAt: new Date() };
        const doc = hydrate(merged);
        await doc.validate();
        store.set(existing._id.toString(), merged);
        return options.new ? hydrate(merged) : hydrate(existing);
      }),
    ),

    overrideMethod(Model, 'findOneAndDelete', (query = {}) =>
      makeQuery(async () => {
        if (query._id !== undefined && !mongoose.isValidObjectId(query._id)) {
          throw new mongoose.Error.CastError('ObjectId', query._id, '_id');
        }
        const found = Array.from(store.values()).find((doc) => matchesQuery(doc, query));
        if (!found) return null;
        store.delete(found._id.toString());
        return hydrate(found);
      }),
    ),

    overrideMethod(Model, 'deleteOne', async (query = {}) => {
      const found = Array.from(store.values()).find((doc) => matchesQuery(doc, query));
      if (!found) return { acknowledged: true, deletedCount: 0 };
      store.delete(found._id.toString());
      return { acknowledged: true, deletedCount: 1 };
    }),

    overrideMethod(Model, 'deleteMany', async (query = {}) => {
      let deletedCount = 0;
      for (const [key, doc] of store.entries()) {
        if (matchesQuery(doc, query)) {
          store.delete(key);
          deletedCount += 1;
        }
      }
      return { acknowledged: true, deletedCount };
    }),

    overrideMethod(Model, 'aggregate', async (pipeline = []) => {
      return runAggregate(Array.from(store.values()), pipeline);
    }),
  ];

  return {
    store,
    clear: () => store.clear(),
    restore: () => restorers.forEach((fn) => fn()),
  };
}

let activeHarnesses = [];

export async function connectTestDb() {
  if (process.env.TEST_MONGODB_URI) {
    await mongoose.connect(process.env.TEST_MONGODB_URI);
    return;
  }
  activeHarnesses = [
    createCollectionHarness(Subscription),
    createCollectionHarness(AlertRule),
    createCollectionHarness(GmailToken),
  ];
}

export async function clearTestDb() {
  if (process.env.TEST_MONGODB_URI) {
    await Promise.all([
      Subscription.deleteMany({}),
      AlertRule.deleteMany({}),
      GmailToken.deleteMany({}),
    ]);
    return;
  }
  for (const harness of activeHarnesses) {
    harness.clear();
  }
}

export async function disconnectTestDb() {
  if (process.env.TEST_MONGODB_URI) {
    await mongoose.disconnect();
    return;
  }
  for (const harness of activeHarnesses) {
    harness.restore();
  }
  activeHarnesses = [];
}
