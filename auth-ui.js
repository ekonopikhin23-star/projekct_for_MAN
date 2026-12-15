// auth-ui.js
import { authApi, supabase } from './supabase-client.js';

let currentUser = null, currentProfile = null;
const listeners = new Set();
export function onAuthChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit() { listeners.forEach(fn => fn(currentUser, currentProfile)); }

export async function initAuth() {
  const { data: { subscription } } = authApi.onAuthStateChange(async (event, session) => {
    currentUser = session?.user ?? null;
    currentProfile = currentUser ? await authApi.getProfile(currentUser.id).catch(() => null) : null;
    if (currentProfile?.banned) { currentUser = null; currentProfile = null; await supabase.auth.signOut(); alert('Ваш обліковий запис заблоковано адміністрацією.'); }
    emit(); updateHeader();
  });
  const { data: { user } } = await supabase.auth.getUser();
  currentUser = user;
  currentProfile = user ? await authApi.getProfile(user.id).catch(() => null) : null;
  if (currentProfile?.banned) { currentUser = null; currentProfile = null; await supabase.auth.signOut(); alert('Ваш обліковий запис заблоковано адміністрацією.'); }
  updateHeader();
  return () => subscription.unsubscribe();
}

function updateHeader() {
  const authArea = document.getElementById('auth-area');
  if (!authArea) return;
  if (currentUser) {
    const name = currentProfile?.username || currentUser.email?.split('@')[0] || 'Користувач';
    const avatar = currentProfile?.avatar_url || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`;
    authArea.innerHTML = `
      <div class="user-menu" style="display:flex;align-items:center;gap:8px">
        <img src="${avatar}" style="width:28px;height:28px;border-radius:50%;border:2px solid var(--ink)">
        <span style="font-weight:600;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(name)}</span>
        <button id="btn-profile" class="btn ghost sm" style="padding:6px 10px;font-size:13px">Профіль</button>
        <button id="btn-logout" class="btn ghost sm" style="padding:6px 10px;font-size:13px">Вихід</button>
      </div>`;
    document.getElementById('btn-profile')?.addEventListener('click', showProfileModal);
    document.getElementById('btn-logout')?.addEventListener('click', () => authApi.signOut());
  } else {
    authArea.innerHTML = `
      <button id="btn-login" class="btn ghost sm">Увійти</button>
      <button id="btn-signup" class="btn sm">Реєстрація</button>`;
    document.getElementById('btn-login')?.addEventListener('click', () => showAuthModal('login'));
    document.getElementById('btn-signup')?.addEventListener('click', () => showAuthModal('signup'));
  }
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function showAuthModal(mode) {
  const isLogin = mode === 'login';
  const html = `<div class="stage" style="max-width:380px"><h2>${isLogin?'Увійти':'Реєстрація'}</h2>
    <div class="f"><label>Email <input type="email" id="auth-email" required autocomplete="email"></label>
    <label>Пароль <input type="password" id="auth-pass" required autocomplete="${isLogin?'current-password':'new-password'}"></label>
    ${!isLogin?'<label>Нікнейм <input type="text" id="auth-name" required minlength="2" maxlength="30" autocomplete="username"></label>':''}</div>
    <div class="row" style="display:flex;justify-content:center;align-items:center;flex-wrap:wrap;gap:10px"><button class="btn" id="auth-submit">${isLogin?'Увійти':'Зареєструватися'}</button>
    <button class="btn ghost" id="auth-cancel">Скасувати</button></div>
    <div class="row" style="display:flex;justify-content:center;align-items:center;flex-wrap:wrap;gap:10px;margin-top:12px"><button class="btn ghost sm" id="auth-github">GitHub</button>
    <button class="btn ghost sm" id="auth-google">Google</button></div>
    <p class="err" id="auth-err" hidden></p></div>`;
  showModal(html);
  document.getElementById('auth-submit').onclick = handleAuthSubmit;
  document.getElementById('auth-cancel').onclick = closeModal;
  document.getElementById('auth-github').onclick = () => authApi.signInWithOAuth('github');
  document.getElementById('auth-google').onclick = async () => {
    const errEl = document.getElementById('auth-err');
    try { await authApi.signInWithOAuth('google'); }
    catch (e) { errEl.textContent = e.message || 'Не вдалося почати вхід через Google.'; errEl.hidden = false; }
  };
}

async function handleAuthSubmit() {
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-pass').value;
  const name = document.getElementById('auth-name')?.value.trim();
  const errEl = document.getElementById('auth-err'); errEl.hidden = true;
  try {
    if (name) {
      await authApi.signUp(email, password, name);
      closeModal();
      showModal(`<div class="stage" style="max-width:380px;text-align:center">
        <h2>Реєстрація успішна!</h2>
        <p>Підтвердіть свою електронну пошту. Ми надіслали лист із посиланням для підтвердження на вказану адресу.</p>
        <button class="btn" id="signup-confirm-close">Зрозуміло</button>
      </div>`);
      document.getElementById('signup-confirm-close').onclick = closeModal;
    } else {
      await authApi.signIn(email, password);
      closeModal();
    }
  } catch (e) { errEl.textContent = e.message; errEl.hidden = false; }
}

function showProfileModal() {
  const html = `<div class="stage" style="max-width:420px"><h2>Профіль</h2>
    ${currentProfile?.avatar_url?`<img src="${currentProfile.avatar_url}" style="width:80px;height:80px;border-radius:50%;border:2px solid var(--ink);margin-bottom:12px">`:''}
    <div class="f"><label>Нікнейм <input type="text" id="pf-name" value="${escapeHtml(currentProfile?.username||'')}" maxlength="30"></label>
    <label>GitHub нік <input type="text" id="pf-github" value="${escapeHtml(currentProfile?.github_login||'')}" maxlength="39" placeholder="без @"></label></div>
    <div class="row" style="display:flex;justify-content:center;align-items:center;flex-wrap:wrap;gap:10px"><button class="btn" id="pf-save">Зберегти</button><button class="btn ghost" id="pf-close">Закрити</button></div>
    <p class="fm" id="pf-msg"></p></div>`;
  showModal(html);
  document.getElementById('pf-save').onclick = async () => {
    const msg = document.getElementById('pf-msg');
    try { await authApi.updateProfile({ username: document.getElementById('pf-name').value.trim()||null, github_login: document.getElementById('pf-github').value.trim()||null });
      msg.textContent = 'Збережено'; msg.style.color = 'var(--ok)'; setTimeout(closeModal, 800); }
    catch (e) { msg.textContent = e.message; msg.style.color = 'var(--bad)'; }
  };
  document.getElementById('pf-close').onclick = closeModal;
}

function showModal(html) {
  closeModal();
  const o = document.createElement('div');
  o.id = 'auth-modal-overlay';
  o.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;height:100dvh;box-sizing:border-box;background:#0008;display:flex;align-items:center;justify-content:center;z-index:10000;padding:16px;overflow:auto';
  const xpSkin = document.documentElement.dataset.skin === 'xp';
  const winColors = xpSkin
    ? 'background:#ece9d8;color:#000;border:1px solid #0831d9;border-radius:9px 9px 0 0;box-shadow:4px 6px 16px #0007;'
    : 'background:var(--card,#fff);color:var(--ink,#12263a);border:1px solid var(--line,#c6d6df);border-radius:18px;box-shadow:0 24px 70px #0005;';
  const bodyColors = xpSkin ? 'background:#ece9d8;' : 'background:var(--card,#fff);';
  o.innerHTML = `<style>
    #auth-modal-overlay .win{background:var(--card,#fff);color:var(--ink,#12263a)}
    #auth-modal-overlay .wbody{background:var(--card,#fff);color:var(--ink,#12263a)}
    #auth-modal-overlay .stage{background:var(--card,#fff);color:var(--ink,#12263a)}
    #auth-modal-overlay .stage input{display:block;width:100%;min-width:0;box-sizing:border-box;margin-top:5px;padding:11px 12px;border:1px solid var(--line,#c6d6df);border-radius:10px;background:var(--bg,#f5f8fa);color:var(--ink,#12263a);font:inherit}
    #auth-modal-overlay .stage label{display:block}
    @media(max-width:480px){#auth-modal-overlay{align-items:center!important;padding:12px!important}#auth-modal-overlay .win{width:100%!important;max-height:calc(100dvh - 24px);overflow:auto}#auth-modal-overlay .stage{padding:16px!important}}
  </style><div class="win" style="position:relative;inset:auto;float:none;flex:0 1 460px;width:min(460px,calc(100vw - 32px));max-width:460px;min-width:0;margin:auto;transform:none;box-sizing:border-box;${winColors}"><div class="wbody" style="width:100%;max-width:100%;box-sizing:border-box;margin:0 auto;${bodyColors}">${html}</div></div>`;
  const stage = o.querySelector('.stage');
  if (stage) stage.style.cssText += ';width:100%;max-width:420px;box-sizing:border-box;margin:0 auto;background:var(--card,#fff);color:var(--ink,#12263a)';
  o.onclick = e => { if (e.target === o) closeModal(); };
  document.body.appendChild(o);
  document.addEventListener('keydown', onEsc);
}
function closeModal() { document.getElementById('auth-modal-overlay')?.remove(); document.removeEventListener('keydown',onEsc); }
function onEsc(e){if(e.key==='Escape')closeModal();}

export function getCurrentUser(){return currentUser;}
export function getCurrentProfile(){return currentProfile;}
export function requireAuth(){return currentUser?Promise.resolve(currentUser):Promise.reject(new Error('Не авторизований'));}
