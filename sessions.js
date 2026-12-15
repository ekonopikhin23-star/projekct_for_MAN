import { supabase } from './supabase-client.js';

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const params = new URLSearchParams(location.search);
const codeFromUrl = (params.get('code') || '').toUpperCase();
let draft = null, current = null, poller = null, lastQuestionKey = '', lastFeedback = null;
let reportOpen = false, reportHtml = '';

try { draft = JSON.parse(localStorage.getItem('sessionQuizDraft') || 'null'); } catch (_) {}
if (draft && (!Array.isArray(draft.qs) || draft.qs.length < 3)) draft = null;

function note(message, bad=false) {
  const el = $('#notice');
  el.textContent = message || '';
  el.className = bad ? 'notice bad' : 'notice';
}
function modeName(mode) {
  return mode === 'live' ? 'Жива гра' : mode === 'homework' ? 'Домашнє завдання' : 'Самостійний тест';
}
function formatDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('uk-UA', { dateStyle:'medium', timeStyle:'short' });
}
function stopPolling() { if (poller) clearInterval(poller); poller = null; }
function startPolling(fn) {
  stopPolling();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await fn(); } finally { busy = false; }
  };
  tick();
  poller = setInterval(tick, 2500);
}

function readSavedSessions() {
  try { return JSON.parse(localStorage.getItem('quizSavedSessions') || '[]'); }
  catch (_) { return []; }
}
function saveSessionRecord(record) {
  const all=readSavedSessions().filter(x=>!(x.code===record.code && x.role===record.role));
  all.unshift(record);
  localStorage.setItem('quizSavedSessions',JSON.stringify(all.slice(0,40)));
}
async function loadMySessions() {
  const saved=readSavedSessions();
  let remote=[];
  try {
    const {data:{user}}=await supabase.auth.getUser();
    if(user) {
      const {data,error}=await supabase.rpc('get_my_quiz_sessions');
      if(!error && Array.isArray(data)) remote=data.map(s=>({...s,role:'host'}));
    }
  } catch (_) {}
  const byKey=new Map();
  [...saved,...remote].forEach(s=>byKey.set(s.role+':'+s.code,s));
  const items=[...byKey.values()].slice(0,30);
  const hostItems=items.filter(s=>s.role==='host');
  const participantItems=items.filter(s=>s.role==='participant');
  const render=(s,role)=>`
    <div class="history-entry" style="display:flex;gap:8px;align-items:stretch">
      <button class="history-item" data-code="${esc(s.code)}" data-role="${role}" style="flex:1;min-width:0">
        <span><b>${esc(s.title||'Кімната '+s.code)}</b><small>${role==='host'?'Ведучий':'Учасник'} · ${esc(modeName(s.mode))} · ${esc(s.status==='completed'?'Завершено':s.status==='active'?'Активна':'Очікує запуску')}</small></span>
        <strong>${esc(s.code)}</strong>
      </button>
      ${role==='participant'?'<button class="secondary" type="button" data-remove-participant="'+esc(s.code)+'" title="Прибрати зі списку">✕</button>':''}
    </div>`;
  $('#my-sessions').innerHTML=(items.length
    ? (hostItems.length?'<p class="eyebrow">Мої кімнати</p>'+hostItems.map(s=>render(s,'host')).join(''):'')
      +(participantItems.length?'<p class="eyebrow">Тести, до яких я приєднався</p>'+participantItems.map(s=>render(s,'participant')).join(''):'')
    : '<p class="muted">Після створення або приєднання кімнати вона з’явиться тут і залишиться після повторного відкриття сторінки.</p>');
  $('#my-sessions').querySelectorAll('[data-code]').forEach(b => b.onclick = () => {
    const item=items.find(s=>s.code===b.dataset.code && s.role===b.dataset.role);
    if(b.dataset.role==='participant') openParticipant(item.code,item.token||localStorage.getItem('quizParticipant:'+item.code));
    else openHost(b.dataset.code);
  });
  $('#my-sessions').querySelectorAll('[data-remove-participant]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const code=b.dataset.removeParticipant;
    const saved=readSavedSessions().filter(s=>!(s.code===code&&s.role==='participant'));
    localStorage.setItem('quizSavedSessions',JSON.stringify(saved));
    localStorage.removeItem('quizParticipant:'+code);
    loadMySessions();
    note('Кімнату прибрано з твоїх сесій. Сам тест і результати інших учасників не видалено.');
  });
}

