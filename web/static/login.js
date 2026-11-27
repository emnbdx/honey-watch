/* Sign in, or create an account. A new account comes with a first sensor, whose key is
   handed to the "Sondes" page through sessionStorage (it is shown once). */
import { api, $ } from './api.js';

let signup = new URLSearchParams(location.search).has('signup');

function render() {
  $('title').textContent = signup ? 'Créer un compte' : 'Connexion';
  $('submit').textContent = signup ? 'Créer mon compte' : 'Se connecter';
  $('switch-text').textContent = signup ? 'Déjà un compte ?' : 'Pas encore de compte ?';
  $('switch').textContent = signup ? 'Se connecter' : 'Créer un compte';
  $('hint').hidden = !signup;
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  $('password').minLength = signup ? 10 : 1;
  $('error').hidden = true;
}

$('switch').addEventListener('click', () => { signup = !signup; render(); });

$('auth').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('submit').disabled = true;
  $('error').hidden = true;
  try {
    const body = { email: $('email').value, password: $('password').value };
    if (signup) {
      const { sensor } = await api('POST', '/api/auth/signup', body);
      try { sessionStorage.setItem('hw-new-sensor', JSON.stringify(sensor)); } catch (err) { /* shown as "new key" instead */ }
      location.href = '/account.html';
    } else {
      await api('POST', '/api/auth/login', body);
      location.href = '/';
    }
  } catch (err) {
    $('error').textContent = err.message;
    $('error').hidden = false;
    $('submit').disabled = false;
  }
});

(async () => {
  try { await api('GET', '/api/me'); location.replace('/'); return; } catch (err) { /* not signed in: stay */ }
  try {
    const { signup: open } = await api('GET', '/api/config');
    if (!open) { signup = false; $('switch-line').hidden = true; }
  } catch (err) { /* server down: the form will say so */ }
  render();
})();
render();
