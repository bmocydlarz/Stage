import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { MON_PROFIL, MODELE_LETTRE } from "./lettre.js";

const firebaseConfig = {
    apiKey: "AIzaSyAkOE-XWdAlgT2ihoPkBUtR2lmvE78JfMA",
    authDomain: "enisebet.firebaseapp.com",
    projectId: "enisebet",
    storageBucket: "enisebet.firebasestorage.app",
    messagingSenderId: "389153667220",
    appId: "1:389153667220:web:0c3530e05911c0da1e5c81"
};
const auth = getAuth(initializeApp(firebaseConfig));
const db = getFirestore();

const ADMIN_EMAIL = 'baptiste.mocydlarz@enise.fr';
const API_URL = 'https://pumped-uniformly-elf.ngrok-free.app';
const RADII = [5, 10, 20, 30, 50, 100];
const DEFAULT_RADIUS = 30;
const SOURCES = { linkedin: 'LinkedIn', indeed: 'Indeed', jobteaser: 'JobTeaser' };

let email = null;
let offers = [];
let statuses = {};        // url -> 'applied' | 'accepted' | 'hidden' | 'open'
let appliedDates = {};
let appliedOffers = {};   // copie des offres postulées, car le scraper remplace la liste à chaque passage
let knownUrls = null;
let newUrls = new Set();
let zones = [];           // [{ ville, departement, region, lat, lon, rayon }]
let keywords = { js: [], jt: [] };
let configLoaded = false;
let openUrl = null;
const letters = {};       // url -> { text, state }
const filters = { text: '', zone: '', source: '' };
let sortOrder = localStorage.getItem('tri') === 'desc' ? 'desc' : 'asc';

