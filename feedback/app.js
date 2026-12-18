'use strict';
(async () => {
  const DEFAULT_DESTINATION = '';
  const VERIFY_KEY = {"kty":"EC","x":"EeMVXQ3kb6NljD9VzQ7oJEm5vD-YDVh4h0858SxfCoU","y":"Mtu-8pj0n3Ed3nD4VA5RJgPDeXHVCOeynL7Corbl7gw","crv":"P-256"};
  async function verifiedLink() {
    // Only a link created by the speaker can redirect saves to a different experiment.
    const match = /^#talk=([a-zA-Z0-9_-]{6,40})\.([a-zA-Z0-9_-]{86})$/.exec(location.hash);
    if (!match) return '';
    try {
      const key = await crypto.subtle.importKey('jwk', VERIFY_KEY, {name:'ECDSA', namedCurve:'P-256'}, false, ['verify']);
      const sig = Uint8Array.from(atob(match[2].replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0));
      const data = new TextEncoder().encode('talk-feedback-v1/' + match[1]);
      if (await crypto.subtle.verify({name:'ECDSA',hash:'SHA-256'}, key, sig, data)) return match[1];
    } catch {}
    return '';
  }
  const DESTINATION = (await verifiedLink()) || DEFAULT_DESTINATION;
  const SLIDES = 154;
  const MAX_SLIDE = 500;
  const LIMIT = 6000;
  const ENDPOINT = 'https://pipe.jspsych.org/api/data/';
  const FORM = 'adaptive-intelligence-v1';
  const prefix = 'talknotes:' + FORM + ':' + (DESTINATION || 'local') + ':';
  const $ = id => document.getElementById(id);
  const notes = new Map(), fields = new Map([['overall', $('overall')]]);
  const inFlight = new Set(), dirtySince = new Map(), timers = new Map();
  let persistent = true, filtered = false, failCount = 0, retryAt = 0, backoff;
  let count = 0, lastStatus = '', lastEdit = 0;
  const uuid = () => crypto.randomUUID();
  const validSlide = id => id === 'overall' || (/^[1-9]\d{0,2}$/.test(id) && +id <= MAX_SLIDE);
  const hasText = n => Boolean(n && n.text.trim());
  const pending = n => n && n.state === 'pending';
  const errorMsg = message => {
    $('jumpError').hidden = !message;
    $('jumpError').textContent = message;
    $('jump').setAttribute('aria-invalid', String(Boolean(message)));
  };
  function read(key) {
    try { return JSON.parse(localStorage.getItem(prefix + key)); }
    catch { persistent = false; return null; }
  }
  function write(key, value) {
    try { localStorage.setItem(prefix + key, JSON.stringify(value)); }
    catch { persistent = false; }
  }
  function showStatus(message, mode = '', retry = false) {
    if (lastStatus !== message) $('status').textContent = lastStatus = message;
    $('state').dataset.mode = mode;
    $('retry').hidden = !retry;
  }
  function noteStatus(id) {
    if (id === 'overall') return;
    const note = notes.get(id);
    const badge = fields.get(id).previousElementSibling.querySelector('.saved');
    badge.textContent = !hasText(note) ? '' : note.state === 'saved' ? '✓ Saved'
      : note.state === 'queued' ? 'Queued' : '';
  }
  function renderStatus() {
    let used = 0, waiting = false, queued = false;
    for (const [id,n] of notes) {
      if (id !== 'overall' && hasText(n)) used++;
      if (pending(n)) waiting = true;
      if (n.state === 'queued') queued = true;
    }
    $('reviewText').textContent = filtered ? 'Show all slides' : 'My slides (' + used + ')';
    $('review').hidden = !used && !filtered;
    $('download').hidden = !used && !hasText(notes.get('overall'));
    if (!DESTINATION) {
      $('send').disabled = $('download').hidden;
      if (!persistent) return showStatus('Keep open', 'warning');
      return showStatus(notes.size ? 'Saved here' : 'Local draft');
    }
    if (waiting && (!navigator.onLine || failCount)) {
      const state = navigator.onLine ? 'Retrying' : 'Offline';
      return showStatus(persistent ? state + ' · saved locally' : state + ' · keep open', 'warning', navigator.onLine);
    }
    if (waiting) return showStatus('Saving…');
    if (queued) return showStatus('Queued for delivery');
    if (!navigator.onLine) return showStatus('Offline', 'warning');
    showStatus(notes.size ? 'All changes saved' : 'Autosave on');
  }

  // Each edit gets a stable upload ID. A retry sends exactly the same file.
  // Newer edits are stored independently of any previous request in flight.
  function edit(id, text) {
    const prev = notes.get(id);
    if (prev?.text === text || (!prev && !text.trim())) return;
    const time = Math.max(Date.now(), (prev?.time || 0) + 1, lastEdit + 1);
    const entry = {text, time, id: uuid(), state: DESTINATION ? 'pending' : 'draft', revision:(prev?.revision || 0) + 1};
    notes.set(id, entry);
    lastEdit = time;
    write(id, entry);
    noteStatus(id);
    renderStatus();
    if (!dirtySince.has(id)) dirtySince.set(id, Date.now());
    schedule(id);
  }
  function schedule(id, immediate = false) {
    clearTimeout(timers.get(id));
    if (!DESTINATION || !pending(notes.get(id)) || !navigator.onLine) return;
    const elapsed = Date.now() - (dirtySince.get(id) || Date.now());
    const delay = immediate ? 0 : Math.max(0, Math.min(1600, 9000 - elapsed));
    if (delay === 0) void send(id);
    else timers.set(id, setTimeout(() => send(id), delay));
  }
  function retryAll() {
    clearTimeout(backoff);
    retryAt = 0;
    failCount = 0;
    flush();
    renderStatus();
  }
  function flush() {
    for (const [id,n] of notes) if (pending(n)) schedule(id, true);
  }
  function retryLater() {
    if (retryAt > Date.now()) return;
    const delay = Math.min(60000, 2000 * (2 ** Math.min(failCount++, 5)));
    retryAt = Date.now() + delay;
    clearTimeout(backoff);
    backoff = setTimeout(() => { retryAt = 0; flush(); }, delay);
  }
  async function send(id) {
    const n = notes.get(id);
    if (!DESTINATION || !navigator.onLine || !pending(n) || inFlight.has(n.id) || Date.now() < retryAt) return;
    inFlight.add(n.id);
    dirtySince.delete(id);
    const payload = {
      form: FORM, respondent, slide: id === 'overall' ? id : Number(id),
      revision: n.revision, updated: new Date(n.time).toISOString(),
      edit: n.id, comment: n.text
    };
    const body = JSON.stringify({
      experimentID: DESTINATION,
      filename: 'talk-' + n.id + '.json',
      data: JSON.stringify(payload, null, 2)
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 62000);
    try {
      const response = await fetch(ENDPOINT, {method:'POST', credentials:'omit', referrerPolicy:'no-referrer',
        headers:{'Content-Type':'application/json'}, body, signal:controller.signal, keepalive:true});
      const result = await response.json();
      const queued = response.status === 202 && result?.error === null;
      const stored = response.status === 201 && !result?.error;
      const duplicate = ['FILE_EXISTS','OSF_FILE_EXISTS'].includes(result?.error);
      if (!stored && !queued && !duplicate) throw new Error('Save was not accepted');
      if (notes.get(id)?.id === n.id) {
        n.state = queued ? 'queued' : 'saved';
        if (read(id)?.id === n.id) write(id, n);
        noteStatus(id);
      }
      if (!retryAt) failCount = 0;
    } catch {
      if (notes.get(id)?.id === n.id && pending(n)) retryLater();
    } finally {
      clearTimeout(timeout);
      inFlight.delete(n.id);
      renderStatus();
    }
  }

  function resize(field) {
    if (field.id === 'overall') return;
    field.style.height = 'auto';
    field.style.height = (field.scrollHeight + 1) + 'px';
  }
  function bind(field,id) {
    field.addEventListener('input', () => {
      resize(field);
      edit(id,field.value);
    });
    field.addEventListener('blur', () => {
      schedule(id,true);
      if (filtered && id !== 'overall' && !hasText(notes.get(id))) {
        setTimeout(() => {
          if (filtered && !hasText(notes.get(id)) && field !== document.activeElement) {
            field.parentElement.hidden = true;
            if (![...notes].some(([key,n]) => key !== 'overall' && hasText(n))) setFilter(false);
          }
        },200);
      }
    });
  }
  function extend(to) {
    const fragment = document.createDocumentFragment();
    while (count < to) {
      const id = String(++count);
      const node = $('card').content.firstElementChild.cloneNode(true);
      const field = node.querySelector('textarea');
      const label = node.querySelector('label');
      label.htmlFor = field.id = 'slide-' + id;
      label.textContent = 'Slide ' + id;
      node.addEventListener('click',e => {
        if (e.target === node || e.target.classList.contains('line')) field.focus();
      });
      fields.set(id,field);
      bind(field,id);
      fragment.append(node);
    }
    $('cards').append(fragment);
  }
  function setFilter(value) {
    filtered = value;
    $('review').setAttribute('aria-pressed',String(filtered));
    $('slideTitle').textContent = filtered ? 'My slides' : 'Slide comments';
    for (const [id,field] of fields) {
      if (id === 'overall') continue;
      field.parentElement.hidden = filtered && !hasText(notes.get(id));
      if (!field.parentElement.hidden && field.value) resize(field);
    }
    renderStatus();
  }
  function jumpTo(id) {
    if (+id > count) extend(+id);
    if (filtered && !hasText(notes.get(id))) setFilter(false);
    const field = fields.get(id);
    field.focus({preventScroll:true});
    field.parentElement.scrollIntoView({block:'start',behavior:'instant'});
    if (field.value) field.setSelectionRange(field.value.length,field.value.length);
  }
  function loadNote(id,n) {
    if (!n || typeof n.text !== 'string' || n.text.length > LIMIT || !Number.isSafeInteger(n.time)
      || !Number.isSafeInteger(n.revision) || typeof n.id !== 'string' || !validSlide(id)) return;
    if (+id > count) extend(+id);
    const field = fields.get(id);
    const old = notes.get(id);
    if (old && old.time > n.time) return;
    notes.set(id,n);
    if (field.value !== n.text) {
      field.value = n.text;
      if (id !== 'overall' && filtered) field.parentElement.hidden = !hasText(n);
      resize(field);
    }
    noteStatus(id);
  }
  function summary() {
    const parts = ['Understanding Adaptive Intelligence — Gabriel Sarch'];
    for (const [id,field] of fields) {
      if (field.value.trim()) parts.push((id === 'overall' ? 'Overall feedback' : 'Slide '+id)+'\n'+field.value);
    }
    return parts.join('\n\n') + '\n';
  }
  function copyFile() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([summary()],{type:'text/plain;charset=utf-8'}));
    a.download = 'my-talk-feedback.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),3000);
  }

  // Keep unsent drafts. Start a fresh visit after a day without any edits.
  let respondent = read('respondent');
  if (typeof respondent !== 'string' || !/^[a-f0-9-]{36}$/.test(respondent)) {
    respondent = uuid();
    write('respondent',respondent);
  }
  if (!DESTINATION) {
    document.querySelector('.talk p').textContent = 'Your draft saves on this device. Use Email feedback to send your notes to Gabriel.';
    $('send').hidden = false;
    document.body.classList.add('local');
    $('send').onclick = () => {
      const value = summary();
      const address = 'mailto:gs1693@princeton.edu?subject=Job%20talk%20feedback';
      const body = '&body=' + encodeURIComponent(value.toWellFormed ? value.toWellFormed() : value);
      const long = body.length > 1700;
      $('mailText').value = value;
      $('mailHint').textContent = long ? 'Copy your notes first, then paste them into the email.' : 'Press Send in your email app to finish.';
      $('mail').href = address + (long ? '' : body);
      $('copy').textContent = 'Copy text';
      $('share').showModal();
    };
    $('dismiss').onclick = () => $('share').close();
    $('copy').onclick = async () => {
      $('mailText').select();
      try { await navigator.clipboard.writeText($('mailText').value); $('copy').textContent = 'Copied'; }
      catch { $('mailHint').textContent = 'Select and copy your notes above.'; }
    };
  }
  extend(SLIDES);
  bind($('overall'),'overall');
  $('app').hidden = false;
  const recent = [];
  try {
    for (const name of Object.keys(localStorage)) {
      if (!name.startsWith(prefix)) continue;
      const id = name.slice(prefix.length);
      if (!validSlide(id)) continue;
      const n = read(id);
      if (n) recent.push([id,n]);
    }
    if (DESTINATION && recent.length && recent.every(([,n]) => !pending(n) && Date.now()-n.time > 86400000)) {
      for (const [id] of recent) localStorage.removeItem(prefix+id);
      respondent = uuid();
      write('respondent',respondent);
      recent.length = 0;
    }
  } catch { persistent = false; }
  for (const [id,n] of recent) loadNote(id,n);
  $('jumpForm').addEventListener('submit', e => {
    e.preventDefault();
    const number = Number($('jump').value);
    if (!Number.isInteger(number) || number < 1 || number > MAX_SLIDE || !/^\d+$/.test($('jump').value.trim())) {
      errorMsg('Enter a slide number from 1 to ' + MAX_SLIDE + '.');
      $('jump').focus();
      return;
    }
    errorMsg('');
    $('jump').value='';
    jumpTo(String(number));
  });
  $('jump').addEventListener('input',() => errorMsg(''));
  $('jump').addEventListener('blur',() => errorMsg(''));
  $('toOverall').onclick = () => {
    $('overall').focus({preventScroll:true});
    $('overview').scrollIntoView({block:'start'});
  };
  $('retry').onclick = retryAll;
  $('download').onclick = copyFile;
  $('review').onclick = () => {
    setFilter(!filtered);
    $('slides').scrollIntoView({block:'start'});
    window.scrollBy(0,-document.querySelector('header').offsetHeight);
  };
  $('toStart').onclick = () => { setFilter(false); window.scrollTo(0,0); $('jump').focus({preventScroll:true}); };
  const marker = new IntersectionObserver(([item]) => $('slides').classList.toggle('scrolled',!item.isIntersecting),
    {rootMargin:'-55px 0px 0px'});
  marker.observe($('overview'));
  window.addEventListener('storage', e => {
    if (!e.key?.startsWith(prefix) || !e.newValue) return;
    const id = e.key.slice(prefix.length);
    if (!validSlide(id)) return;
    loadNote(id,read(id));
    renderStatus();
  });
  window.addEventListener('offline',renderStatus);
  window.addEventListener('online',retryAll);
  window.addEventListener('pagehide',flush);
  document.addEventListener('visibilitychange',() => { if (document.hidden) flush(); else retryAll(); });
  window.addEventListener('pageshow', () => { renderStatus(); flush(); });
  window.addEventListener('resize',() => { for (const [id] of notes) resize(fields.get(id)); });
  renderStatus();
  flush();
})().catch(() => {
  document.getElementById('status').textContent = 'Could not load. Please refresh.';
});
