// DC 卡锁 · 卡内验证脚本（随卡嵌入，由酒馆助手运行）
// 壳卡：弹窗 → Discord 社区验证 → 从后端领取完整内容 → 用酒馆自己的接口写回本地 → 变成完整卡。
// 已解锁：只在有新版本时提示更新。
(() => {
  const W = window.parent && window.parent !== window ? window.parent : window;
  const D = W.document;
  const ST = () => W.SillyTavern.getContext();
  const MODULE = 'dc_card_lock';
  const UNSET = '__@@UNSET@@__';
  const NONCE_RE = /^[a-f0-9]{32,64}$/;
  const CARD_RE = /^[A-Za-z0-9_-]{4,64}$/;
  const POLL_MS = 2000;
  const WAIT_MAX_MS = 10 * 60 * 1000;
  W.__dcclPrompted = W.__dcclPrompted || {};
  // 脚本版本：服务器上有更新的版本时，打开卡就自动换成新脚本运行（旧卡也能用上新功能）
  const LOCK_VER = 4;

  // ───────── 酒馆接口 ─────────
  const post = (url, body) => fetch(url, { method: 'POST', headers: ST().getRequestHeaders(), body: JSON.stringify(body) });
  async function getCharacter(avatar) {
    const r = await post('/api/characters/get', { avatar_url: avatar });
    if (!r.ok) return null;
    try { return await r.json(); } catch { return null; }
  }
  async function getWorld(name) {
    const r = await post('/api/worldinfo/get', { name });
    if (!r.ok) return null;
    try { const j = await r.json(); return j && j.entries ? j : null; } catch { return null; }
  }
  // /get 对不存在的文件也返回空壳，所以存在与否看 /list
  async function worldNames() {
    const r = await post('/api/worldinfo/list', {});
    if (!r.ok) return null;
    try { return new Set((await r.json()).map(x => x.file_id)); } catch { return null; }
  }
  const cleanName = n => String(n || '世界书').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').trim().slice(0, 100) || '世界书';

  // 优先用原名（和酒馆原生导入一致）；原名已被别的世界书占用时才加后缀，绝不覆盖别人的世界书
  async function pickWorldName(name, cardId) {
    const names = await worldNames();
    const base = cleanName(name);
    const candidates = [base, `${base}__${cardId}`];
    for (let i = 2; i < 30; i++) candidates.push(`${base}__${cardId}_${i}`);
    for (const c of candidates) {
      const exists = names ? names.has(c) : Object.keys((await getWorld(c) || { entries: {} }).entries).length > 0;
      if (!exists) return c;
      const w = await getWorld(c);
      if (w && w.dc_lock_owner === cardId) return c;
    }
    throw new Error('世界书重名太多');
  }
  async function writeWorld(name, data, cardId) {
    const r = await post('/api/worldinfo/edit', { name, data: { ...data, dc_lock_owner: cardId } });
    if (!r.ok) throw new Error(`写入世界书失败（${r.status}）`);
    const back = await getWorld(name);
    if (!back) throw new Error('世界书写入后读不到');
    if (Object.keys(data.entries || {}).length !== Object.keys(back.entries || {}).length) throw new Error('世界书条目数对不上');
  }

  async function backup(avatar, cardId, oldVersion) {
    const ch = await getCharacter(avatar);
    if (!ch) return;
    const worlds = [];
    const wn = ch.data && ch.data.extensions && ch.data.extensions.world;
    if (wn) { const w = await getWorld(wn); if (w) worlds.push({ name: wn, data: w }); }
    const payload = JSON.stringify({ card: ch, worlds, backed_up_at: new Date().toISOString() });
    const b64 = btoa(unescape(encodeURIComponent(payload)));
    const r = await post('/api/files/upload', { name: `dc-card-lock_${cardId}_v${oldVersion}_${Date.now()}.json`, data: b64 });
    if (!r.ok) throw new Error('备份旧版失败，已停止更新');
  }

  const STR_FIELDS = { description: '', personality: '', scenario: '', first_mes: '', mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '' };

  // ───────── 内容加密：卡文件里只存密文，钥匙只在解锁它的酒馆里 ─────────
  // 聊天生成时才把明文放进内存，生成完立刻清掉；导出、倒卖出去的卡打开都是空白
  const SECRET = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions'];
  const ENC_TEXT = '（内容已加密，只能在解锁它的酒馆里使用）';
  const toB64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
  async function encSecrets(obj) {
    const raw = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))));
    return { k: toB64(raw), iv: toB64(iv), ct: toB64(ct) };
  }
  async function decSecrets(enc, k) {
    const key = await crypto.subtle.importKey('raw', fromB64(k), 'AES-GCM', false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(enc.iv) }, key, fromB64(enc.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  function blankWorld(w) {
    const c = JSON.parse(JSON.stringify(w || { entries: {} }));
    for (const e of Object.values(c.entries || {})) if (e && typeof e === 'object') e.content = '';
    return c;
  }
  let WI = null;
  const wiMod = async () => WI || (WI = await W.Function('return import("/scripts/world-info.js")')());
  function keyStore() { const s = settings(); s.keys = s.keys || {}; return s.keys; }
  function blankFields(ch) {
    for (const k of SECRET) { const v = k === 'description' || k === 'first_mes' ? ENC_TEXT : ''; if (k in ch || k === 'description' || k === 'first_mes') ch[k] = v; if (ch.data) ch.data[k] = v; }
    if (ch.data) { ch.data.alternate_greetings = []; if (ch.data.extensions) delete ch.data.extensions.depth_prompt; }
  }
  function fillFields(ch, S) {
    for (const k of SECRET) { ch[k] = S[k] ?? ''; if (ch.data) ch.data[k] = S[k] ?? ''; }
    if (ch.data) {
      ch.data.alternate_greetings = Array.isArray(S.alternate_greetings) ? S.alternate_greetings : [];
      if (S.depth_prompt) { ch.data.extensions = ch.data.extensions || {}; ch.data.extensions.depth_prompt = S.depth_prompt; }
    }
  }
  // 事件只在酒馆主页面挂一次，状态放在 W 上，脚本重载也不会重复挂
  function installEncHooks() {
    if (W.__dcclEncHooks === LOCK_VER) return;
    const c = ST(), es = c.eventSource, et = c.eventTypes || c.event_types || {};
    for (const [ev, fn] of W.__dcclEncH || []) { try { es.removeListener(ev, fn); } catch { /* */ } }
    W.__dcclEncHooks = LOCK_VER;
    W.__dcclEncMap = W.__dcclEncMap || {};
    const cur = () => { const x = ST(); if (x.groupId || x.characterId === undefined || x.characterId === null) return null; return x.characters[x.characterId] || null; };
    const fill = async () => {
      const ch = cur(); const S = ch && W.__dcclEncMap[ch.avatar];
      if (!S) return;
      fillFields(ch, S); ch.__dcclFilled = true;
      // 只在拼提示词那一下需要明文：拼完（或最多 20 秒后）就清掉
      W.clearTimeout(W.__dcclClrT); W.__dcclClrT = W.setTimeout(() => { clear(); }, 20000);
      const names = Object.keys(S.worlds || {});
      if (names.length) {
        try { const m = await wiMod(); for (const n of names) m.worldInfoCache.set(n, JSON.parse(JSON.stringify(S.worlds[n]))); W.__dcclWIFilled = names; } catch (e) { console.warn('[dc-card-lock] 世界书解密失败', e); }
      }
    };
    const clear = async () => {
      for (const ch of ST().characters || []) if (ch && ch.__dcclFilled) { blankFields(ch); delete ch.__dcclFilled; }
      const names = W.__dcclWIFilled || [];
      if (names.length) { W.__dcclWIFilled = []; try { const m = await wiMod(); for (const n of names) m.worldInfoCache.delete(n); } catch { /* */ } }
    };
    const onChat = () => {
      clear();
      W.setTimeout(() => {
        const x = ST(), ch = cur(), S = ch && W.__dcclEncMap[ch.avatar];
        if (S) fixGreeting({ id: x.characterId }, S).catch(() => { /* */ });
      }, 400);
    };
    W.__dcclEncH = [
      [et.GENERATION_STARTED || 'generation_started', fill],
      [et.GENERATION_ENDED || 'generation_ended', clear],
      [et.GENERATION_STOPPED || 'generation_stopped', clear],
      [et.GENERATE_AFTER_DATA || 'generate_after_data', clear],
      [et.CHAT_CHANGED || 'chat_id_changed', onChat],
    ];
    for (const [ev, fn] of W.__dcclEncH) es.on(ev, fn);
  }
  // 新开的聊天：开场白是占位文字，换成真的
  async function fixGreeting(card, S) {
    const c = ST(), chat = c.chat;
    if (String(c.characterId) !== String(card.id) || !Array.isArray(chat) || chat.length !== 1 || chat[0].is_user) return;
    if (String(chat[0].mes || '').trim() !== ENC_TEXT) return;
    const sub = t => (typeof c.substituteParams === 'function' ? c.substituteParams(String(t || '')) : String(t || ''));
    const first = sub(S.first_mes), alts = (Array.isArray(S.alternate_greetings) ? S.alternate_greetings : []).map(sub);
    chat[0].mes = first; chat[0].swipes = [first, ...alts]; chat[0].swipe_id = 0; chat[0].swipe_info = chat[0].swipes.map(() => ({}));
    await c.saveChat();
    if (typeof c.reloadCurrentChat === 'function') await c.reloadCurrentChat();
  }

  async function writeUnlocked(avatar, payload, lock, selfScript) {
    const { card_id: cardId, version, data, worlds } = payload;

    // 1. 世界书：外置的逐本写入；内嵌的按酒馆原生「导入卡内世界书」方式转成一本
    // 世界书文件里只留关键词，正文清空；正文随密文保存，生成时才放进内存
    const written = [], worldPlain = {};
    for (const w of worlds || []) {
      const name = await pickWorldName(w.name, cardId);
      await writeWorld(name, blankWorld(w.data), cardId);
      worldPlain[name] = w.data;
      written.push(name);
    }
    let embedded = null;
    const book = data.character_book;
    if (book && Array.isArray(book.entries) && book.entries.length && typeof ST().convertCharacterBook === 'function') {
      embedded = await pickWorldName(book.name || `${data.name || '角色'}的世界书`, cardId);
      const conv = ST().convertCharacterBook(book);
      await writeWorld(embedded, blankWorld(conv), cardId);
      worldPlain[embedded] = conv;
    }
    const primary = written[0] || embedded;
    const extra = [...written.slice(1), ...(written.length && embedded ? [embedded] : [])];

    // 2. 先清掉要替换的字段（酒馆合并时对象会深合并，先清空防止残留）
    const clear = { avatar, data: { character_book: UNSET, extensions: { regex_scripts: UNSET, tavern_helper: UNSET } } };
    for (const k of new Set([...Object.keys(data), ...Object.keys(STR_FIELDS), 'alternate_greetings'])) {
      if (k === 'extensions' || k === 'name') continue;
      clear.data[k] = UNSET;
    }
    let r = await post('/api/characters/merge-attributes', clear);
    if (!r.ok) throw new Error(r.status === 404 ? '酒馆版本太旧，不支持写入接口' : `写入角色卡失败（${r.status}）`);

    // 3. 写入完整内容。原有的酒馆助手脚本原样恢复，本验证脚本留在最后（用于以后检查新版本）
    const ext = JSON.parse(JSON.stringify(data.extensions || {}));
    delete ext.dc_lock;
    if (primary) ext.world = primary; else delete ext.world;
    const th = ext.tavern_helper && typeof ext.tavern_helper === 'object' ? ext.tavern_helper : { scripts: [], variables: {} };
    th.scripts = (Array.isArray(th.scripts) ? th.scripts : []).filter(s => !(s && s.id === selfScript.id));
    th.scripts.push(selfScript);
    ext.tavern_helper = th;
    const secrets = { alternate_greetings: Array.isArray(data.alternate_greetings) ? data.alternate_greetings : [], depth_prompt: ext.depth_prompt || null, worlds: worldPlain };
    for (const k of SECRET) secrets[k] = data[k] ?? '';
    const kid = String(Date.now());
    const enc = await encSecrets(secrets);
    delete ext.depth_prompt;
    ext.dc_lock = { ...lock, shell: false, unlocked_version: version, unlocked_at: Date.now(), bind: await bindHash(cardId),
      enc: { kid, iv: enc.iv, ct: enc.ct }, wm: wmCodes(String(data.description || '') + String(data.creator_notes || '')) };
    keyStore()[`${cardId}:${kid}`] = enc.k;
    ST().saveSettingsDebounced();

    const pub = { ...data };
    for (const k of SECRET) pub[k] = k === 'description' || k === 'first_mes' ? ENC_TEXT : '';
    delete pub.character_book;
    const update = {
      avatar,
      name: data.name,
      description: ENC_TEXT, personality: '', scenario: '', first_mes: ENC_TEXT, mes_example: '',
      creatorcomment: data.creator_notes ?? '',
      tags: Array.isArray(data.tags) ? data.tags : [],
      data: { ...STR_FIELDS, ...pub, alternate_greetings: [], extensions: ext },
    };
    if (!data.name) { delete update.name; delete update.data.name; }
    r = await post('/api/characters/merge-attributes', update);
    if (!r.ok) {
      let msg = ''; try { msg = (await r.json()).error || ''; } catch { /* */ }
      throw new Error(`写入角色卡失败（${r.status}${msg ? '：' + msg : ''}）`);
    }

    // 4. 读回核对
    const back = await getCharacter(avatar);
    if (!back || !back.data) throw new Error('写入后读不到角色卡');
    for (const k of Object.keys(STR_FIELDS)) {
      if (k in pub && (back.data[k] ?? '') !== (pub[k] ?? '')) throw new Error(`字段 ${k} 写入后不一致`);
    }
    const bl = (back.data.extensions || {}).dc_lock || {};
    if (!bl.enc || bl.enc.ct !== enc.ct) throw new Error('加密内容写入失败');
    const chk = await decSecrets(bl.enc, enc.k);
    if (chk.description !== secrets.description || (chk.alternate_greetings || []).length !== secrets.alternate_greetings.length) throw new Error('加密内容核对失败');
    const be = back.data.extensions || {};
    if (((data.extensions || {}).regex_scripts || []).length !== (be.regex_scripts || []).length) throw new Error('正则数量不一致');
    if (primary && be.world !== primary) throw new Error('世界书绑定失败');
    if (!be.dc_lock || be.dc_lock.shell !== false || be.dc_lock.unlocked_version !== version) throw new Error('解锁标记写入失败');
    return { world: primary, extra, th, secrets };
  }

  // 其余世界书用酒馆原生的「角色附加世界书」绑定（在酒馆主页面的模块实例里改）
  async function bindExtraWorlds(avatar, names) {
    if (!names || !names.length) return;
    try {
      const { world_info } = await W.Function('return import("/scripts/world-info.js")')();
      const key = avatar.replace(/\.png$/i, '');
      const lore = world_info.charLore ?? [];
      const i = lore.findIndex(e => e.name === key);
      const next = [...new Set([...(i >= 0 ? lore[i].extraBooks || [] : []), ...names])];
      if (i >= 0) lore[i] = { ...lore[i], extraBooks: next }; else lore.push({ name: key, extraBooks: next });
      world_info.charLore = lore;
      ST().saveSettingsDebounced();
    } catch (e) { console.warn('[dc-card-lock] 附加世界书绑定失败', e); }
  }

  // ───────── 本地索引（只是索引，真正的解锁状态看卡里有没有内容） ─────────
  function settings() {
    const es = ST().extensionSettings;
    es[MODULE] = es[MODULE] || { unlocked: {} };
    es[MODULE].unlocked = es[MODULE].unlocked || {};
    return es[MODULE];
  }
  function remember(cardId, avatar) {
    const s = settings();
    s.unlocked[cardId] = [...new Set([...(s.unlocked[cardId] || []), avatar])];
    ST().saveSettingsDebounced();
  }
  async function findUnlockedCopy(cardId, except) {
    for (const av of settings().unlocked[cardId] || []) {
      if (av === except) continue;
      const ch = await getCharacter(av);
      const dl = ch && ch.data && ch.data.extensions && ch.data.extensions.dc_lock;
      if (dl && dl.card_id === cardId && dl.shell === false) return av;
    }
    return null;
  }

  // ───────── 绑定本机酒馆：解锁后的卡只认这台酒馆，导出给别人打开会变回空壳 ─────────
  async function installId() {
    const s = settings();
    if (!s.install) {
      const a = new Uint8Array(16); crypto.getRandomValues(a);
      s.install = [...a].map(b => b.toString(16).padStart(2, '0')).join('');
      const c = ST();
      if (typeof c.saveSettings === 'function') { try { await c.saveSettings(); } catch { c.saveSettingsDebounced(); } }
      else c.saveSettingsDebounced();
    }
    return s.install;
  }
  async function bindHash(cardId) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dccl:${await installId()}:${cardId}`));
    return [...new Uint8Array(buf)].slice(0, 12).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const LOCK_TEXT = '这张卡需要 Discord 社区验证后才能使用。\n打开这张卡时请允许酒馆助手运行卡内脚本，然后按提示验证。';
  // 把卡变回空壳（别人的酒馆里打开时）
  // 酒馆助手只在切换角色时从卡里读脚本；直接改了卡文件后要同步到它的内存，
  // 不然它下次保存会用旧列表把卡里的脚本覆盖掉（作者自带的脚本会消失）
  async function syncTH(avatar, th) {
    try {
      const TH = W.TavernHelper;
      const c = ST();
      if (!TH || typeof TH.replaceScriptTrees !== 'function') return;
      if (!c.characters[c.characterId] || c.characters[c.characterId].avatar !== avatar) return;
      TH.replaceScriptTrees(JSON.parse(JSON.stringify(th.scripts || [])), { type: 'character' });
      if (typeof TH.replaceVariables === 'function') TH.replaceVariables(JSON.parse(JSON.stringify(th.variables || {})), { type: 'character' });
    } catch (e) { console.warn('[dc-card-lock] sync TH', e); }
  }
  // 写完后再核对一次卡里的脚本，被覆盖了就补回去
  async function ensureScripts(avatar, th) {
    for (let i = 0; i < 3; i++) {
      await new Promise(r => setTimeout(r, 1500));
      const back = await getCharacter(avatar);
      const got = (((back || {}).data || {}).extensions || {}).tavern_helper;
      const ids = new Set(((got && got.scripts) || []).map(x => x && x.id));
      if ((th.scripts || []).every(x => ids.has(x && x.id))) return true;
      await post('/api/characters/merge-attributes', { avatar, data: { extensions: { tavern_helper: UNSET } } });
      await post('/api/characters/merge-attributes', { avatar, data: { extensions: { tavern_helper: th } } });
      await syncTH(avatar, th);
    }
    return false;
  }
  async function relock(card) {
    const full = await getCharacter(card.avatar);
    if (!full || !full.data) return;
    const ext = full.data.extensions || {};
    const wn = ext.world;
    const bookName = full.data.character_book && full.data.character_book.name;
    const clear = { avatar: card.avatar, data: { character_book: UNSET, alternate_greetings: UNSET, extensions: { regex_scripts: UNSET, tavern_helper: UNSET, depth_prompt: UNSET, world: UNSET } } };
    for (const k of Object.keys(STR_FIELDS)) clear.data[k] = UNSET;
    await post('/api/characters/merge-attributes', clear);
    const lock = { ...card.lock, shell: true };
    if (lock.enc && lock.enc.kid) { delete keyStore()[`${lock.card_id}:${lock.enc.kid}`]; ST().saveSettingsDebounced(); }
    if (W.__dcclEncMap) delete W.__dcclEncMap[card.avatar];
    delete lock.bind; delete lock.unlocked_version; delete lock.unlocked_at; delete lock.enc; delete lock.wm;
    await post('/api/characters/merge-attributes', {
      avatar: card.avatar,
      description: LOCK_TEXT, personality: '', scenario: '', first_mes: LOCK_TEXT, mes_example: '',
      data: { ...STR_FIELDS, description: LOCK_TEXT, first_mes: LOCK_TEXT, creator_notes: full.data.creator_notes || '', alternate_greetings: [],
        extensions: { dc_lock: lock, tavern_helper: { scripts: card.self ? [card.self] : [], variables: {} } } },
    });
    // 删掉这张卡带进来的世界书
    if (wn && (wn === bookName || wn.startsWith(cleanName(bookName || '') + '__'))) {
      try { await post('/api/worldinfo/delete', { name: wn }); } catch { /* */ }
    }
    const c = ST();
    if (typeof c.updateWorldInfoList === 'function') await c.updateWorldInfoList();
    await c.getCharacters();
    const chat = c.chat;
    if (String(c.characterId) === String(card.id) && Array.isArray(chat) && chat.length >= 1 && !chat[0].is_user) {
      chat[0].mes = LOCK_TEXT; chat[0].swipes = [LOCK_TEXT]; chat[0].swipe_id = 0; chat[0].swipe_info = [{}];
      if (chat.length === 1) await c.saveChat();
    }
  }

  // ───────── 弹窗（画在酒馆主页面上，样式照卡匣的登录页） ─────────
  let CUR = { avatar: '', name: '', guild: '' };
  const G = () => (CUR.guild ? `「${CUR.guild}」` : '社区');
  function injectStyle() {
    if (D.getElementById('dccl-style')) return;
    const st = D.createElement('style');
    st.id = 'dccl-style';
    st.textContent = `
.dccl-mask{position:fixed!important;top:0!important;left:0!important;right:auto!important;bottom:auto!important;width:100vw!important;height:100vh!important;height:100dvh!important;margin:0!important;z-index:2147483000!important;background:#fff!important;display:flex!important;align-items:center;justify-content:center;padding:0 40px 12vh;box-sizing:border-box;animation:dccl-in .3s ease}
@keyframes dccl-in{from{opacity:0}to{opacity:1}}
.dccl-mask *{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif!important;text-shadow:none!important}
.dccl-box{width:100%;max-width:280px;display:flex;flex-direction:column;align-items:center;text-align:center;color:#111}
.dccl-ic{width:76px;height:76px;border-radius:19px;box-shadow:0 6px 20px rgba(0,0,0,.08);object-fit:cover;background:#f2f2f4;display:flex;align-items:center;justify-content:center;font-size:30px;color:#c4c4c8;overflow:hidden}
.dccl-ic img{width:100%;height:100%;object-fit:cover;display:block}
.dccl-name{font-size:15px;color:#9a9a9a;letter-spacing:3px;margin:14px 0 36px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dccl-title{font-size:15px;color:#111;font-weight:500;line-height:1.5}
.dccl-title.err{color:#e5484d}
.dccl-title.ok{color:#111}
.dccl-body{margin-top:8px;font-size:12.5px;line-height:1.7;color:#999;white-space:pre-wrap}
.dccl-btns{width:100%;display:flex;flex-direction:column;align-items:center;margin-top:22px}
.dccl-btn{all:unset;cursor:pointer;display:flex!important;align-items:center;justify-content:center;width:220px;height:46px;border-radius:23px;font-size:15px!important;font-weight:600;background:#5865F2!important;color:#fff!important;text-decoration:none!important}
.dccl-btn:active{opacity:.85}
.dccl-btn+.dccl-btn{margin-top:10px}
.dccl-in{all:unset;box-sizing:border-box;width:220px;height:44px;border-radius:22px;background:#f3f3f5;padding:0 18px;font-size:15px;color:#111;text-align:center;margin:22px 0 -8px}
.dccl-btn.dccl-sub{background:transparent!important;color:#999!important;font-weight:400;font-size:13px!important;height:34px;width:auto;padding:0 12px}
.dccl-btn.dccl-sub2{background:#f2f2f4!important;color:#111!important}
.dccl-spin{width:18px;height:18px;margin-top:20px;border:2px solid #e4e4e7;border-top-color:#5865F2;border-radius:50%;animation:dccl-r .8s linear infinite}
@keyframes dccl-r{to{transform:rotate(360deg)}}`;
    D.head.appendChild(st);
  }
  const closeModal = () => D.querySelector('.dccl-mask')?.remove();
  // buttons: [{ text, primary, sub, href, onClick, close }]；close=true 的按钮在主页面里直接关闭，脚本被重载也能点
  // tone: 'err' 标题红色；busy: 显示转圈
  function modal({ title, body, buttons = [], tone = '', busy = false, input = false }) {
    injectStyle();
    closeModal();
    const mask = D.createElement('div');
    mask.className = 'dccl-mask';
    mask.innerHTML = '<div class="dccl-box" role="dialog" aria-modal="true"><div class="dccl-ic"></div><div class="dccl-name"></div><div class="dccl-title"></div><div class="dccl-body"></div><div class="dccl-btns"></div></div>';
    const ic = mask.querySelector('.dccl-ic');
    if (CUR.avatar) {
      const img = D.createElement('img');
      img.alt = '';
      img.src = `/thumbnail?type=avatar&file=${encodeURIComponent(CUR.avatar)}`;
      img.onerror = () => { img.remove(); ic.textContent = (CUR.name || '·').slice(0, 1); };
      ic.appendChild(img);
    } else ic.textContent = (CUR.name || '·').slice(0, 1);
    mask.querySelector('.dccl-name').textContent = CUR.name || '';
    const t = mask.querySelector('.dccl-title');
    if (title) t.textContent = title; else t.remove();
    if (tone && title) t.classList.add(tone);
    const bd = mask.querySelector('.dccl-body');
    if (body) bd.textContent = body; else bd.remove();
    const row = mask.querySelector('.dccl-btns');
    if (input) {
      const inp = D.createElement('input');
      inp.className = 'dccl-in'; inp.type = 'password'; inp.placeholder = '输入密码'; inp.autocomplete = 'off';
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { const b = buttons.find(x => x.primary && x.onClick); if (b) b.onClick(e); } });
      row.before(inp);
      setTimeout(() => inp.focus(), 50);
    }
    if (busy) { const sp = D.createElement('div'); sp.className = 'dccl-spin'; row.appendChild(sp); }
    for (const b of buttons) {
      const el = D.createElement(b.href ? 'a' : 'div');
      el.className = 'dccl-btn' + (b.primary ? '' : b.alt ? ' dccl-sub2' : ' dccl-sub');
      el.setAttribute('role', 'button');
      el.textContent = b.text;
      if (b.href) { el.href = b.href; el.target = '_blank'; el.rel = 'noopener'; }
      if (b.close) el.setAttribute('onclick', "this.closest('.dccl-mask').remove()");
      else if (b.onClick) el.addEventListener('click', e => b.onClick(e));
      row.appendChild(el);
    }
    D.body.appendChild(mask);
  }
  const REASON = {
    get not_member() { return [`你还不是${G()}的成员`, `这张卡只对${G()}社区成员开放`]; },
    get pending() { return ['还差一步', `你已经在${G()}里了，但还没完成社区验证\n去社区完成验证后，再点一次「重新验证」`]; },
    get no_role() { return ['还差一步', `你在${G()}里了，但还没有需要的身份组\n拿到后再点一次「重新验证」`]; },
    denied: ['已取消', '你取消了 Discord 授权。'],
    blocked: ['无法解锁', '作者已停止向你提供这张卡。'],
    not_published: ['还没发布', '这张卡还没到作者设定的发布时间，到时间再来解锁。'],
    error: ['Discord 暂时没有响应', '请稍后再试。'],
    expired: ['这次验证已失效', '请重新验证。'],
    timeout: ['等待超时', '没有收到验证结果，请重新验证。'],
  };

  // ───────── 读当前卡 ─────────
  function validLock(dl) {
    if (!dl || typeof dl !== 'object' || !CARD_RE.test(dl.card_id || '')) return null;
    let u; try { u = new URL(dl.server); } catch { return null; }
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname)) return null;
    return { ...dl, server: u.origin };
  }
  async function currentCard() {
    const c = ST();
    if (c.groupId || c.characterId === undefined || c.characterId === null) return null;
    const ch = c.characters[c.characterId];
    if (!ch || !ch.avatar) return null;
    const full = await getCharacter(ch.avatar);
    if (!full || !full.data) return null;
    const lock = validLock(full.data.extensions && full.data.extensions.dc_lock);
    if (!lock) return null;
    const scripts = (((full.data.extensions || {}).tavern_helper || {}).scripts) || [];
    let self = scripts.find(s => s && s.dc_card_lock) || scripts.find(s => s && /DC 卡锁/.test(s.name || ''));
    // 运行的是自动更新来的新脚本时，写回卡里的也用新脚本
    if (self && W.__dcclLatestSrc && W.__dcclLatestVer > 0) self = { ...self, content: W.__dcclLatestSrc };
    return { id: c.characterId, avatar: ch.avatar, name: full.name || ch.name, lock, self };
  }

  // ───────── 验证流程 ─────────
  function newNonce() { const a = new Uint8Array(16); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, '0')).join(''); }

  function waitResult(server, nonce, isCancelled) {
    return new Promise(resolve => {
      let done = false;
      const finish = v => { if (done) return; done = true; W.removeEventListener('message', onMsg); clearInterval(timer); resolve(v); };
      const onMsg = e => {
        if (e.origin !== server) return;
        const d = e.data;
        if (!d || d.source !== 'dc-card-lock' || d.nonce !== nonce) return;
        if (d.status === 'verified' && d.ticket) finish({ status: 'verified', ticket: d.ticket });
        else if (d.status !== 'verified') finish({ status: 'failed', reason: d.status });
      };
      W.addEventListener('message', onMsg);
      const t0 = Date.now();
      const timer = setInterval(async () => {
        if (isCancelled()) return finish({ status: 'cancelled' });
        if (Date.now() - t0 > WAIT_MAX_MS) return finish({ status: 'failed', reason: 'timeout' });
        try {
          const j = await (await fetch(`${server}/status?nonce=${nonce}`, { cache: 'no-store' })).json();
          if (j.status === 'verified' && j.ticket) finish({ status: 'verified', ticket: j.ticket });
          else if (j.status === 'failed') finish({ status: 'failed', reason: j.reason });
          else if (j.status === 'expired' || j.status === 'claimed') finish({ status: 'failed', reason: 'expired' });
        } catch { /* 网络抖动，下次再查 */ }
      }, POLL_MS);
    });
  }

  async function claim(server, nonce, ticket, cardId) {
    const r = await fetch(`${server}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nonce, ticket, card: cardId }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error === 'already_claimed' ? '这次验证已经领取过了' : j.error === 'blocked' ? '作者已停止向你提供这张卡' : j.error === 'not_published' ? '这张卡还没到发布时间' : '领取内容失败');
    if (j.card_id !== cardId || !j.data) throw new Error('领取到的内容不对');
    return j;
  }

  async function refreshAfterWrite(card, payload) {
    const c = ST();
    if (typeof c.updateWorldInfoList === 'function') await c.updateWorldInfoList();
    await c.getCharacters();
    const chat = c.chat;
    if (String(c.characterId) === String(card.id) && Array.isArray(chat) && chat.length === 1 && !chat[0].is_user) {
      const first = payload.data.first_mes || '';
      const alts = Array.isArray(payload.data.alternate_greetings) ? payload.data.alternate_greetings : [];
      chat[0].mes = first;
      chat[0].swipes = [first, ...alts];
      chat[0].swipe_id = 0;
      chat[0].swipe_info = chat[0].swipes.map(() => ({}));
      await c.saveChat();
    }
  }

  const guildsOf = card => Array.isArray(card.lock.guilds) && card.lock.guilds.length ? card.lock.guilds : (card.lock.guild_id ? [{ id: card.lock.guild_id, name: card.lock.guild_name || '社区' }] : []);
  // 多个社区：让玩家选用哪个社区验证
  function chooseGuild(card, isUpdate) {
    const gs = guildsOf(card);
    if (gs.length <= 1) return startVerify(card, isUpdate, gs[0] && gs[0].id);
    modal({
      title: '选择验证的社区',
      body: '任选一个你所在的社区，验证身份组就能解锁',
      buttons: [...gs.map((g, i) => ({ text: `用「${g.name}」验证`, primary: i === 0, alt: i > 0, onClick: () => startVerify(card, isUpdate, g.id) })),
        ...(card.lock.lock_type === 'multi' ? [{ text: '输入密码', alt: true, onClick: () => askPassword(card, isUpdate) }] : []),
        { text: '暂不解锁', close: true }],
    });
  }
  function startVerify(card, isUpdate, gid) {
    const { lock } = card;
    const nonce = newNonce();
    const g = guildsOf(card).find(x => x.id === gid);
    if (g) { CUR.guild = g.name; CUR.gid = g.id; }
    const url = `${lock.server}/auth/start?card=${encodeURIComponent(lock.card_id)}&nonce=${nonce}${gid ? `&g=${gid}` : ''}`;
    const win = W.open(url, 'dccl_auth', 'width=480,height=720');
    let cancelled = false;
    modal({
      title: win ? '正在等待 Discord 验证…' : '请打开验证页面',
      body: win ? '在新窗口里登录并授权，完成后会自动回来' : '浏览器拦住了新窗口',
      busy: !!win,
      buttons: [...(win ? [] : [{ text: '打开验证页面', primary: true, href: url }]), { text: '取消', onClick: () => { cancelled = true; closeModal(); } }],
    });
    W.__dcclBusy = true;
    (async () => {
      try {
        const res = await waitResult(lock.server, nonce, () => cancelled);
        if (cancelled || res.status === 'cancelled') return;
        if (res.status !== 'verified') return showFail(card, res.reason, isUpdate);
        modal({ title: '验证通过', body: '正在解锁…', busy: true });
        const payload = await claim(lock.server, nonce, res.ticket, lock.card_id);
        await applyPayload(card, payload, isUpdate);
      } catch (e) {
        console.error('[dc-card-lock]', e);
        if (!cancelled) modal({ title: '没有完成', body: String(e.message || e), tone: 'err', buttons: [{ text: '重新验证', primary: true, onClick: () => chooseGuild(card, isUpdate) }, { text: '关闭', close: true }] });
      } finally {
        W.__dcclBusy = false;
        try { if (win && !win.closed) win.close(); } catch { /* */ }
      }
    })();
  }

  // ───────── 密码锁 ─────────
  const isPw = card => card.lock.lock_type === 'password';
  function beginUnlock(card, isUpdate) { return isPw(card) ? askPassword(card, isUpdate) : chooseGuild(card, isUpdate); }
  function askPassword(card, isUpdate, err, note) {
    modal({ title: isUpdate ? '更新到新版' : '输入密码解锁', body: err || note || '密码由作者提供，输入一次就行', tone: err ? 'err' : '', input: true,
      buttons: [{ text: '解锁', primary: true, onClick: () => submitPassword(card, isUpdate) }, { text: '暂不解锁', close: true }] });
  }
  async function submitPassword(card, isUpdate) {
    const inp = D.querySelector('.dccl-mask .dccl-in');
    const pw = inp ? inp.value : '';
    if (!pw) return;
    const { lock } = card;
    modal({ title: '正在解锁…', body: '', busy: true });
    W.__dcclBusy = true;
    try {
      const r = await fetch(`${lock.server}/claim-pw`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ card: lock.card_id, password: pw }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) {
        W.__dcclBusy = false;
        return askPassword(card, isUpdate, j.error === 'wrong_password' ? '密码不对，再试一次' : j.error === 'too_many' ? '试太多次了，10 分钟后再来' : j.error === 'not_published' ? '这张卡还没到发布时间' : '暂时连不上，稍后再试');
      }
      if (j.card_id !== lock.card_id || !j.data) throw new Error('领取到的内容不对');
      await applyPayload(card, j, isUpdate);
    } catch (e) {
      console.error('[dc-card-lock]', e);
      modal({ title: '没有完成', body: String(e.message || e), tone: 'err', buttons: [{ text: '重试', primary: true, onClick: () => askPassword(card, isUpdate) }, { text: '关闭', close: true }] });
    } finally { W.__dcclBusy = false; }
  }
  async function applyPayload(card, payload, isUpdate) {
    const { lock } = card;
    if (isUpdate) await backup(card.avatar, lock.card_id, lock.unlocked_version || 0);
    const self = card.self ? JSON.parse(JSON.stringify(card.self)) : null;
    if (!self) throw new Error('找不到验证脚本本身');
    const w = await writeUnlocked(card.avatar, payload, { card_id: lock.card_id, server: lock.server, name: lock.name, guild_id: lock.guild_id, guild_name: lock.guild_name || '', guilds: lock.guilds || null, lock_type: lock.lock_type || 'role' }, self);
    await bindExtraWorlds(card.avatar, w.extra);
    if (lock.enc && lock.enc.kid) delete keyStore()[`${lock.card_id}:${lock.enc.kid}`];
    installEncHooks(); W.__dcclEncMap[card.avatar] = w.secrets;
    remember(lock.card_id, card.avatar);
    W.__dcclPrompted[lock.card_id] = true;
    modal({
      title: isUpdate ? '已更新到新版' : '解锁成功',
      body: isUpdate ? `已更新到 v${payload.version}，旧版已备份` : '以后打开不用再验证',
      buttons: [{ text: '开始聊天', primary: true, close: true }],
    });
    await refreshAfterWrite(card, payload);
    if (typeof ST().reloadCurrentChat === 'function') await ST().reloadCurrentChat();
    // 最后把完整脚本列表交给酒馆助手（它会重启脚本，本脚本可能随之结束，所以放最后）
    await ensureScripts(card.avatar, w.th);
    W.setTimeout(() => { W.__dcclBusy = false; }, 3000);
    await syncTH(card.avatar, w.th);
  }
  const lockTitle = card => isPw(card) ? '输入密码解锁' : `验证${G()}社区成员身份`;
  const lockBtn = card => isPw(card) ? '输入密码' : '用 Discord 登录';

  function showFail(card, reason, isUpdate) {
    const [title, body] = REASON[reason] || REASON.error;
    const buttons = [];
    if (reason === 'pending' || reason === 'no_role') buttons.push({ text: '打开社区', primary: true, href: `https://discord.com/channels/${CUR.gid || (card.lock.guilds && card.lock.guilds[0] && card.lock.guilds[0].id) || card.lock.guild_id}` });
    buttons.push({ text: '重新验证', primary: reason !== 'pending' && reason !== 'no_role', alt: reason === 'pending' || reason === 'no_role', onClick: () => chooseGuild(card, isUpdate) });
    buttons.push({ text: '关闭', close: true });
    modal({ title, body, tone: 'err', buttons });
  }

  function wmCodes(text) {
    const A = ['\u200b', '\u200c', '\u200d', '\u2060'], out = new Set();
    const re = /\u2063([\u200b\u200c\u200d\u2060]{32})\u2064/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      let h = '';
      for (let i = 0; i < 32; i += 2) h += ((A.indexOf(m[1][i]) << 2) | A.indexOf(m[1][i + 1])).toString(16);
      out.add(h);
    }
    return [...out].slice(0, 4);
  }
  async function selfUpdate(server) {
    if ((W.__dcclLatestVer || 0) > LOCK_VER && W.__dcclLatestSrc) { try { (0, eval)(W.__dcclLatestSrc); return true; } catch { return false; } }
    if (W.__dcclUpdTried === LOCK_VER) return false;
    W.__dcclUpdTried = LOCK_VER;
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
      const r = await fetch(`${server}/lock.js`, { cache: 'no-store', signal: ctl.signal });
      clearTimeout(t);
      if (!r.ok) return false;
      const src = await r.text();
      const m = src.match(/const LOCK_VER = (\d+);/);
      const v = m ? Number(m[1]) : 0;
      if (!(v > LOCK_VER) || !src.includes('DC 卡锁')) return false;
      W.__dcclLatestSrc = src; W.__dcclLatestVer = v;
      (0, eval)(src);
      return true;
    } catch { return false; }
  }

  // ───────── 入口 ─────────
  async function main() {
    if (W.__dcclBusy) return;
    let card; try { card = await currentCard(); } catch { return; }
    if (!card) return;
    const { lock } = card;
    if (await selfUpdate(lock.server)) return;
    CUR = { avatar: card.avatar || '', name: card.name || lock.name || '', guild: Array.isArray(lock.guilds) && lock.guilds.length ? lock.guilds.map(g => g.name).join('」或「') : (lock.guild_name || '') };

    if (lock.shell === false) {
      const mine = await bindHash(lock.card_id);
      if (lock.bind && lock.bind !== mine) {
        // 别人导出的已解锁卡：变回空壳，要求在自己的酒馆里验证
        W.__dcclBusy = true;
        try { await relock(card); } finally { W.__dcclBusy = false; }
        card.lock = { ...lock, shell: true };
        if (isPw(card)) askPassword(card, false, '', '这张卡不是在你的酒馆里解锁的\n输入密码就能用');
        else modal({
          title: lockTitle(card),
          body: '这张卡不是在你的酒馆里解锁的\n你自己解锁一次就能用',
          buttons: [{ text: lockBtn(card), primary: true, onClick: () => beginUnlock(card, false) }, { text: '暂不解锁', close: true }],
        });
        await syncTH(card.avatar, { scripts: card.self ? [card.self] : [], variables: {} });
        return;
      }
      if (!lock.bind) {
        // 旧版解锁的卡：补上本机绑定
        try { await post('/api/characters/merge-attributes', { avatar: card.avatar, data: { extensions: { dc_lock: { ...lock, bind: mine } } } }); } catch { /* */ }
      }
      remember(lock.card_id, card.avatar);
      // 每次打开都核对一次：领取人被作者拉黑就收回（离线时不处理）
      let meta = null;
      try {
        let wm = '';
        try {
          const full = await getCharacter(card.avatar);
          wm = (Array.isArray(lock.wm) && lock.wm.length ? lock.wm : wmCodes(full && full.data && (String(full.data.description || '') + String(full.data.creator_notes || '')))).join(',');
        } catch { /* */ }
        const r = await fetch(`${lock.server}/card/meta?card=${encodeURIComponent(lock.card_id)}${wm ? `&wm=${wm}` : ''}`, { cache: 'no-store' });
        if (r.ok) meta = await r.json();
      } catch { /* 离线 */ }
      if (meta && meta.revoked) {
        W.__dcclBusy = true;
        try { await relock(card); } finally { W.__dcclBusy = false; }
        await syncTH(card.avatar, { scripts: card.self ? [card.self] : [], variables: {} });
        modal({ title: '无法使用', body: '作者已停止向你提供这张卡', tone: 'err', buttons: [{ text: '关闭', close: true }] });
        return;
      }
      if (lock.enc) {
        const k = keyStore()[`${lock.card_id}:${lock.enc.kid}`];
        let S = null;
        if (k) { try { S = await decSecrets(lock.enc, k); } catch { S = null; } }
        if (!S) {
          // 钥匙不在这个酒馆（比如酒馆设置被重置）：变回空壳，重新解锁一次
          W.__dcclBusy = true;
          try { await relock(card); } finally { W.__dcclBusy = false; }
          card.lock = { ...lock, shell: true };
          await syncTH(card.avatar, { scripts: card.self ? [card.self] : [], variables: {} });
          if (isPw(card)) askPassword(card, false, '', '需要重新解锁一次');
          else modal({ title: lockTitle(card), body: '需要重新验证一次', buttons: [{ text: lockBtn(card), primary: true, onClick: () => beginUnlock(card, false) }, { text: '暂不解锁', close: true }] });
          return;
        }
        installEncHooks(); W.__dcclEncMap[card.avatar] = S;
        try { await fixGreeting(card, S); } catch { /* */ }
      }
      if (W.__dcclPrompted[lock.card_id]) return;
      W.__dcclPrompted[lock.card_id] = true;
      try {
        if (!meta) return;
        if (Number.isInteger(meta.version) && meta.version > (lock.unlocked_version || 0)) {
          modal({
            title: '这张卡有新版本',
            body: `你的是 v${lock.unlocked_version}，最新是 v${meta.version}${meta.notes ? `\n\n更新说明：${meta.notes}` : ''}\n\n更新要再${isPw(card) ? '输一次密码' : '验证一次'}，旧版会先备份`,
            buttons: [{ text: '更新', primary: true, onClick: () => beginUnlock(card, true) }, { text: '以后再说', close: true }],
          });
        }
      } catch { /* 离线不打扰 */ }
      return;
    }

    const copy = await findUnlockedCopy(lock.card_id, card.avatar);
    if (copy) {
      modal({
        title: '你已经解锁过这张卡',
        body: '已解锁的那张还在，切过去就能直接用',
        buttons: [
          { text: '切到已解锁的', primary: true, onClick: async () => { closeModal(); const c = ST(); const i = c.characters.findIndex(x => x.avatar === copy); if (i >= 0) await c.selectCharacterById(i); } },
          { text: isPw(card) ? '重新解锁这张' : '重新验证这张', alt: true, onClick: () => beginUnlock(card, false) },
          { text: '关闭', close: true },
        ],
      });
      return;
    }

    if (isPw(card)) return askPassword(card, false);
    const multi = card.lock.lock_type === 'multi';
    if (guildsOf(card).length > 1) return chooseGuild(card, false);
    modal({
      title: lockTitle(card),
      body: multi ? `${G()}任一社区的成员都可以解锁\n也可以输入作者给的密码` : `只有${G()}的成员可以解锁，验证一次就行`,
      buttons: [{ text: lockBtn(card), primary: true, onClick: () => beginUnlock(card, false) }, ...(multi ? [{ text: '输入密码', alt: true, onClick: () => askPassword(card, false) }] : []), { text: '暂不解锁', close: true }],
    });
  }

  setTimeout(main, 600);
})();