let quizCatalog = [];
function loadQuizCatalog() {
  try { quizCatalog = JSON.parse(localStorage.getItem('sessionQuizCatalog') || '[]'); }
  catch (_) { quizCatalog = []; }
  const select = $('#quiz-select');
  const query = ($('#quiz-search').value || '').trim().toLocaleLowerCase('uk');
  const filtered = quizCatalog.filter(q => q.name.toLocaleLowerCase('uk').includes(query));
  const previous = select.value;
  select.innerHTML = '<option value="">— Обери квіз —</option>' + filtered.map(q =>
    '<option value="' + esc(q.id) + '">' + esc(q.name) + ' (' + q.qs.length + ' зап.)</option>'
  ).join('');
  if (filtered.some(q => q.id === previous)) select.value = previous;
  else if (!draft && filtered.length) select.value = filtered[0].id;
  select.disabled = filtered.length === 0;
  if (!filtered.length) select.innerHTML = '<option value="">Квізів не знайдено</option>';
  updateSelectedQuiz();
}
function updateSelectedQuiz() {
  const selected = quizCatalog.find(q => q.id === $('#quiz-select').value);
  draft = selected && Array.isArray(selected.qs) ? selected : null;
  const el = $('#draft-info');
  if (!draft) {
    el.textContent = 'Не знайдено квізів. Спочатку створи або відкрий квіз на головній сторінці.';
    $('#create-session').disabled = true;
    return;
  }
  el.textContent = draft.qs.length + ' запитань доступно для кімнати.';
  $('#session-title').value = draft.name || 'Мій квіз';
  $('#create-session').disabled = draft.qs.length < 3;
  if (draft.qs.length < 3) el.textContent += ' Для створення кімнати потрібно щонайменше 3 запитання.';
}
$('#quiz-search').addEventListener('input', loadQuizCatalog);
$('#quiz-select').addEventListener('change', updateSelectedQuiz);
function renderDraft() { loadQuizCatalog(); }

function showSessionPanel(which) {
  const create = which === 'create';
  $('#create-panel').hidden = !create;
  $('#join-panel').hidden = create;
  $('#show-create').classList.toggle('active', create);
  $('#show-join').classList.toggle('active', !create);
  $('#show-create').setAttribute('aria-selected', String(create));
  $('#show-join').setAttribute('aria-selected', String(!create));
}
$('#show-create').addEventListener('click', () => showSessionPanel('create'));
$('#show-join').addEventListener('click', () => showSessionPanel('join'));

$('#mode').addEventListener('change', () => {
  $('#deadline-wrap').hidden = $('#mode').value !== 'homework';
});

$('#create-session').onclick = async () => {
  try {
    if (!draft || !Array.isArray(draft.qs) || draft.qs.length < 3) throw new Error('Оберіть квіз щонайменше з трьома запитаннями.');
    const mode = $('#mode').value;
    let dueAt = null;
    if (mode === 'homework') {
      if (!$('#deadline').value) throw new Error('Встановіть термін виконання.');
      dueAt = new Date($('#deadline').value).toISOString();
    }
    const quizData = { qs: draft.qs.map(q => ({ q: String(q.q || '').slice(0,500), o: (q.o || []).slice(0,4).map(x=>String(x).slice(0,300)) })) , shuffle_questions: $('#shuffle-questions')?.checked !== false };
    const { data, error } = await supabase.rpc('create_quiz_session', {
      p_title: $('#session-title').value.trim(),
      p_quiz_data: quizData,
      p_mode: mode,
      p_due_at: dueAt
    });
    if (error) throw error;
    localStorage.removeItem('sessionQuizDraft');
    draft = null;
    localStorage.setItem('quizHost:' + data.code, data.host_token);
    saveSessionRecord({role:'host',code:data.code,host_token:data.host_token,title:$('#session-title').value.trim(),mode,status:'lobby',created_at:new Date().toISOString()});
    note('Кімнату створено. Код для учасників: ' + data.code + '. Збережи ключ ведучого для повернення до кімнати.');
    await openHost(data.code);
    await loadMySessions();
  } catch (e) { note(e.message || 'Не вдалося створити кімнату.', true); }
};