// ===== OUTILS =====
const $ = id => document.getElementById(id);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// Le scraper convertit tout en texte : les valeurs vides arrivent en "nan" ou "None".
const clean = v => ['nan', 'none', 'nat', ''].includes(String(v ?? '').trim().toLowerCase()) ? '' : String(v).trim();
const fold = v => clean(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const plural = (n, word) => `${n} ${word}${n > 1 ? 's' : ''}`;
const safeUrl = u => /^https?:\/\//i.test(u) ? u : '#';

function formatDate(value) {
    const d = new Date(clean(value));
    return isNaN(d) ? '' : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

function setStatusText(id, text, kind = '') {
    $(id).textContent = text;
    $(id).dataset.kind = kind;
}

let toastTimer;
function toast(text, undo) {
    clearTimeout(toastTimer);
    $('toast-text').textContent = text;
    $('toast-undo').hidden = !undo;
    $('toast-undo').onclick = () => { $('toast').hidden = true; undo(); };
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}

async function api(path, { post = false, body } = {}) {
    const token = await auth.currentUser.getIdToken();
    const res = await fetch(API_URL + path, {
        method: post ? 'POST' : 'GET',
        headers: {
            'Authorization': `Bearer ${token}`,
            'ngrok-skip-browser-warning': 'true',
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) throw new Error(`API ${path} : ${res.status}`);
    return res;
}

const saveUser = data => setDoc(doc(db, 'statuses', email), data, { merge: true });

// ===== CONNEXION =====
const AUTH_ERRORS = {
    'auth/invalid-credential': 'Adresse ou mot de passe incorrect.',
    'auth/wrong-password': 'Adresse ou mot de passe incorrect.',
    'auth/user-not-found': 'Aucun compte avec cette adresse.',
    'auth/email-already-in-use': 'Un compte existe déjà avec cette adresse. Connecte-toi.',
    'auth/too-many-requests': 'Trop de tentatives. Réessaie plus tard.',
    'auth/network-request-failed': 'Connexion impossible. Vérifie ton réseau.'
};

$('auth-form').addEventListener('submit', async e => {
    e.preventDefault();
    const mail = $('email').value.toLowerCase().trim();
    const pass = $('pass').value;
    const error = $('auth-error');
    error.textContent = '';
    if (!mail.endsWith('@enise.fr')) { error.textContent = 'Utilise ton adresse @enise.fr.'; return; }
    if (pass.length < 6) { error.textContent = 'Le mot de passe doit faire au moins 6 caractères.'; return; }
    const action = e.submitter?.dataset.mode === 'signup' ? createUserWithEmailAndPassword : signInWithEmailAndPassword;
    try { await action(auth, mail, pass); }
    catch (err) { error.textContent = AUTH_ERRORS[err.code] || `Connexion impossible (${err.code || err.message}).`; }
});

$('logout').onclick = () => signOut(auth).then(() => location.reload());

onAuthStateChanged(auth, async user => {
    $('auth-screen').hidden = !!user;
    $('app').hidden = !user;
    if (!user) return;
    email = user.email.toLowerCase();
    $('user-name').textContent = email.split('@')[0].split('.')
        .map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    $('tab-btn-admin').hidden = email !== ADMIN_EMAIL;
    try {
        await loadUser();
    } catch (err) {
        // Sans les statuts, on n'affiche rien : les offres écartées réapparaîtraient.
        console.error(err);
        showLoadError();
        return;
    }
    await loadOffers();
    setInterval(checkNewOffers, 5 * 60 * 1000);
});

// ===== CHARGEMENT =====
async function loadUser() {
    const snap = await getDoc(doc(db, 'statuses', email));
    const data = snap.exists() ? snap.data() : {};
    statuses = data.statuses || {};
    appliedDates = data.appliedDates || {};
    appliedOffers = data.appliedOffers || {};
    knownUrls = data.knownUrls ? new Set(data.knownUrls) : null;
    zones = Array.isArray(data.zones) ? data.zones : [];
}

function showLoadError() {
    $('offer-count').textContent = '';
    $('offer-list').innerHTML = '<li class="empty">Impossible de charger tes offres. Vérifie ta connexion, puis recharge la page.</li>';
}

async function loadOffers() {
    $('refresh').disabled = true;
    try {
        const snap = await getDoc(doc(db, 'jobs', email));
        offers = snap.exists() ? (snap.data().offers || []).filter(j => clean(j.job_url)) : [];
        const urls = offers.map(j => j.job_url);
        newUrls = new Set(knownUrls ? urls.filter(u => !knownUrls.has(u)) : []);
        knownUrls = new Set(urls);
        $('new-banner').hidden = true;
        saveUser({ knownUrls: urls }).catch(console.error);
        buildFilters();
        renderOffers();
        renderApplied();
    } catch (err) {
        console.error(err);
        showLoadError();
    } finally {
        $('refresh').disabled = false;
    }
}
$('refresh').onclick = loadOffers;
$('new-banner').onclick = () => { showTab('offers'); loadOffers(); };

async function checkNewOffers() {
    try {
        const snap = await getDoc(doc(db, 'jobs', email));
        if (!snap.exists()) return;
        const count = (snap.data().offers || [])
            .filter(j => !knownUrls.has(j.job_url) && statuses[j.job_url] !== 'hidden').length;
        if (!count) return;
        $('new-banner').textContent = `Afficher ${count > 1 ? `${count} nouvelles offres` : 'la nouvelle offre'}`;
        $('new-banner').hidden = false;
    } catch (err) { console.error(err); }
}

// ===== NAVIGATION =====
function showTab(tab) {
    document.querySelectorAll('[data-tab]').forEach(b => {
        if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
        $('tab-' + b.dataset.tab).hidden = b.dataset.tab !== tab;
    });
    window.scrollTo(0, 0);
    if (tab === 'admin') { renderZones(); if (!configLoaded) loadConfig(); }
}
document.querySelectorAll('[data-tab]').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });

// ===== FILTRES =====
const zoneOf = j => clean(j.location_search) || clean(j.location);

function fillSelect(id, key, values, allLabel, label = v => v) {
    if (!values.includes(filters[key])) filters[key] = '';
    $(id).innerHTML = `<option value="">${allLabel}</option>` +
        values.map(v => `<option value="${esc(v)}">${esc(label(v))}</option>`).join('');
    $(id).value = filters[key];
}

function buildFilters() {
    const unique = fn => [...new Set(offers.map(fn).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
    fillSelect('f-zone', 'zone', unique(zoneOf), 'Toutes');
    fillSelect('f-source', 'source', unique(j => clean(j.site)), 'Toutes', v => SOURCES[v] || v);
}

$('filters').addEventListener('input', () => {
    filters.text = $('f-text').value;
    filters.zone = $('f-zone').value;
    filters.source = $('f-source').value;
    renderOffers();
});
$('f-sort').value = sortOrder;
$('f-sort').addEventListener('change', () => {
    sortOrder = $('f-sort').value;
    localStorage.setItem('tri', sortOrder);
    renderOffers();
});
$('filters').addEventListener('submit', e => e.preventDefault());
$('filters').addEventListener('reset', () => {
    Object.assign(filters, { text: '', zone: '', source: '' });
    setTimeout(() => { $('f-sort').value = sortOrder; renderOffers(); $('f-text').focus(); });
});

function visibleOffers() {
    const text = fold(filters.text);
    return offers.filter(j =>
        !['hidden', 'accepted'].includes(statuses[j.job_url]) &&
        (!filters.zone || zoneOf(j) === filters.zone) &&
        (!filters.source || clean(j.site) === filters.source) &&
        (!text || fold(`${j.title} ${j.company}`).includes(text)))
        .sort(byDate);
}

// Tri par date de publication. Les offres sans date restent à la fin dans les deux sens.
function byDate(a, b) {
    const [x, y] = [a, b].map(j => Date.parse(clean(j.date_posted)));
    if (isNaN(x) || isNaN(y)) return isNaN(x) - isNaN(y);
    return sortOrder === 'asc' ? x - y : y - x;
}

// ===== AFFICHAGE DES OFFRES =====
function flagFor(url) {
    if (statuses[url] === 'accepted') return '<span class="flag done">Accepté</span>';
    if (statuses[url] === 'applied') {
        const date = appliedDates[url];
        return `<span class="flag done">Postulé${date ? ` le ${esc(date)}` : ''}</span>`;
    }
    return newUrls.has(url) ? '<span class="flag">Nouveau</span>' : '';
}

function descriptionOf(job) {
    const text = clean(job.description).replace(/\\([^\w\s])/g, '$1').replace(/\*\*|^#+\s*/gm, '').replace(/\n{3,}/g, '\n\n');
    return text.length > 900 ? text.slice(0, 900).replace(/\s+\S*$/, '') + '…' : text;
}

function letterHtml(url) {
    const letter = letters[url];
    if (!letter) return '';
    return `<div class="letter">
        <h3>Lettre de motivation</h3>
        <div class="letter-text" role="status">${esc(letter.text)}</div>
        ${letter.state === 'ready' ? `<div class="actions">
            <button type="button" class="btn" data-action="copy">Copier la lettre</button>
            <button type="button" class="btn" data-action="pdf">Télécharger le PDF</button>
        </div>` : ''}</div>`;
}

function offerHtml(job, tab, i) {
    const url = job.job_url;
    const open = openUrl === url;
    const id = `${tab}-${i}`;
    const status = statuses[url];
    const button = (action, label, kind = '') =>
        `<button type="button" class="btn ${kind}" data-action="${action}">${label}</button>`;
    let actions = `<a class="btn primary" href="${esc(safeUrl(url))}" target="_blank" rel="noopener">Voir l'annonce</a>`;
    if (status === 'applied') {
        actions += button('accept', "J'ai été accepté") + button('refuse', "J'ai été refusé");
    } else if (status !== 'accepted') {
        actions += button('apply', "J'ai postulé");
        if (email === ADMIN_EMAIL) actions += button('letter', 'Générer une lettre');
        actions += button('hide', "Écarter l'offre");
    }
    return `<li class="offer ${open ? 'open' : ''}" data-url="${esc(url)}">
        <button type="button" class="offer-row" data-action="toggle" aria-expanded="${open}" aria-controls="${id}">
            <span class="offer-title">${esc(clean(job.title) || 'Offre sans titre')}
                <span class="offer-company">${esc(clean(job.company) || 'Entreprise non précisée')} ${flagFor(url)}</span></span>
            <span class="offer-meta place">${esc(clean(job.location) || 'Lieu non précisé')}</span>
            <span class="offer-meta">${esc(SOURCES[job.site] || clean(job.site))}</span>
            <span class="offer-meta date">${esc(formatDate(job.date_posted))}</span>
        </button>
        <div class="offer-detail" id="${id}" ${open ? '' : 'hidden'}>
            <p class="offer-text">${esc(descriptionOf(job)) || "Pas de description enregistrée. Ouvre l'annonce pour la lire."}</p>
            <div class="actions">${actions}</div>
            ${letterHtml(url)}
        </div>
    </li>`;
}

// Redessine une liste sans perdre le focus clavier.
function draw(list, jobs, tab, emptyText) {
    const active = list.contains(document.activeElement) ? document.activeElement : null;
    const url = active?.closest('.offer')?.dataset.url;
    const action = active?.dataset.action;
    const index = active ? [...list.children].indexOf(active.closest('.offer')) : -1;
    list.innerHTML = jobs.length
        ? jobs.map((j, i) => offerHtml(j, tab, i)).join('')
        : `<li class="empty">${emptyText}</li>`;
    if (!active) return;
    const row = [...list.children].find(li => li.dataset.url === url) || list.children[Math.min(index, list.children.length - 1)];
    (row?.querySelector(`[data-action="${action}"]`) || row?.querySelector('.offer-row'))?.focus({ preventScroll: true });
}

function renderOffers() {
    const jobs = visibleOffers();
    const filtered = !!(filters.text || filters.zone || filters.source);
    $('f-reset').hidden = !filtered;
    $('offer-count').textContent = plural(jobs.length, 'offre') + (filtered ? (jobs.length > 1 ? ' correspondent aux filtres' : ' correspond aux filtres') : '');
    draw($('offer-list'), jobs, 'offre', filtered
        ? 'Aucune offre ne correspond à ces filtres.'
        : 'Aucune offre pour le moment. La liste se remplit après chaque passage du scraper.');
}

function renderApplied() {
    const current = new Map(offers.map(j => [j.job_url, j]));
    const jobs = Object.keys(statuses)
        .filter(u => ['applied', 'accepted'].includes(statuses[u]))
        .map(u => current.get(u) || (appliedOffers[u] && { ...appliedOffers[u], job_url: u }))
        .filter(Boolean);
    $('badge-applied').textContent = jobs.length ? `(${jobs.length})` : '';
    draw($('applied-list'), jobs, 'candidature', "Tu n'as pas encore postulé. Quand tu marques une offre comme postulée, elle arrive ici.");
}

// ===== ACTIONS SUR UNE OFFRE =====
async function setStatus(url, value) {
    const before = statuses[url];
    const data = { statuses: { [url]: value } };
    if (value === 'applied' && before !== 'accepted') {
        const job = offers.find(j => j.job_url === url);
        appliedDates[url] = new Date().toLocaleDateString('fr-FR');
        data.appliedDates = { [url]: appliedDates[url] };
        if (job) {
            appliedOffers[url] = Object.fromEntries(['title', 'company', 'location', 'site', 'date_posted'].map(k => [k, clean(job[k])]));
            data.appliedOffers = { [url]: appliedOffers[url] };
        }
    }
    const redraw = () => { renderOffers(); renderApplied(); };
    statuses[url] = value;
    if (value !== 'applied') openUrl = null;
    redraw();
    try { await saveUser(data); return true; }
    catch (err) {
        console.error(err);
        statuses[url] = before || 'open';
        redraw();
        toast("Le changement n'a pas été enregistré. Vérifie ta connexion.");
        return false;
    }
}

async function hideOffer(url, text = 'Offre écartée.') {
    const before = statuses[url] || 'open';
    if (await setStatus(url, 'hidden')) toast(text, () => setStatus(url, before));
}

function letterPrompt(job) {
    return `Tu es un expert en rédaction de lettres de motivation professionnelles en français.

Voici le profil du candidat :
${MON_PROFIL}

Instructions de format :
${MODELE_LETTRE}

Voici l'offre de stage pour laquelle il candidate :
- Titre du poste : ${clean(job.title)}
- Entreprise : ${clean(job.company)}
- Localisation : ${clean(job.location)}
- Source : ${clean(job.site)}
- Description détaillée : ${clean(job.description) || 'Non spécifiée'}

Génère une lettre de motivation personnalisée et adaptée à cette offre spécifique.
Ne génère que le corps de la lettre (sans en-tête ni adresse), en commençant directement par la formule d'appel.`;
}

async function writeLetter(url) {
    const job = offers.find(j => j.job_url === url);
    if (!job || letters[url]?.state === 'loading') return;
    letters[url] = { text: 'Rédaction en cours…', state: 'loading' };
    renderOffers();
    try {
        const res = await api('/generate-lm', { post: true, body: { prompt: letterPrompt(job) } });
        const text = (await res.json()).content?.[0]?.text;
        if (!text) throw new Error('Réponse vide');
        letters[url] = { text, state: 'ready' };
    } catch (err) {
        console.error(err);
        letters[url] = { text: "La lettre n'a pas pu être rédigée : l'API ne répond pas correctement. Réessaie.", state: 'error' };
    }
    renderOffers();
}

async function downloadPdf(url, btn) {
    const job = offers.find(j => j.job_url === url);
    if (!job) return;
    btn.disabled = true;
    try {
        const res = await api('/generate-lm-pdf', { post: true, body: { letter_text: letters[url].text, company: clean(job.company), job_title: clean(job.title) } });
        const href = URL.createObjectURL(await res.blob());
        const name = clean(job.company).replace(/[^\p{L}\p{N}]+/gu, '_') || 'stage';
        Object.assign(document.createElement('a'), { href, download: `LM_${name}.pdf` }).click();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (err) {
        console.error(err);
        toast("Le PDF n'a pas pu être créé. Réessaie.");
    }
    btn.disabled = false;
}

async function onOfferClick(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const url = btn.closest('.offer').dataset.url;
    switch (btn.dataset.action) {
        case 'toggle': openUrl = openUrl === url ? null : url; renderOffers(); renderApplied(); break;
        case 'apply': {
            const before = statuses[url] || 'open';
            if (await setStatus(url, 'applied')) toast('Ajoutée à tes candidatures.', () => setStatus(url, before));
            break;
        }
        case 'hide': hideOffer(url); break;
        case 'refuse': hideOffer(url, 'Candidature retirée.'); break;
        case 'accept': if (await setStatus(url, 'accepted')) celebrate(); break;
        case 'letter': writeLetter(url); break;
        case 'pdf': downloadPdf(url, btn); break;
        case 'copy':
            try { await navigator.clipboard.writeText(letters[url].text); toast('Lettre copiée.'); }
            catch { toast('Copie impossible dans ce navigateur.'); }
    }
}
$('offer-list').addEventListener('click', onOfferClick);
$('applied-list').addEventListener('click', onOfferClick);

// Glisser vers la gauche pour écarter une offre (mobile).
let swipe = null;
$('offer-list').addEventListener('touchstart', e => {
    const row = e.target.closest('.offer-row');
    swipe = row && { row, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0 };
}, { passive: true });
$('offer-list').addEventListener('touchmove', e => {
    if (!swipe) return;
    const dx = e.touches[0].clientX - swipe.x;
    const dy = e.touches[0].clientY - swipe.y;
    if (!swipe.dx && Math.abs(dy) > Math.abs(dx)) { swipe = null; return; }
    swipe.dx = Math.min(0, dx);
    swipe.row.style.transform = `translateX(${swipe.dx}px)`;
}, { passive: true });
$('offer-list').addEventListener('touchend', () => {
    if (!swipe) return;
    swipe.row.style.transform = '';
    if (swipe.dx < -100) hideOffer(swipe.row.closest('.offer').dataset.url);
    swipe = null;
});
$('offer-list').addEventListener('touchcancel', () => { if (swipe) swipe.row.style.transform = ''; swipe = null; });

// ===== ZONES DE RECHERCHE =====
// Enregistrées dans Firestore : statuses/<email>.zones. Le scraper du NAS les lit à chaque passage.
const radiusOptions = selected => [...new Set([...RADII, selected])].sort((a, b) => a - b)
    .map(r => `<option value="${r}" ${r === selected ? 'selected' : ''}>${r} km</option>`).join('');
$('zone-radius').innerHTML = radiusOptions(DEFAULT_RADIUS);

function renderZones() {
    $('zone-list').innerHTML = zones.map((z, i) => `
        <li>
            <span class="city">${esc(zoneLabel(z))}</span>
            <select data-i="${i}" aria-label="Rayon autour de ${esc(z.ville)}">${radiusOptions(Number(z.rayon) || DEFAULT_RADIUS)}</select>
            <button type="button" class="link" data-i="${i}" aria-label="Retirer ${esc(z.ville)}">Retirer</button>
        </li>`).join('') || '<li class="none">Aucune zone enregistrée.</li>';
    drawMap();
}

// Carte : Leaflet n'est chargé qu'à l'ouverture des réglages. Fond de carte public de l'IGN.
const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet';
let mapReady = null;
let circles = null;

function loadMap() {
    const add = (tag, attrs) => new Promise((resolve, reject) => {
        document.head.append(Object.assign(document.createElement(tag), attrs, { crossOrigin: '', onload: resolve, onerror: reject }));
    });
    return Promise.all([
        add('link', { rel: 'stylesheet', href: `${LEAFLET}.css`, integrity: 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=' }),
        add('script', { src: `${LEAFLET}.js`, integrity: 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=' })
    ]).then(() => {
        const touch = matchMedia('(pointer: coarse)').matches;
        // Au doigt, un glissement fait défiler la page. Le zoom se fait à deux doigts ou aux boutons.
        const map = L.map('zone-map', { scrollWheelZoom: false, dragging: !touch });
        map.zoomControl.setPosition('topright');
        L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&FORMAT=image/png&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
            { maxZoom: 18, attribution: '© IGN' }).addTo(map);
        circles = L.featureGroup().addTo(map);
        return map;
    });
}

async function drawMap() {
    const placed = zones.filter(z => Number.isFinite(z.lat) && Number.isFinite(z.lon));
    $('zone-map').hidden = !placed.length;
    $('map-error').hidden = true;
    if (!placed.length) return;
    try {
        const map = await (mapReady ??= loadMap());
        // Les zones ont pu changer pendant le chargement : on relit la liste.
        const current = zones.filter(z => Number.isFinite(z.lat) && Number.isFinite(z.lon));
        circles.clearLayers();
        if (!current.length) return;
        map.invalidateSize();
        const areas = current.map(z => ({ z, box: L.latLng(z.lat, z.lon).toBounds(z.rayon * 2000) }));
        map.fitBounds(areas.reduce((all, a) => all.extend(a.box), L.latLngBounds([])), { padding: [36, 36], animate: false });
        areas.forEach(({ z, box }) => {
            L.circle([z.lat, z.lon], { radius: z.rayon * 1000, color: '#b80015', weight: 2, fillColor: '#e2001a', fillOpacity: .2, interactive: false }).addTo(circles);
            // Nom au-dessus du cercle, ou en dessous si une zone voisine occupe déjà la place.
            const point = map.latLngToContainerPoint([z.lat, z.lon]);
            const crowded = current.some(o => {
                const p = map.latLngToContainerPoint([o.lat, o.lon]);
                return o !== z && p.y < point.y && point.y - p.y < 90 && Math.abs(p.x - point.x) < 170;
            });
            const name = document.createElement('span');
            name.textContent = `${z.ville}, ${z.rayon} km`;
            L.tooltip({ permanent: true, direction: crowded ? 'bottom' : 'top', className: 'zone-name' })
                .setLatLng([crowded ? box.getSouth() : box.getNorth(), z.lon]).setContent(name).addTo(circles);
        });
    } catch (err) {
        console.error(err);
        mapReady = null;
        $('zone-map').hidden = true;
        $('map-error').hidden = false;
    }
}

async function saveZones(next, message) {
    const before = zones;
    zones = next;
    renderZones();
    setStatusText('zone-status', 'Enregistrement…');
    try {
        await saveUser({ zones });
        setStatusText('zone-status', message, 'ok');
    } catch (err) {
        console.error(err);
        zones = before;
        renderZones();
        setStatusText('zone-status', "Le changement n'a pas été enregistré. Vérifie ta connexion.", 'error');
    }
}

$('zone-list').addEventListener('change', e => {
    const i = Number(e.target.dataset.i);
    const rayon = Number(e.target.value);
    saveZones(zones.map((z, k) => k === i ? { ...z, rayon } : z), `${zones[i].ville} : rayon de ${rayon} km enregistré.`);
    $('zone-list').querySelector(`select[data-i="${i}"]`)?.focus();
});
$('zone-list').addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const i = Number(btn.dataset.i);
    saveZones(zones.filter((_, k) => k !== i), `${zoneLabel(zones[i])} : zone retirée.`);
    $('zone-city').focus();
});

// Noms officiels des communes (API publique geo.api.gouv.fr).
const zoneLabel = z => z.departement && z.departement !== z.ville ? `${z.ville} (${z.departement})` : z.ville;
const cityKey = v => fold(v).replace(/[^a-z0-9]+/g, ' ').trim();

const knownCities = new Map();  // villes déjà reçues, pour ne pas dépendre du réseau à l'ajout

async function findCities(name) {
    const known = knownCities.get(cityKey(name));
    if (known) return [known];
    const params = new URLSearchParams({ nom: name.replace(/\s*\(.*$/, ''), fields: 'nom,departement,region,centre', boost: 'population', limit: '8' });
    const res = await fetch(`https://geo.api.gouv.fr/communes?${params}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`geo.api ${res.status}`);
    const cities = (await res.json()).map(c => ({ ville: c.nom, departement: c.departement?.nom || '', region: c.region?.nom || '',
        lat: c.centre?.coordinates[1] ?? null,
        lon: c.centre?.coordinates[0] ?? null
    }));
    cities.forEach(c => knownCities.set(cityKey(zoneLabel(c)), c));
    return cities;
}

let cityTimer;
$('zone-city').addEventListener('input', () => {
    clearTimeout(cityTimer);
    const name = $('zone-city').value.trim();
    if (name.length < 2 || name.includes('(')) return;
    cityTimer = setTimeout(async () => {
        try {
            const cities = await findCities(name);
            $('city-options').innerHTML = cities.map(c => `<option value="${esc(zoneLabel(c))}"></option>`).join('');
        } catch (err) { console.error(err); }
    }, 250);
});

$('zone-form').addEventListener('submit', async e => {
    e.preventDefault();
    const typed = $('zone-city').value.trim();
    if (!typed) { setStatusText('zone-status', 'Indique une ville.', 'error'); $('zone-city').focus(); return; }
    let city;
    const submit = $('zone-form').querySelector('[type=submit]');
    if (submit.disabled) return;
    submit.disabled = true;
    setStatusText('zone-status', 'Vérification de la ville…');
    try {
        const cities = await findCities(typed);
        const exact = cities.find(c => [c.ville, zoneLabel(c)].some(v => cityKey(v) === cityKey(typed)));
        if (!exact) {
            setStatusText('zone-status', cities.length
                ? `Ville introuvable. Tu voulais dire : ${cities.slice(0, 3).map(zoneLabel).join(', ')} ?`
                : `Aucune commune française ne s'appelle « ${typed} ».`, 'error');
            $('zone-city').focus();
            return;
        }
        city = exact;
    } catch (err) {
        // Sans la région, la recherche pourrait viser une autre ville du même nom.
        console.error(err);
        setStatusText('zone-status', 'Le service des communes ne répond pas. Réessaie dans un instant.', 'error');
        return;
    }
    finally { submit.disabled = false; }
    if (zones.some(z => cityKey(zoneLabel(z)) === cityKey(zoneLabel(city)))) {
        setStatusText('zone-status', `${zoneLabel(city)} est déjà dans la liste.`, 'error');
        return;
    }
    const rayon = Number($('zone-radius').value);
    $('zone-city').value = '';
    $('city-options').innerHTML = '';
    $('zone-city').focus();
    await saveZones([...zones, { ...city, rayon }], `${zoneLabel(city)} : zone ajoutée.`);
});

// ===== MOTS-CLÉS (API du NAS) =====
async function loadConfig() {
    $('kw-config').hidden = true;
    $('api-error').hidden = true;
    try {
        const config = await (await api('/config')).json();
        keywords = { js: config.mots_cles_jobspy || [], jt: config.mots_cles_jobteaser || [] };
        $('delay-input').value = config.jobspy_delay || 6;
        configLoaded = true;
        $('kw-config').hidden = false;
        renderKeywords('js');
        renderKeywords('jt');
    } catch (err) {
        console.error(err);
        $('api-error').hidden = false;
    }
}

function renderKeywords(source) {
    $(`kw-list-${source}`).innerHTML = keywords[source].map((kw, i) => `
        <li>${esc(kw)}<button type="button" data-i="${i}" aria-label="Retirer ${esc(kw)}">×</button></li>`).join('')
        || '<li class="none">Aucun mot-clé.</li>';
}

['js', 'jt'].forEach(source => {
    const edited = () => { renderKeywords(source); setStatusText('save-status', 'Modifications non enregistrées.'); };
    $(`kw-list-${source}`).addEventListener('click', e => {
        const btn = e.target.closest('button');
        if (!btn) return;
        keywords[source].splice(Number(btn.dataset.i), 1);
        edited();
        $(`kw-input-${source}`).focus();
    });
    document.querySelector(`form[data-kw="${source}"]`).addEventListener('submit', e => {
        e.preventDefault();
        const input = $(`kw-input-${source}`);
        const value = input.value.trim();
        input.value = '';
        if (!value || keywords[source].includes(value)) return;
        keywords[source].push(value);
        edited();
    });
});
$('delay-input').addEventListener('input', () => setStatusText('save-status', 'Modifications non enregistrées.'));

$('save-config').onclick = async () => {
    const delay = Math.min(30, Math.max(2, parseInt($('delay-input').value, 10) || 6));
    $('delay-input').value = delay;
    $('save-config').disabled = true;
    setStatusText('save-status', 'Enregistrement…');
    try {
        await api('/config', { post: true, body: { mots_cles_jobspy: keywords.js, mots_cles_jobteaser: keywords.jt, jobspy_delay: delay } });
        setStatusText('save-status', 'Enregistré. Pris en compte au prochain passage du scraper.', 'ok');
    } catch (err) {
        console.error(err);
        setStatusText('save-status', "L'enregistrement a échoué : l'API ne répond pas correctement.", 'error');
    }
    $('save-config').disabled = false;
};

// ===== LANCEMENT DU SCRAPER =====
const wait = ms => new Promise(r => setTimeout(r, ms));

function addLogLines(lines) {
    const log = $('scraper-log');
    for (const line of lines) {
        const div = document.createElement('div');
        div.textContent = line;
        if (/ERROR|CRITICAL|Erreur|❌/.test(line)) div.className = 'bad';
        else if (/✅|TERMINÉ|connecté/.test(line)) div.className = 'good';
        log.appendChild(div);
    }
    if (lines.length) log.scrollTop = log.scrollHeight;
}

$('run-scraper').onclick = async () => {
    const btn = $('run-scraper');
    btn.disabled = true;
    $('scraper-log').replaceChildren();
    setStatusText('scraper-status', 'Lancement…');
    let started = false;
    try {
        await api('/run-scraper', { post: true });
        started = true;
        $('scraper-log').hidden = false;
        setStatusText('scraper-status', 'Recherche en cours…');
        await wait(2000);
        // Le premier appel sert seulement à ignorer les lignes des passages précédents.
        let { offset } = await (await api('/scraper-logs?offset=0')).json();
        for (let failures = 0; ;) {
            await wait(2000);
            let data;
            try { data = await (await api(`/scraper-logs?offset=${offset}`)).json(); failures = 0; }
            catch (err) { if (++failures >= 5) throw err; continue; }
            addLogLines(data.lines);
            offset = data.offset;
            if (data.done) break;
        }
        setStatusText('scraper-status', 'Recherche terminée. Les offres sont à jour.', 'ok');
        await loadOffers();
    } catch (err) {
        console.error(err);
        setStatusText('scraper-status', started
            ? 'Suivi interrompu. Le scraper tourne peut-être encore sur le NAS.'
            : "Le scraper n'a pas pu être lancé : l'API ne répond pas correctement.", 'error');
    }
    btn.disabled = false;
};

// ===== STAGE ACCEPTÉ =====
let fireworksId = null;
function celebrate() {
    $('congrats').showModal();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const canvas = $('fireworks');
    const ctx = canvas.getContext('2d');
    canvas.width = innerWidth;
    canvas.height = innerHeight;
    const colors = ['#e2001a', '#ffffff', '#ffb020', '#ff6a5e'];
    const particles = [];
    let bursts = 0, last = 0;
    const frame = now => {
        if (bursts < 14 && now - last > 250) {
            last = now; bursts++;
            const x = canvas.width * (.1 + Math.random() * .8);
            const y = canvas.height * (.1 + Math.random() * .5);
            for (let k = 0; k < 70; k++) {
                const angle = Math.PI * 2 / 70 * k, speed = 2 + Math.random() * 6;
                particles.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, alpha: 1, size: 2 + Math.random() * 3, color: colors[k % colors.length] });
            }
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (let i = particles.length - 1; i >= 0; i--) {
            const p = particles[i];
            p.x += p.vx; p.y += p.vy; p.vy += .07; p.alpha -= .011;
            if (p.alpha <= 0) { particles.splice(i, 1); continue; }
            ctx.globalAlpha = p.alpha;
            ctx.fillStyle = p.color;
            ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2); ctx.fill();
        }
        if (bursts < 14 || particles.length) fireworksId = requestAnimationFrame(frame);
    };
    fireworksId = requestAnimationFrame(frame);
}
$('congrats-close').onclick = () => $('congrats').close();
$('congrats').addEventListener('close', () => cancelAnimationFrame(fireworksId));
