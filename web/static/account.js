/* The "Sondes" page: the account's sensors and their keys, password, account deletion.
   Names are user input: written with textContent, never as HTML. */
import { api, $, el } from './api.js';

const fmt = (n) => Number(n || 0).toLocaleString('fr-FR');

function ago(ts) {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 90) return 'à l’instant';
  if (s < 5400) return `il y a ${Math.round(s / 60)} min`;
  if (s < 129600) return `il y a ${Math.round(s / 3600)} h`;
  return `il y a ${Math.round(s / 86400)} j`;
}

function fail(id, err) {
  if (err.status === 401) { location.href = '/login.html'; return; }
  $(id).textContent = err.message;
  $(id).hidden = false;
}

/* A key is only known right after it was made: show it with the lines to paste. */
function showKey(sensor) {
  $('fresh-name').textContent = sensor.name;
  $('fresh-key').textContent = sensor.key;
  $('fresh-inventory').textContent = `honeywatch_url=${location.origin}\nsensor_key=${sensor.key}`;
  $('copy').textContent = 'Copier';
  $('fresh').hidden = false;
  $('fresh').scrollIntoView({ block: 'start' });
}
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('fresh-key').textContent);
    $('copy').textContent = 'Copiée';
  } catch (err) {                                    // no clipboard access (plain HTTP): select it instead
    getSelection().selectAllChildren($('fresh-key'));
  }
});

let names = {};
function render(me) {
  $('who').textContent = me.email;
  const list = $('sensors');
  list.replaceChildren();
  names = {};
  if (!me.sensors.length) list.append(el('li', 'nothing', 'Aucune sonde. Ajoutes-en une pour obtenir une clé.'));
  for (const sensor of me.sensors) {
    names[sensor.id] = sensor.name;
    const li = el('li');
    const live = sensor.last_seen && Date.now() / 1000 - sensor.last_seen < 3600;
    const body = el('div', 'grow');
    body.append(el('div', 'name', sensor.name),
      el('div', 'meta', `clé hw_…${sensor.key_hint} · ${fmt(sensor.events)} attaques reçues`));
    const state = el('span', `state ${live ? 'on' : ''}`,
      sensor.last_seen ? `vue ${ago(sensor.last_seen)}` : 'jamais vue : à installer');
    const rotate = el('button', '', 'Nouvelle clé');
    rotate.type = 'button';
    rotate.dataset.rotate = sensor.id;
    const remove = el('button', 'danger', 'Supprimer');
    remove.type = 'button';
    remove.dataset.remove = sensor.id;
    li.append(body, state, rotate, remove);
    list.append(li);
  }
  $('add').hidden = me.sensors.length >= me.max_sensors;
}

async function refresh() {
  try { render(await api('GET', '/api/me')); } catch (err) {
    if (err.status === 401) location.href = '/login.html';
  }
}

$('sensors').addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  $('sensors-error').hidden = true;
  const id = button.dataset.rotate || button.dataset.remove;
  const name = names[id];
  try {
    if (button.dataset.rotate) {
      if (!confirm(`Nouvelle clé pour « ${name} » ? La sonde installée cessera d’envoyer tant que tu n’y auras pas mis la nouvelle clé.`)) return;
      const { key } = await api('POST', `/api/sensors/${id}/rotate`);
      showKey({ name, key });
    } else {
      if (!confirm(`Supprimer « ${name} » ? Elle ne pourra plus rien envoyer. Les attaques déjà reçues restent visibles.`)) return;
      await api('DELETE', `/api/sensors/${id}`);
    }
    await refresh();
  } catch (err) { fail('sensors-error', err); }
});

$('add').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('sensors-error').hidden = true;
  try {
    showKey(await api('POST', '/api/sensors', { name: $('add-name').value }));
    $('add-name').value = '';
    await refresh();
  } catch (err) { fail('sensors-error', err); }
});

$('pass').addEventListener('submit', async (e) => {
  e.preventDefault();
  const message = $('pass-message');
  try {
    await api('POST', '/api/me/password', { current: $('pass-current').value, new: $('pass-new').value });
    e.target.reset();
    message.className = 'hint';
    message.textContent = 'Mot de passe changé. Les autres navigateurs ont été déconnectés.';
    message.hidden = false;
  } catch (err) {
    message.className = 'error';
    fail('pass-message', err);
  }
});

$('delete').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('delete-error').hidden = true;
  if (!confirm('Supprimer définitivement le compte et toutes ses données ?')) return;
  try {
    await api('DELETE', '/api/me', { password: $('delete-password').value });
    location.href = '/login.html';
  } catch (err) { fail('delete-error', err); }
});

$('logout').addEventListener('click', async () => {
  try { await api('POST', '/api/auth/logout'); } catch (err) { /* the cookie is gone or the server is down */ }
  location.href = '/login.html';
});

try {
  const fresh = sessionStorage.getItem('hw-new-sensor');
  if (fresh) {
    sessionStorage.removeItem('hw-new-sensor');
    showKey(JSON.parse(fresh));
  }
} catch (err) { /* no sessionStorage: the key can be replaced with "Nouvelle clé" */ }

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 5000);   // the sensor turns "vue" when its setup reaches the server