$('#join-session').onclick = async () => {
  try {
    const code = $('#join-code').value.trim().toUpperCase();
    const nickname = $('#nickname').value.trim();
    if (!code || !nickname) throw new Error('Введіть код кімнати та своє ім’я.');
    const { data, error } = await supabase.rpc('join_quiz_session', { p_code: code, p_nickname: nickname });
    if (error) throw error;
    localStorage.setItem('quizParticipant:' + data.code, data.token);
    saveSessionRecord({role:'participant',code:data.code,token:data.token,title:data.title,mode:data.mode,status:data.status,nickname});
    note('Ви приєдналися до кімнати ' + data.title + '.');
    await openParticipant(data.code, data.token);
  } catch (e) { note(e.message || 'Не вдалося приєднатися.', true); }
};

$('#join-code').value = codeFromUrl;
$('#my-sessions').addEventListener('click', e => {
  const b=e.target.closest('[data-code]');
  if (!b) return;
  const item=readSavedSessions().find(s=>s.code===b.dataset.code&&s.role===b.dataset.role);
  if (b.dataset.role==='participant') {
    if(item?.token) openParticipant(item.code,item.token);
  } else openHost(b.dataset.code);
});

async function openHost(code) {
  stopPolling();
  $('#room').hidden = false;
  $('#room').scrollIntoView({behavior:'smooth',block:'start'});
  const hostToken = localStorage.getItem('quizHost:' + code);
  current = { role:'host', code, hostToken };
  startPolling(async () => {
    try {
      const { data, error } = await supabase.rpc('get_quiz_session', { p_code: code, p_token: null, p_host_token: hostToken });
      if (error) throw error;
      const saved=readSavedSessions();
      const idx=saved.findIndex(x=>x.code===code&&x.role==='host');
      if(idx>=0){saved[idx].title=data.title;saved[idx].mode=data.mode;saved[idx].status=data.status;localStorage.setItem('quizSavedSessions',JSON.stringify(saved));}
      renderHost(data, code);
    } catch(e) { note(e.message || 'Не вдалося оновити кімнату.', true); }
  });
}

