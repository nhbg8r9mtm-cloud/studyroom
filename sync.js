(function (root) {
  'use strict';
  const SUBJECTS = new Set(['english', 'logic', 'finalcut', 'color']);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const MAX_BYTES = 48000;

  function b64url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  function unb64url(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) throw Error('연결 코드가 올바르지 않아요.');
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4));
    return Uint8Array.from(binary, ch => ch.charCodeAt(0));
  }
  function parseCode(code) {
    if (typeof code !== 'string' || code.length > 4096) throw Error('연결 코드가 올바르지 않아요.');
    const split = code.lastIndexOf('#');
    if (split < 1) throw Error('연결 코드가 올바르지 않아요.');
    const address = code.slice(0, split);
    const secret = unb64url(code.slice(split + 1));
    let url;
    try { url = new URL(address); } catch { throw Error('연결 코드가 올바르지 않아요.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || secret.length !== 32) {
      throw Error('연결 코드가 올바르지 않아요.');
    }
    return {address: url.origin + url.pathname.replace(/\/$/, ''), secret};
  }
  async function derive(code) {
    const parsed = parseCode(code);
    const material = await crypto.subtle.importKey('raw', parsed.secret, 'HKDF', false, ['deriveBits']);
    async function bits(label) {
      return new Uint8Array(await crypto.subtle.deriveBits({name: 'HKDF', hash: 'SHA-256', salt: encoder.encode('StudyRoom sync v1'), info: encoder.encode(label)}, material, 256));
    }
    const auth = b64url(await bits('authentication token'));
    const aes = await crypto.subtle.importKey('raw', await bits('event encryption key'), {name: 'AES-GCM'}, false, ['encrypt', 'decrypt']);
    return {address: parsed.address, auth, aes};
  }
  function stable(value) {
    if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
    return JSON.stringify(value);
  }
  async function shaHex(text) {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))].map(v => v.toString(16).padStart(2, '0')).join('');
  }
  async function normalizeEvents(events) {
    if (!Array.isArray(events)) throw Error('기록 목록을 읽을 수 없어요.');
    const counts = new Map(), out = [];
    for (const source of events) {
      if (!source || typeof source !== 'object' || Array.isArray(source) || !SUBJECTS.has(source.subject)) continue;
      const event = {...source};
      if (!event.id) {
        const content = {...event}; delete content.id; delete content.t;
        const hash = await shaHex(stable(content));
        const index = (counts.get(hash) || 0) + 1; counts.set(hash, index);
        event.id = `legacy-${hash}-${index}`;
      }
      if (typeof event.t !== 'string' || !event.t) event.t = `${event.day || '1970-01-01'}T00:00:00.000Z`;
      else {
        try {
          const value = /(?:Z|[+-]\d\d:\d\d)$/i.test(event.t) ? event.t : event.t + '+09:00';
          event.t = new Date(value).toISOString();
        } catch { event.t = `${event.day || '1970-01-01'}T00:00:00.000Z`; }
      }
      if (!/^[A-Za-z0-9:_-]{1,160}$/.test(event.id)) continue;
      if (!validEvent(event)) continue;
      if (encoder.encode(JSON.stringify(event)).length > MAX_BYTES) continue;
      out.push(event);
    }
    return out;
  }
  async function reconcileState(events, cursor, ids, idsValid = true) {
    const normalized = await normalizeEvents(events);
    const localIds = new Set(normalized.map(event => event.id));
    const validIds = idsValid && Array.isArray(ids) && ids.every(id => typeof id === 'string');
    const remembered = validIds ? [...new Set(ids)] : [];
    const reset = !validIds || (Number(cursor) > 0 && !remembered.length) || remembered.some(id => !localIds.has(id));
    return {reset, cursor: reset ? 0 : (Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0), ids: reset ? [] : remembered};
  }
  function validEvent(e) {
    if (typeof e.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.day) || !Number.isFinite(Date.parse(e.day + 'T00:00:00Z')) ||
        typeof e.t !== 'string' || e.t.length > 40) return false;
    const str = v => typeof v === 'string' && v.length > 0 && v.length <= 160;
    const score = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
    switch (e.type) {
      case 'start_choice': return e.mode === 'basic' || e.mode === 'diag';
      case 'answer': return str(e.item) && typeof e.ok === 'boolean' && ['lesson', 'review', 'diag', 'month'].includes(e.mode);
      case 'lesson_done': return str(e.lesson) && score(e.score);
      case 'review_done': return str(e.concept) && score(e.score) && (e.items === undefined || (Array.isArray(e.items) && e.items.length <= 3 && e.items.every(str)));
      case 'check': return str(e.lesson) && Number.isInteger(e.idx) && e.idx >= 0 && e.idx <= 100 && typeof e.done === 'boolean';
      case 'known': return Array.isArray(e.concepts) && e.concepts.length > 0 && e.concepts.length <= 100 && e.concepts.every(str);
      case 'session_start': return str(e.session) && ['diag', 'month'].includes(e.kind) && Array.isArray(e.items) && e.items.length <= 100;
      case 'session_block': return str(e.session) && Array.isArray(e.items) && e.items.length <= 100;
      case 'session_end': return str(e.session) && !!e.result && typeof e.result === 'object' && !Array.isArray(e.result);
      default: return false;
    }
  }
  function importBatches(events) {
    const batches=[];let batch=[],bytes=20;
    for(const event of events){const size=encoder.encode(JSON.stringify(event)).length+2;
      if(batch.length&&(batch.length>=100||bytes+size>90000)){batches.push(batch);batch=[];bytes=20;}
      batch.push(event);bytes+=size;}
    if(batch.length)batches.push(batch);
    return batches;
  }
  async function encryptEvent(aes, event) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = encoder.encode(JSON.stringify(event));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: encoder.encode(event.id)}, aes, plain));
    const all = new Uint8Array(iv.length + encrypted.length); all.set(iv); all.set(encrypted, iv.length);
    return b64url(all);
  }
  async function decryptEvent(aes, id, ciphertext) {
    const all = unb64url(ciphertext);
    if (all.length < 29 || all.length > MAX_BYTES) throw Error('암호화된 기록을 읽지 못했어요.');
    const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: all.slice(0, 12), additionalData: encoder.encode(id)}, aes, all.slice(12));
    const event = JSON.parse(decoder.decode(plain));
    if (!event || event.id !== id || !SUBJECTS.has(event.subject)) throw Error('암호화된 기록을 읽지 못했어요.');
    return event;
  }
  function headers(auth) { return {'Authorization': `Bearer ${auth}`, 'Content-Type': 'application/json'}; }
  async function request(keys, path, options) {
    const response = await fetch(keys.address + path, {...options, headers: {...headers(keys.auth), ...(options?.headers || {})}, cache: 'no-store'});
    if (!response.ok) throw Error('보관함에 연결할 수 없어요. 다음에 다시 맞출게요.');
    return response.json();
  }
  async function sync({events, code, cursor = 0, ids = [], append}) {
    const keys = await derive(code);
    let next = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    let imported = 0;
    const known = new Set([...(await normalizeEvents(events)).map(e => e.id), ...ids]);
    const remembered = new Set(ids);
    const addedIds = new Set();
    do {
      const page = await request(keys, `/events?cursor=${next}`, {method: 'GET'});
      if (!Array.isArray(page.items) || !Number.isSafeInteger(page.cursor)) throw Error('보관함 응답을 읽지 못했어요.');
      const fresh = [];
      for (const item of page.items) {
        const event = await decryptEvent(keys.aes, item.id, item.ciphertext);
        if (!known.has(event.id)) { known.add(event.id); fresh.push(event); }
      }
      if (fresh.length) { await append(fresh); fresh.forEach(e => {remembered.add(e.id);addedIds.add(e.id)}); imported += fresh.length; }
      next = page.cursor;
      if (!page.more) break;
    } while (true);
    const local = await normalizeEvents(events);
    let items = [], bytes = 20;
    async function sendBatch() {
      if (items.length) await request(keys, '/events', {method: 'POST', body: JSON.stringify({items})});
      items = []; bytes = 20;
    }
    for (const event of local) {
      if (remembered.has(event.id)) continue;
      const item = {id: event.id, ciphertext: await encryptEvent(keys.aes, event)};
      const size = encoder.encode(JSON.stringify(item)).length + 1;
      if (items.length >= 50 || bytes + size > 240000) await sendBatch();
      items.push(item); bytes += size; remembered.add(event.id); addedIds.add(event.id);
    }
    await sendBatch();
    return {cursor: next, imported, syncedAt: new Date().toISOString(), ids: [...addedIds]};
  }
  root.StudySync = {parseCode, derive, normalizeEvents, reconcileState, importBatches, encryptEvent, decryptEvent, sync};
})(typeof globalThis !== 'undefined' ? globalThis : window);
