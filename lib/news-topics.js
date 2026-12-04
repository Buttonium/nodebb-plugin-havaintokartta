'use strict';

const { db } = require('./nodebb');
const { getConfig } = require('./config');
const { requireApiKey } = require('./auth');
const { apiWriteLimiter } = require('./rate-limit');
const errors = require('./errors');
const privileges = require.main.require('./src/privileges');

// The stock Write API copies the request body into its post data. Symbols
// survive those copies and cannot be supplied by an ordinary HTTP client.
const requestKey = Symbol('Hub news topic');
const approvedQueueKey = Symbol('approved Hub news topic');
const keyPattern = /^[a-f0-9]{64}$/;
const pending = 'Discussion creation is pending.';
const restored = 'The original discussion was restored. This replacement is no longer needed.';

function isTopicId(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

function recordKey(key) {
  return `havaintokartta:news-topic:${key}`;
}

// NodeBB increments this field atomically in the database, across workers.
// Never expire an uncertain claim: the original write can still complete.
async function claim(key, field) {
  if (await db.incrObjectField(recordKey(key), field) !== 1) {
    throw errors.conflict(pending);
  }
}

// A restored topic consumes the same claim a replacement would use. In
// particular, an already queued request cannot later publish a second topic.
async function reusePrevious(key, previousTid, phase) {
  if (!previousTid) return false;
  const topic = await db.getObject(`topic:${previousTid}`);
  if (!topic || Number(topic.deleted) === 1) return false;
  await claim(key, phase);
  await db.setObject(recordKey(key), { tid: previousTid, completed: 1, existing: 1 });
  return true;
}

async function beforeQueueSave(entry) {
  const operation = entry.data[requestKey];
  if (operation && entry.type === 'topic') {
    await claim(operation.key, 'submission');
    entry.hubNewsKey = operation.key;
    if (operation.previousTid) {
      entry.hubPreviousTid = operation.previousTid;
      await db.setObjectField(recordKey(operation.key), 'queuedPreviousTid', operation.previousTid);
    }
  }
  return entry;
}

async function beforeQueueSubmit(payload) {
  const entry = payload.data;
  // NodeBB separates its queue record from user-supplied post data. Only a
  // marker on the queue record can authorize resuming a moderated submission.
  if (entry.type === 'topic' && keyPattern.test(entry.hubNewsKey)) {
    const key = entry.hubNewsKey;
    const previousTid = entry.hubPreviousTid;
    if (previousTid) {
      const record = await db.getObject(recordKey(key));
      if (Number(record?.existing) === 1 ||
          (!Number(record?.approval) && await reusePrevious(key, previousTid, 'approval'))) {
        await require.main.require('./src/posts').removeFromQueue(entry.id);
        throw errors.conflict(restored);
      }
    }
    entry.data[approvedQueueKey] = { key, previousTid, queueId: entry.id };
  }
  return payload;
}

async function onQueueRemoval({ data: entry }) {
  if (entry.type === 'topic' && keyPattern.test(entry.hubNewsKey)) {
    await db.setObjectField(recordKey(entry.hubNewsKey), 'rejected', 1);
  }
}

async function beforeTopicCreate(payload) {
  const queuedOperation = payload.data[approvedQueueKey];
  const operation = queuedOperation || payload.data[requestKey];
  if (operation) {
    const { key, previousTid } = operation;
    const phase = queuedOperation ? 'approval' : 'submission';
    if (await reusePrevious(key, previousTid, phase)) {
      if (queuedOperation) await require.main.require('./src/posts').removeFromQueue(queuedOperation.queueId);
      throw errors.conflict(restored);
    }
    await claim(key, phase);
    // Core has validated the post and allocated a tid, but has not written the
    // topic yet. Persist that exact tid before allowing the write to proceed.
    await db.setObjectField(recordKey(key), 'tid', payload.topic.tid);
  }
  return payload;
}

async function afterTopicPost(payload) {
  const operation = payload.data[approvedQueueKey] || payload.data[requestKey];
  if (operation) {
    await db.setObjectField(recordKey(operation.key), 'completed', 1);
  }
}

async function completedTopic(key, record) {
  if (!record.tid) return null;
  const topic = await db.getObject(`topic:${record.tid}`);
  if (Number(record.completed) !== 1) {
    // The creator may have died before the final hook. A bare topic hash is
    // written before its main post. Wait for a matching main post to exist.
    const pid = topic?.mainPid;
    if (!(Number(pid) > 0)) return null;
    const tid = await db.getObjectField(`post:${pid}`, 'tid');
    if (String(tid) !== String(record.tid)) return null;
    await db.setObjectField(recordKey(key), 'completed', 1);
  }
  if (!topic || Number(topic.deleted) === 1) return { tid: record.tid, deleted: true };
  if (Number(topic.cid) !== getConfig().uutisetCategoryId || !await privileges.topics.canRead(record.tid, 0)) {
    throw errors.forbidden('Discussion unavailable.');
  }
  if (!topic.slug) return null;
  return { tid: record.tid, slug: topic.slug, ...(Number(record.existing) === 1 ? { existing: true } : {}) };
}

async function createWithPostingLock(req, data) {
  // Match the NodeBB Write API controller's per-user posting lock. Call its
  // underlying API so we can check guest access before sending a response.
  const lock = `posting${req.uid}`;
  if (await db.incrObjectField('locks', lock) !== 1) throw errors.conflict(pending);
  try {
    return await require.main.require('./src/api').topics.create(req, data);
  } finally {
    await db.deleteObjectField('locks', lock);
  }
}

async function mount({ router, middleware, helpers }) {
  const { setupApiRoute } = require.main.require('./src/routes/helpers');
  setupApiRoute(router, 'post', '/havaintokartta/news/topic', [
    apiWriteLimiter(), requireApiKey, middleware.ensureLoggedIn,
  ], async function createDiscussion(req, res) {
    const key = req.get('Idempotency-Key');
    const { cid, title, content, previousTid } = req.body || {};
    if (!keyPattern.test(key) || cid !== getConfig().uutisetCategoryId ||
        (previousTid !== undefined && !isTopicId(previousTid)) ||
        typeof title !== 'string' || !title.trim() || typeof content !== 'string' || !content.trim()) {
      return helpers.formatApiResponse(400, res, new Error('Invalid news discussion request.'));
    }

    try {
      let record = await db.getObject(recordKey(key));
      if (!record && !await reusePrevious(key, previousTid, 'submission')) {
        const result = await createWithPostingLock(req, { cid, title, content, [requestKey]: { key, previousTid } });
        if (result.queued) return helpers.formatApiResponse(202, res, { queued: true });
      } else if (record && !record.tid && record.queuedPreviousTid && !Number(record.approval)) {
        await reusePrevious(key, record.queuedPreviousTid, 'approval');
      }

      record = await db.getObject(recordKey(key));
      const topic = record && await completedTopic(key, record);
      if (topic) return helpers.formatApiResponse(200, res, topic);
      if (Number(record?.rejected) === 1) throw errors.forbidden('Discussion submission declined.');
      throw errors.conflict(pending);
    } catch (error) {
      if (!(error instanceof errors.HttpError)) throw error;
      return helpers.formatApiResponse(error.status, res, error);
    }
  });
}

module.exports = { mount, beforeQueueSave, beforeQueueSubmit, onQueueRemoval, beforeTopicCreate, afterTopicPost };