function renderHost(data, code) {
  current.data = data;
  $('#room-content').innerHTML = `
    <div class="room-head"><div><p class="eyebrow">${esc(modeName(data.mode))}</p><h2>${esc(data.title)}</h2></div><div class="pin"><small>КОД ДЛЯ УЧАСНИКІВ</small><b>${esc(code)}</b></div></div>
    <p class="muted">Статус: <b>${esc(data.status==='lobby'?'Очікування':data.status==='active'?'Тест триває':'Завершено')}</b>${data.due_at?' · До '+esc(formatDate(data.due_at)):''}</p>
    <div class="stat-grid"><div><b>${data.participants.length}</b><small>Учасників</small></div><div><b>${data.total}</b><small>Запитань</small></div><div><b>${data.current_index+1}</b><small>Поточне питання</small></div></div>
    ${data.status==='lobby'?'<p class="muted">Учасники можуть приєднуватися за кодом. Натисни «Почати», коли будеш готовий.</p>':''}
    ${data.status==='active' && data.mode==='live' && data.question ? `<div class="question-host"><small>Питання ${data.current_index+1} з ${data.total}</small><h3>${esc(data.question.q)}</h3><ol>${data.question.o.map(x=>'<li>'+esc(x)+'</li>').join('')}</ol></div>`:''}
    <div class="row">
      ${data.status==='lobby'?'<button class="primary" id="host-start">▶ Почати</button>':''}
      ${data.status==='active' && data.mode==='live'?'<button class="primary" id="host-next">'+(data.current_index+1>=data.total?'Завершити тест':'Наступне питання →')+'</button>':''}
      ${data.status==='active' && data.mode!=='live'?'<button class="primary" id="host-finish">Завершити завдання</button>':''}
      <button class="secondary" id="copy-code">Копіювати код</button>
    </div>
    <h3>Учасники та результати</h3>
    ${data.participants.length?'<div class="results">'+data.participants.map((p,i)=>`<div class="result-row"><b>${i+1}. ${esc(p.nickname)}</b><span>${p.score} балів · ${p.answered||0}/${data.total} відповідей ${p.completed?'· завершив': ''}</span></div>`).join('')+'</div>':'<p class="muted">Ще ніхто не приєднався.</p>'}
    ${data.status==='completed'?'<p class="success">Кімнату завершено. Результати збережені.</p>':''}
    <div class="row"><button class="secondary" id="view-report">${reportOpen?'Оновити відповіді учнів':'Переглянути відповіді учнів'}</button><button class="secondary" id="delete-session">Видалити кімнату</button></div>
    <div id="session-report" ${reportOpen?'':'hidden'}>${reportOpen?(reportHtml||'<p class="muted">Завантаження відповідей…</p>'):''}</div>
  `;
  $('#host-start')?.addEventListener('click', async()=>hostAction('start_quiz_session',data.id));
  $('#host-next')?.addEventListener('click', async()=>hostAction('advance_quiz_session',data.id));
  $('#host-finish')?.addEventListener('click', async()=>hostAction('finish_quiz_session',data.id));
  $('#copy-code')?.addEventListener('click',()=>navigator.clipboard?.writeText(code).then(()=>note('Код скопійовано.')).catch(()=>note('Код кімнати: '+code)));
  $('#view-report')?.addEventListener('click',()=>loadSessionReport(code));
  $('#delete-session')?.addEventListener('click',()=>deleteSession(data.id,code));
}
async function loadSessionReport(code) {
  reportOpen = true;
  reportHtml = '<p class="muted">Завантаження відповідей…</p>';
  const target=$('#session-report');
  if(target){target.hidden=false;target.innerHTML=reportHtml;}
  try {
    const {data,error}=await supabase.rpc('get_quiz_session_report',{p_code:code,p_host_token:current?.hostToken||null});
    if(error) throw error;
    reportHtml=(data.participants||[]).map(p=>`
      <section class="question-host">
        <h3>${esc(p.nickname)} — ${p.score} балів</h3>
        ${(p.answers||[]).map((a,i)=>`<div class="result-row"><div><b>${i+1}. ${esc(a.question)}</b><br><span>Відповідь: ${esc(a.answer||'Не відповів')} · Правильна: ${esc(a.correct_answer)}</span></div><strong class="${a.is_correct?'success':''}">${a.is_correct?'✓':'✗'}</strong></div>`).join('')||'<p class="muted">Відповідей поки немає.</p>'}
      </section>`).join('')||'<p class="muted">Учасників поки немає.</p>';
  } catch(e) { reportHtml='<p class="notice bad">'+esc(e.message)+'</p>'; }
  const liveTarget=$('#session-report');
  if(liveTarget){liveTarget.hidden=false;liveTarget.innerHTML=reportHtml;}
}
async function deleteSession(id,code) {
  if(!confirm('Видалити тест і всі відповіді учасників? Цю дію неможливо скасувати.')) return;
  try {
    const {error}=await supabase.rpc('delete_quiz_session',{p_session_id:id,p_host_token:current?.hostToken||null});
    if(error) throw error;
    localStorage.removeItem('quizHost:'+code);
    localStorage.setItem('quizSavedSessions',JSON.stringify(readSavedSessions().filter(x=>x.code!==code)));
    stopPolling(); current=null; $('#room').hidden=true;
    note('Тест і всі його результати видалено.');
    await loadMySessions().catch(()=>{});
  } catch(e) { note(e.message||'Не вдалося видалити тест.',true); }
}
async function hostAction(fn,id) {
  try { const {error}=await supabase.rpc(fn,{p_session_id:id,p_host_token:current?.hostToken||null}); if(error)throw error; note('Зміни збережено.'); }
  catch(e){note(e.message||'Дія не виконалася.',true);}
}

