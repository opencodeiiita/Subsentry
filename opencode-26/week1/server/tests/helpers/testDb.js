import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { vi } from 'vitest';
import { AlertRule } from '../../src/models/AlertRule.js';
import { GmailToken } from '../../src/models/GmailToken.js';
import { Subscription } from '../../src/models/Subscription.js';
import { SubscriptionCandidate } from '../../src/models/SubscriptionCandidate.js';

function assertValidObjectIdFilters(filter = {}) {
  if (filter._id !== undefined && !mongoose.isValidObjectId(filter._id)) {
    throw new mongoose.Error.CastError('ObjectId', filter._id, '_id');
  }
}

function matchesFilter(doc, filter = {}) {
  assertValidObjectIdFilters(filter);
  return Object.entries(filter).every(([key, cond]) => {
    const val = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof RegExp)) {
      if ('$ne' in cond) return val !== cond.$ne;
      if ('$in' in cond) return cond.$in.includes(val);
      if ('$gte' in cond && !(new Date(val) >= new Date(cond.$gte))) return false;
      if ('$lte' in cond && !(new Date(val) <= new Date(cond.$lte))) return false;
      if ('$regex' in cond) return new RegExp(cond.$regex).test(String(val ?? ''));
      if ('$gte' in cond || '$lte' in cond) return true;
    }
    if (key === '_id') return String(val) === String(cond);
    return val === cond;
  });
}

function makeQuery(executor) {
  const opts = { sortSpec: null };
  const query = {
    sort(spec) {
      opts.sortSpec = spec;
      return query;
    },
    select() {
      return query;
    },
    lean() {
      return query;
    },
    then(resolve, reject) {
      return executor(opts).then(resolve, reject);
    },
  };
  return query;
}

function monthlyCost(doc) {
  if (doc.billingCycle === 'yearly') return doc.amount / 12;
  if (doc.billingCycle === 'weekly') return doc.amount * 4;
  return doc.amount;
}

function runSubscriptionAggregation(docs, pipeline) {
  const matchStage = pipeline.find((s) => s.$match)?.$match || {};
  const matched = docs.filter((d) => matchesFilter(d, matchStage));
  const groupSpec = pipeline.find((s) => s.$group)?.$group;
  const projectSpec = pipeline.find((s) => s.$project)?.$project || {};
  const limitCount = pipeline.find((s) => s.$limit)?.$limit;

  if (!groupSpec || groupSpec._id === null) {
    if (matched.length === 0) return [];
    const totalMonthly = matched.reduce((sum, d) => sum + monthlyCost(d), 0);
    return [{
      monthlySpend: Math.round(totalMonthly * 100) / 100,
      yearlySpend: Math.round(totalMonthly * 12 * 100) / 100,
      activeCount: matched.filter((d) => d.status === 'active').length,
      trialCount: matched.filter((d) => Boolean(d.isTrial)).length,
    }];
  }

  const buckets = new Map();
  for (const doc of matched) {
    const key = doc.category || 'other';
    const current = buckets.get(key) || { _id: key, count: 0, spend: 0 };
    current.count += 1;
    current.spend += monthlyCost(doc);
    buckets.set(key, current);
  }

  let rows = [...buckets.values()].sort((a, b) => b.spend - a.spend);
  if (typeof limitCount === 'number') rows = rows.slice(0, limitCount);
  return rows.map((r) => ({
    _id: r._id,
    category: projectSpec.category ? r._id : undefined,
    spend: Math.round(r.spend * 100) / 100,
    percentage: 0,
  }));
}

export function setupTestDb() {
  const stores = new Map([
    [Subscription, []],
    [SubscriptionCandidate, []],
    [AlertRule, []],
    [GmailToken, []],
  ]);

  const attachModel = (Model) => {
    const rows = stores.get(Model);

    vi.spyOn(Model, 'find').mockImplementation((filter = {}) =>
      makeQuery(async ({ sortSpec }) => {
        const res = rows.filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
        if (sortSpec?.renewalDate) {
          res.sort((a, b) => sortSpec.renewalDate * (new Date(a.renewalDate) - new Date(b.renewalDate)));
        }
        return res;
      })
    );

    vi.spyOn(Model, 'findOne').mockImplementation(async (filter = {}) => {
      const found = rows.find((d) => matchesFilter(d, filter));
      if (!found) return null;
      return Object.assign(found, {
        save: async () => found,
      });
    });

    vi.spyOn(Model, 'findOneAndUpdate').mockImplementation(async (filter = {}, update = {}, opts = {}) => {
      let target = rows.find((d) => matchesFilter(d, filter));
      const fields = update.$set || update;
      if (!target && opts.upsert) {
        target = { _id: new mongoose.Types.ObjectId().toString(), createdAt: new Date(), ...filter, ...fields };
        rows.push(target);
      } else if (target) {
        Object.assign(target, fields);
      }
      return target ? { ...target } : null;
    });

    vi.spyOn(Model, 'findOneAndDelete').mockImplementation(async (filter = {}) => {
      const idx = rows.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return null;
      const [removed] = rows.splice(idx, 1);
      return removed;
    });

    vi.spyOn(Model, 'deleteOne').mockImplementation(async (filter = {}) => {
      const idx = rows.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      rows.splice(idx, 1);
      return { deletedCount: 1 };
    });

    vi.spyOn(Model, 'create').mockImplementation(async (doc) => {
      const entry = { _id: new mongoose.Types.ObjectId().toString(), createdAt: new Date(), ...doc };
      rows.push(entry);
      return entry;
    });
  };

  for (const Model of stores.keys()) attachModel(Model);

  vi.spyOn(Subscription.prototype, 'save').mockImplementation(async function saveSub() {
    const rows = stores.get(Subscription);
    const plain = this.toObject();
    plain._id = String(plain._id || new mongoose.Types.ObjectId());
    plain.createdAt = plain.createdAt || new Date();
    const existingIdx = rows.findIndex((d) => String(d._id) === plain._id);
    if (existingIdx >= 0) rows[existingIdx] = plain;
    else rows.push(plain);
    return plain;
  });

  vi.spyOn(Subscription, 'aggregate').mockImplementation(async (pipeline) =>
    runSubscriptionAggregation(stores.get(Subscription), pipeline)
  );

  return {
    stores,
    clear() {
      for (const rows of stores.values()) rows.length = 0;
    },
    seed(Model, doc) {
      const entry = { _id: new mongoose.Types.ObjectId().toString(), createdAt: new Date(), ...doc };
      stores.get(Model).push(entry);
      return entry;
    },
  };
}

export function createJwtIssuer() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const b64 = (v) =>
    Buffer.from(JSON.stringify(v)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  const sign = (sub, expOffsetSec = 300, key = privateKey) => {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT', cat: 'cl_B7d4PD111AAA' })}.${b64({
      sub,
      iss: 'https://clerk.example.com',
      iat: now - 10,
      nbf: now - 10,
      exp: now + expOffsetSec,
    })}`;
    const sig = crypto.sign('RSA-SHA256', Buffer.from(input), key).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    return `${input}.${sig}`;
  };

  return { publicKey, sign };
}