async function openParticipant(code, token) {
  stopPolling();
  $('#room').hidden = false;
  $('#room').scrollIntoView({behavior:'smooth',block:'start'});
  current = { role:'participant', code, token };
  lastQuestionKey='';
  startPolling(async () => {
    try {
      const { data, error } = await supabase.rpc('get_quiz_session', { p_code: code, p_token: token });
      if (error) throw error;
      const saved=readSavedSessions();
      const idx=saved.findIndex(x=>x.code===code&&x.role==='participant');
      if(idx>=0){saved[idx].title=data.title;saved[idx].mode=data.mode;saved[idx].status=data.status;localStorage.setItem('quizSavedSessions',JSON.stringify(saved));}
      renderParticipant(data, code, token);
    } catch(e) { note(e.message || 'Не вдалося оновити тест.', true); }
  });
}

function renderParticipant(data, code, token) {
  current.data = data;
  const key = data.current_index + ':' + data.status + ':' + Boolean(data.question);
  if (key === lastQuestionKey && $('#room-content').dataset.questionKey === key) {
    $('#participant-score').textContent = data.score + ' балів';
    return;
  }
  lastQuestionKey=key;
  $('#room-content').dataset.questionKey=key;
  let body='';
  if(data.status==='lobby') body='<div class="waiting">⏳ Очікуємо, поки вчитель почне тест…</div>';
  else if(data.status==='completed' || data.completed) body=`<div class="finished"><div class="trophy">🏆</div><h2>Тест завершено!</h2><p>Твій результат: <b>${data.score} з ${data.total}</b></p></div>`;
  else if(data.waiting || !data.question) body='<div class="waiting">✓ Відповідь прийнято. Очікуй наступне питання.</div>';
  else body=`
    <p class="eyebrow">${esc(modeName(data.mode))} · Питання ${data.current_index+1} з ${data.total}</p>
    <h2 class="student-question">${esc(data.question.q)}</h2>
    <div class="answers">${data.question.o.map((o,i)=>`<button class="answer" data-answer="${i}">${esc(o)}</button>`).join('')}</div>
  `;
  $('#room-content').innerHTML = `
    <div class="room-head"><div><p class="eyebrow">${esc(modeName(data.mode))}</p><h2>${esc(data.title)}</h2></div><div class="pin smallpin"><small>ТВІЙ РЕЗУЛЬТАТ</small><b id="participant-score">${data.score} балів</b></div></div>
    ${body}
  `;
  $('#room-content').querySelectorAll('[data-answer]').forEach(b=>b.onclick=async()=>{
    $('#room-content').querySelectorAll('.answer').forEach(x=>x.disabled=true);
    try {
      const answer=data.question.o[Number(b.dataset.answer)];
      const {data:result,error}=await supabase.rpc('submit_quiz_answer',{p_code:code,p_token:token,p_question_index:data.current_index,p_answer:answer});
      if(error)throw error;
      note(result.correct?'Правильно! +1 бал.':'Не зовсім. Правильна відповідь: '+result.correct_answer);
      if(result.completed) {
        await new Promise(r=>setTimeout(r,900));
      }
      await new Promise(r=>setTimeout(r,700));
      const {data:next,error:nextError}=await supabase.rpc('get_quiz_session',{p_code:code,p_token:token});
      if(nextError)throw nextError;
      renderParticipant(next,code,token);
    } catch(e){note(e.message||'Не вдалося зберегти відповідь.',true);await openParticipant(code,token);}
  });
}

$('#back-app').onclick=()=>{stopPolling();location.href='app.html';};
window.addEventListener('beforeunload',stopPolling);

renderDraft();
loadMySessions().catch(e=>note(e.message,true));
const rememberedToken = codeFromUrl ? localStorage.getItem('quizParticipant:'+codeFromUrl) : null;
if (codeFromUrl && rememberedToken) openParticipant(codeFromUrl,rememberedToken);
else if (codeFromUrl && localStorage.getItem('quizHost:' + codeFromUrl)) openHost(codeFromUrl);
else {
  const saved=readSavedSessions();
  const last=saved[0];
  if(last?.role==='host' && localStorage.getItem('quizHost:'+last.code)) openHost(last.code);
  else if(last?.role==='participant' && localStorage.getItem('quizParticipant:'+last.code)) openParticipant(last.code,last.token||localStorage.getItem('quizParticipant:'+last.code));
}
